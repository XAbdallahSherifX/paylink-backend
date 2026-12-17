import {
  BadGatewayException,
  BadRequestException,
  GatewayTimeoutException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';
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
import type { CreatePaymentDto } from '../dto/create-payment.dto.js';
import { PaymentExecutionService } from './payment-execution.service.js';
import type { PaymentResultSummaryDto } from './payment-idempotency.service.js';
import {
  PaymentPreparationService,
  type PaymentRejectionCode,
} from './payment-preparation.service.js';

export interface BillInquiryPreviewDto {
  readonly billAmount: string;
  readonly serviceFee: string;
  readonly totalAmount: string;
}

export interface PaymentSubmissionResponseDto extends PaymentResultSummaryDto {
  readonly isDuplicateReplay: boolean;
  readonly message: string;
  readonly rejectionCode: PaymentRejectionCode | null;
  readonly billerTransactionId: string | null;
  readonly receiptNumber: string | null;
  readonly nextRetryAt: string | null;
  readonly scheduledRequeryOffsetsMinutes: readonly number[] | null;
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
    @Optional()
    private readonly paymentPreparationService?: PaymentPreparationService,
    @Optional()
    private readonly paymentExecutionService?: PaymentExecutionService,
  ) {}

  /**
   * Executes the end-to-end idempotent bill payment flow (FR-09, FR-10, FR-12,
   * FR-13, FR-15, FR-16, FR-17) for authenticated Customers and Agents:
   * 1. Pre-hold validation, idempotency deduplication, fee/commission snapshot,
   *    fraud/limit checks, and atomic wallet hold (`PaymentPreparationService`).
   * 2. Lock-free biller dispatch with strict 10-second timeout, `PaymentAttempt`
   *    (`attemptNumber = 0`), atomic outcome settlement, and strictly
   *    post-commit `PAYMENT_EVENTS` emission (`PaymentExecutionService`).
   */
  async pay(
    actor: AuthenticatedUser,
    dto: CreatePaymentDto,
    now?: Date,
  ): Promise<PaymentSubmissionResponseDto> {
    if (!this.paymentPreparationService || !this.paymentExecutionService) {
      throw new InternalServerErrorException(
        'Payment submission pipeline is not configured',
      );
    }

    const prepared = await this.paymentPreparationService.prepareAndHoldPayment(
      actor,
      dto,
      now,
    );

    if (prepared.outcome === 'DuplicateReplay') {
      return {
        ...prepared.result,
        isDuplicateReplay: true,
        message:
          'Duplicate request replayed; returning original payment result.',
        rejectionCode: null,
        billerTransactionId: null,
        receiptNumber: null,
        nextRetryAt: prepared.payment.nextRetryAt
          ? prepared.payment.nextRetryAt.toISOString()
          : null,
        scheduledRequeryOffsetsMinutes: null,
      };
    }

    if (prepared.outcome === 'Rejected') {
      return {
        ...prepared.result,
        isDuplicateReplay: false,
        message: prepared.reason,
        rejectionCode: prepared.rejectionCode,
        billerTransactionId: null,
        receiptNumber: null,
        nextRetryAt: null,
        scheduledRequeryOffsetsMinutes: null,
      };
    }

    const executed =
      await this.paymentExecutionService.dispatchAndResolvePayment(
        {
          payment: prepared.payment,
          billerId: prepared.biller.billerId,
          fundingWalletId: prepared.fundingWalletId,
          requestPayloadHash: prepared.requestPayloadHash,
          billerName: prepared.biller.name,
          customerMobile: prepared.notificationContact.customerMobile,
          customerDeviceToken: prepared.notificationContact.customerDeviceToken,
          customerEmail: prepared.notificationContact.customerEmail,
        },
        now,
      );

    return {
      ...executed.result,
      isDuplicateReplay: false,
      message: executed.message,
      rejectionCode: null,
      billerTransactionId: executed.billerTransactionId,
      receiptNumber: executed.receiptNumber,
      nextRetryAt: executed.nextRetryAt
        ? executed.nextRetryAt.toISOString()
        : null,
      scheduledRequeryOffsetsMinutes: executed.scheduledRequeryOffsetsMinutes,
    };
  }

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
