import {
  BadGatewayException,
  BadRequestException,
  GatewayTimeoutException,
  HttpException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { addMoney, toMoney } from '../../../common/utils/money.util.js';
import { BillerCatalogService } from '../../biller-catalog/biller-catalog.service.js';
import { BillerServiceRepository } from '../../biller-catalog/repositories/biller-service.repository.js';
import {
  BILLER_RESULT_STATUS,
  type BillerInquiryResult,
} from '../../biller-integration/dto/biller-result.dto.js';
import {
  CANONICAL_BILLER_ERROR_CODES,
  CANONICAL_ERROR_MESSAGES,
} from '../../biller-integration/errors/biller-error.types.js';
import {
  BillerConfigurationError,
  BillerHttpTimeoutError,
  LiveInquiryNotSupportedError,
} from '../../biller-integration/errors/biller-integration.errors.js';
import { BillerAdapterFactory } from '../../biller-integration/factory/biller-adapter.factory.js';
import type { IBillerAdapter } from '../../biller-integration/interfaces/biller-adapter.interface.js';
import { FeesService } from '../../fees-commissions/fees.service.js';
import {
  billInquiryDtoSchema,
  type BillInquiryDto,
} from '../dto/bill-inquiry.dto.js';

export interface BillInquiryPreviewDto {
  readonly billAmount: string;
  readonly serviceFee: string;
  readonly totalAmount: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractPrimaryFieldDescriptor(
  schema: Record<string, unknown>,
): unknown {
  if (isPlainRecord(schema.properties)) {
    const propertyEntries = Object.entries(schema.properties);
    if (propertyEntries.length === 1) {
      return propertyEntries[0][1];
    }
    return undefined;
  }

  const entries = Object.entries(schema);
  if (entries.length === 1) {
    return entries[0][1];
  }
  return undefined;
}

function validateCustomerIdentifierAgainstSchema(
  requiredFieldsSchema: Record<string, unknown>,
  customerIdentifier: string,
): void {
  if (
    !isPlainRecord(requiredFieldsSchema) ||
    Object.keys(requiredFieldsSchema).length === 0
  ) {
    throw new BadRequestException(
      'Service required input fields are not configured',
    );
  }

  const descriptor = extractPrimaryFieldDescriptor(requiredFieldsSchema);
  if (descriptor === undefined) {
    return;
  }

  const expectedType =
    typeof descriptor === 'string'
      ? descriptor.trim().toLowerCase()
      : isPlainRecord(descriptor) && typeof descriptor.type === 'string'
        ? descriptor.type.trim().toLowerCase()
        : undefined;

  if (expectedType === 'integer' && !/^\d+$/.test(customerIdentifier)) {
    throw new BadRequestException(
      'Customer identifier must be a numeric integer for this service',
    );
  }

  if (expectedType === 'number' && !/^\d+(\.\d+)?$/.test(customerIdentifier)) {
    throw new BadRequestException(
      'Customer identifier must be numeric for this service',
    );
  }

  if (!isPlainRecord(descriptor)) {
    return;
  }

  if (
    typeof descriptor.minLength === 'number' &&
    Number.isInteger(descriptor.minLength) &&
    descriptor.minLength > 0 &&
    customerIdentifier.length < descriptor.minLength
  ) {
    throw new BadRequestException(
      `Customer identifier must be at least ${descriptor.minLength} characters for this service`,
    );
  }

  if (
    typeof descriptor.maxLength === 'number' &&
    Number.isInteger(descriptor.maxLength) &&
    descriptor.maxLength > 0 &&
    customerIdentifier.length > descriptor.maxLength
  ) {
    throw new BadRequestException(
      `Customer identifier must not exceed ${descriptor.maxLength} characters for this service`,
    );
  }

  if (
    typeof descriptor.pattern === 'string' &&
    descriptor.pattern.trim().length > 0
  ) {
    let regex: RegExp;
    try {
      regex = new RegExp(descriptor.pattern);
    } catch {
      throw new BadRequestException(
        'Service required input format configuration is invalid',
      );
    }

    if (!regex.test(customerIdentifier)) {
      throw new BadRequestException(
        'Customer identifier does not match the required format for this service',
      );
    }
  }
}

@Injectable()
export class PaymentsService {
  constructor(
    private readonly billerCatalogService: BillerCatalogService,
    private readonly billerServiceRepository: BillerServiceRepository,
    private readonly billerAdapterFactory: BillerAdapterFactory,
    private readonly feesService: FeesService,
  ) {}

  /**
   * Executes a stateless, read-only live bill inquiry (FR-08) and computes
   * exact DECIMAL(19, 2) fee and total amounts without placing any wallet hold
   * or mutating account balances.
   */
  async inquire(
    dto: BillInquiryDto,
    now: Date = new Date(),
  ): Promise<BillInquiryPreviewDto> {
    const parsed = billInquiryDtoSchema.safeParse(dto);
    if (!parsed.success) {
      const message =
        parsed.error.issues[0]?.message ?? 'Invalid bill inquiry payload';
      throw new BadRequestException(message);
    }

    const { billerId, serviceId, customerIdentifier } = parsed.data;

    const biller = await this.billerCatalogService.getBiller(billerId);
    const service = await this.billerServiceRepository.findById(serviceId);
    if (!service) {
      throw new NotFoundException('Biller service not found');
    }

    if (service.billerId !== biller.billerId) {
      throw new BadRequestException(
        'Selected service does not belong to the specified biller',
      );
    }

    if (!biller.isActive) {
      throw new BadRequestException(
        'Selected biller is currently disabled and unavailable for bill inquiry',
      );
    }

    if (!service.isActive) {
      throw new BadRequestException(
        'Selected service is currently disabled and unavailable for bill inquiry',
      );
    }

    validateCustomerIdentifierAgainstSchema(
      service.requiredFieldsSchema,
      customerIdentifier,
    );

    const serviceLimits =
      await this.billerCatalogService.getServiceLimits(serviceId);
    if (!serviceLimits.supportsLiveInquiry) {
      throw new BadRequestException(
        'Live bill inquiry is not supported for this service',
      );
    }

    const adapter = await this.resolveBillerAdapter(biller.billerId);
    const inquiryResult = await this.executeAdapterInquiry(adapter, {
      billerId: biller.billerId,
      serviceId: service.serviceId,
      customerIdentifier,
    });

    if (inquiryResult.status === BILLER_RESULT_STATUS.Refused) {
      throw new UnprocessableEntityException(inquiryResult.customerSafeReason);
    }

    if (inquiryResult.status === BILLER_RESULT_STATUS.Timeout) {
      throw new GatewayTimeoutException(inquiryResult.customerSafeReason);
    }

    if (inquiryResult.status === BILLER_RESULT_STATUS.TechnicalError) {
      throw new BadGatewayException(inquiryResult.customerSafeReason);
    }

    const billAmount = toMoney(inquiryResult.dueAmount);
    const serviceFee = toMoney(
      await this.feesService.calculateServiceFee(biller, billAmount, now),
    );
    const totalAmount = addMoney(billAmount, serviceFee);

    return {
      billAmount,
      serviceFee,
      totalAmount,
    };
  }

  private async resolveBillerAdapter(
    billerId: string,
  ): Promise<IBillerAdapter> {
    try {
      return await this.billerAdapterFactory.resolve(billerId);
    } catch (error) {
      if (error instanceof BillerConfigurationError) {
        throw new ServiceUnavailableException(
          'Bill inquiry is currently unavailable for the selected biller',
        );
      }
      if (error instanceof HttpException) {
        throw error;
      }
      throw new ServiceUnavailableException(
        'Bill inquiry is currently unavailable for the selected biller',
      );
    }
  }

  private async executeAdapterInquiry(
    adapter: IBillerAdapter,
    input: {
      billerId: string;
      serviceId: string;
      customerIdentifier: string;
    },
  ): Promise<BillerInquiryResult> {
    try {
      return await adapter.inquire(input);
    } catch (error) {
      if (error instanceof LiveInquiryNotSupportedError) {
        throw new BadRequestException(
          'Live bill inquiry is not supported for this biller',
        );
      }
      if (error instanceof BillerHttpTimeoutError) {
        throw new GatewayTimeoutException(
          CANONICAL_ERROR_MESSAGES[CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT],
        );
      }
      if (error instanceof BillerConfigurationError) {
        throw new ServiceUnavailableException(
          'Bill inquiry is currently unavailable for the selected biller',
        );
      }
      if (error instanceof HttpException) {
        throw error;
      }
      throw new BadGatewayException(
        'Unable to complete bill inquiry at this time. Please try again later.',
      );
    }
  }
}
