import { InjectDrizzle } from '@nestjs/drizzle';
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  GatewayTimeoutException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  PAYMENT_EVENTS,
  type PaymentCompletedEvent,
  type PaymentFailedEvent,
} from '../../../common/constants/events.js';
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';
import {
  addMoney,
  isPositiveMoney,
  toMoney,
} from '../../../common/utils/money.util.js';
import type {
  DbExecutor,
  DrizzleDb,
  DrizzleTx,
} from '../../../database/db.types.js';
import type { Payment } from '../../../database/schema/index.js';
import { WalletRepository } from '../../accounts-wallet/repositories/wallet.repository.js';
import { WalletsService } from '../../accounts-wallet/services/wallets.service.js';
import { AUDIT_ACTOR_ROLES } from '../../audit/constants/audit.constants.js';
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
import type {
  FinalizeConfirmedPaymentInput,
  FinalizeFailedPaymentInput,
  IPaymentFinalizationPort,
  PaymentFinalizationOutcome,
} from '../../biller-integration/interfaces/payment-finalization.port.js';
import { FeesService } from '../../fees-commissions/fees.service.js';
import {
  billInquiryDtoSchema,
  type BillInquiryDto,
} from '../dto/bill-inquiry.dto.js';
import type { CreatePaymentDto } from '../dto/create-payment.dto.js';
import { PaymentRepository } from '../repositories/payment.repository.js';
import { PaymentStateMachine } from '../state-machine/payment-state-machine.js';
import { PaymentExecutionService } from './payment-execution.service.js';
import type { PaymentResultSummaryDto } from './payment-idempotency.service.js';
import {
  PaymentPreparationService,
  type PaymentRejectionCode,
} from './payment-preparation.service.js';

export type CallbackOutcome = 'Confirmed' | 'Failed' | 'success' | 'failed';

export interface HandleCallbackMetadata {
  readonly billerTransactionId?: string | null;
  readonly failureReason?: string | null;
  readonly rawBillerErrorCode?: string | null;
  readonly occurredAt?: Date;
}

export interface OutcomeHandlingResult {
  readonly payment: Payment;
  readonly applied: boolean;
}

type OutcomePostCommitEvent =
  | {
      readonly eventName: typeof PAYMENT_EVENTS.COMPLETED;
      readonly payload: PaymentCompletedEvent;
    }
  | {
      readonly eventName: typeof PAYMENT_EVENTS.FAILED;
      readonly payload: PaymentFailedEvent;
    };

const DEFAULT_CALLBACK_FAILURE_REASON =
  'Payment was declined by the biller and refunded to your wallet.';

function isConfirmedOutcome(outcome: CallbackOutcome): boolean {
  return outcome === 'Confirmed' || outcome === 'success';
}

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
export class PaymentsService implements IPaymentFinalizationPort {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly billerCatalogService: BillerCatalogService,
    private readonly billerServiceRepository: BillerServiceRepository,
    private readonly billerAdapterFactory: BillerAdapterFactory,
    private readonly feesService: FeesService,
    @Optional()
    private readonly paymentPreparationService?: PaymentPreparationService,
    @Optional()
    private readonly paymentExecutionService?: PaymentExecutionService,
    @Optional()
    @InjectDrizzle()
    private readonly db?: DrizzleDb,
    @Optional()
    private readonly paymentRepository?: PaymentRepository,
    @Optional()
    private readonly paymentStateMachine?: PaymentStateMachine,
    @Optional()
    private readonly walletRepository?: WalletRepository,
    @Optional()
    private readonly walletsService?: WalletsService,
    @Optional()
    private readonly eventEmitter?: EventEmitter2,
  ) {}

  /**
   * Serialized post-dispatch outcome handler for async biller callbacks,
   * scheduled re-queries, and settlement reconciliation (FR-13, FR-14, Hard Case 6).
   *
   * Acquires `PaymentRepository.findForUpdate` inside a DB transaction so
   * concurrent duplicate or conflicting events never double-charge or
   * double-refund, keeps terminal states idempotent, and emits
   * `PAYMENT_EVENTS.COMPLETED` / `PAYMENT_EVENTS.FAILED` strictly after commit.
   */
  async handleCallback(
    paymentId: string,
    outcome: CallbackOutcome,
    metadata?: HandleCallbackMetadata,
  ): Promise<OutcomeHandlingResult> {
    const deps = this.requireOutcomeDependencies();
    const occurredAt = metadata?.occurredAt
      ? new Date(metadata.occurredAt.getTime())
      : new Date();

    if (!isConfirmedOutcome(outcome)) {
      const failureReason =
        metadata?.failureReason?.trim() || DEFAULT_CALLBACK_FAILURE_REASON;

      const failedResult = await deps.db.transaction(async (tx) =>
        this.handleFailedOutcome(paymentId, failureReason, tx),
      );

      if (failedResult.applied) {
        this.emitPostCommitEvent({
          eventName: PAYMENT_EVENTS.FAILED,
          payload: {
            paymentId: failedResult.payment.paymentId,
            paymentReference: failedResult.payment.paymentReference,
            customerId: failedResult.payment.customerId,
            totalAmount: toMoney(failedResult.payment.totalAmount),
            failureReason: failedResult.payment.failureReason ?? failureReason,
            failedAt: occurredAt,
          },
        });
      }

      return failedResult;
    }

    const resolution = await deps.db.transaction(async (tx) => {
      const lockedPayment = await deps.paymentRepository.findForUpdate(
        paymentId,
        tx,
      );
      if (!lockedPayment) {
        throw new NotFoundException(`Payment "${paymentId}" was not found`);
      }

      if (deps.paymentStateMachine.isTerminalStatus(lockedPayment.status)) {
        return {
          result: { payment: lockedPayment, applied: false },
          postCommitEvent: null as OutcomePostCommitEvent | null,
        };
      }

      const completedSnapshot = deps.paymentStateMachine.transition(
        lockedPayment,
        'Completed',
      );

      const fundingOwnerId = lockedPayment.agentId ?? lockedPayment.customerId;
      const fundingWallet = await deps.walletRepository.findByUserId(
        fundingOwnerId,
        tx,
      );
      if (!fundingWallet) {
        throw new NotFoundException(
          `Funding wallet not found for user "${fundingOwnerId}"`,
        );
      }

      const totalAmount = toMoney(lockedPayment.totalAmount);
      const serviceFee = toMoney(lockedPayment.serviceFee);
      const agentCommission = toMoney(lockedPayment.agentCommission);

      await deps.walletsService.finalizeCharge(
        fundingWallet.walletId,
        totalAmount,
        serviceFee,
        lockedPayment.paymentId,
        tx,
        {
          referenceCode: lockedPayment.paymentReference,
          actor: {
            actorRole: AUDIT_ACTOR_ROLES.System,
            actorId: null,
          },
          reason: `Payment ${lockedPayment.paymentReference} confirmed via callback/reconciliation`,
        },
      );

      if (lockedPayment.agentId !== null && isPositiveMoney(agentCommission)) {
        await deps.walletsService.creditCommission(
          fundingWallet.walletId,
          agentCommission,
          lockedPayment.paymentId,
          tx,
          {
            referenceCode: lockedPayment.paymentReference,
            actor: {
              actorRole: AUDIT_ACTOR_ROLES.System,
              actorId: null,
            },
            reason: `Agent commission credited for confirmed payment ${lockedPayment.paymentReference}`,
          },
        );
      }

      const updatedPayment = await deps.paymentRepository.updateWithVersion(
        lockedPayment.paymentId,
        lockedPayment.version,
        {
          status: completedSnapshot.status,
          failureReason: null,
          nextRetryAt: null,
        },
        tx,
      );
      if (!updatedPayment) {
        throw new ConflictException(
          'Concurrent payment state modification detected',
        );
      }

      const event: OutcomePostCommitEvent = {
        eventName: PAYMENT_EVENTS.COMPLETED,
        payload: {
          paymentId: updatedPayment.paymentId,
          paymentReference: updatedPayment.paymentReference,
          customerId: updatedPayment.customerId,
          agentId: updatedPayment.agentId,
          billAmount: toMoney(updatedPayment.billAmount),
          serviceFee: toMoney(updatedPayment.serviceFee),
          totalAmount: toMoney(updatedPayment.totalAmount),
          completedAt: occurredAt,
        },
      };

      return {
        result: { payment: updatedPayment, applied: true },
        postCommitEvent: event,
      };
    });

    if (resolution.postCommitEvent !== null) {
      this.emitPostCommitEvent(resolution.postCommitEvent);
    }

    return resolution.result;
  }

  /**
   * Serialized failure/refund handler for `SentToBiller` and `Unknown` payments
   * (`SentToBiller | Unknown -> Failed -> Refunded` + `WalletsService.releaseHold`).
   *
   * When `tx` is omitted, opens its own DB transaction and emits
   * `PAYMENT_EVENTS.FAILED` strictly after commit. When `tx` is provided by a
   * transactional caller, executes inside `tx` without opening a nested
   * transaction and defers event emission to the outer transaction owner.
   */
  async handleFailedOutcome(
    paymentId: string,
    reason: string,
    tx?: DrizzleTx,
  ): Promise<OutcomeHandlingResult> {
    const deps = this.requireOutcomeDependencies();
    const normalizedReason = reason.trim() || DEFAULT_CALLBACK_FAILURE_REASON;

    if (tx) {
      return this.applyFailedOutcomeInTx(deps, paymentId, normalizedReason, tx);
    }

    const failedAt = new Date();
    const result = await deps.db.transaction(async (innerTx) =>
      this.applyFailedOutcomeInTx(deps, paymentId, normalizedReason, innerTx),
    );

    if (result.applied) {
      this.emitPostCommitEvent({
        eventName: PAYMENT_EVENTS.FAILED,
        payload: {
          paymentId: result.payment.paymentId,
          paymentReference: result.payment.paymentReference,
          customerId: result.payment.customerId,
          totalAmount: toMoney(result.payment.totalAmount),
          failureReason: result.payment.failureReason ?? normalizedReason,
          failedAt,
        },
      });
    }

    return result;
  }

  /**
   * `IPaymentFinalizationPort` bridge used by `BillerCallbacksService`
   * (`AsyncCallback`) and `RequeryPaymentCommand` (`ReQuery`) to settle
   * confirmed `SentToBiller` / `Unknown` payments inside their active `tx`.
   */
  async finalizeConfirmedPayment(
    input: FinalizeConfirmedPaymentInput,
    tx?: DbExecutor,
  ): Promise<PaymentFinalizationOutcome> {
    if (!tx) {
      const outcome = await this.handleCallback(
        input.payment.paymentId,
        'Confirmed',
        {
          billerTransactionId: input.billerTransactionId,
          occurredAt: input.confirmedAt,
        },
      );
      return {
        paymentStatus: outcome.payment.status,
        alreadyFinalized: !outcome.applied,
      };
    }

    const deps = this.requireOutcomeDependencies();
    const activeTx = tx as DrizzleTx;
    const lockedPayment = await deps.paymentRepository.findById(
      input.payment.paymentId,
      activeTx,
    );
    if (!lockedPayment) {
      throw new NotFoundException(
        `Payment "${input.payment.paymentId}" was not found`,
      );
    }

    if (deps.paymentStateMachine.isTerminalStatus(lockedPayment.status)) {
      return {
        paymentStatus: lockedPayment.status,
        alreadyFinalized: true,
      };
    }

    const completedSnapshot = deps.paymentStateMachine.transition(
      lockedPayment,
      'Completed',
    );
    const fundingOwnerId = lockedPayment.agentId ?? lockedPayment.customerId;
    const fundingWallet = await deps.walletRepository.findByUserId(
      fundingOwnerId,
      activeTx,
    );
    if (!fundingWallet) {
      throw new NotFoundException(
        `Funding wallet not found for user "${fundingOwnerId}"`,
      );
    }

    const totalAmount = toMoney(lockedPayment.totalAmount);
    const serviceFee = toMoney(lockedPayment.serviceFee);
    const agentCommission = toMoney(lockedPayment.agentCommission);

    await deps.walletsService.finalizeCharge(
      fundingWallet.walletId,
      totalAmount,
      serviceFee,
      lockedPayment.paymentId,
      activeTx,
      {
        referenceCode: lockedPayment.paymentReference,
        actor: {
          actorRole: AUDIT_ACTOR_ROLES.System,
          actorId: null,
        },
        reason: `Payment ${lockedPayment.paymentReference} confirmed via ${input.exchangeType}`,
      },
    );

    if (lockedPayment.agentId !== null && isPositiveMoney(agentCommission)) {
      await deps.walletsService.creditCommission(
        fundingWallet.walletId,
        agentCommission,
        lockedPayment.paymentId,
        activeTx,
        {
          referenceCode: lockedPayment.paymentReference,
          actor: {
            actorRole: AUDIT_ACTOR_ROLES.System,
            actorId: null,
          },
          reason: `Agent commission credited for confirmed payment ${lockedPayment.paymentReference}`,
        },
      );
    }

    const updatedPayment = await deps.paymentRepository.updateWithVersion(
      lockedPayment.paymentId,
      lockedPayment.version,
      {
        status: completedSnapshot.status,
        failureReason: null,
        nextRetryAt: null,
      },
      activeTx,
    );
    if (!updatedPayment) {
      const latest = await deps.paymentRepository.findById(
        lockedPayment.paymentId,
        activeTx,
      );
      return {
        paymentStatus: latest?.status ?? lockedPayment.status,
        alreadyFinalized: true,
      };
    }

    this.emitPostCommitEvent({
      eventName: PAYMENT_EVENTS.COMPLETED,
      payload: {
        paymentId: updatedPayment.paymentId,
        paymentReference: updatedPayment.paymentReference,
        customerId: updatedPayment.customerId,
        agentId: updatedPayment.agentId,
        billAmount: toMoney(updatedPayment.billAmount),
        serviceFee: toMoney(updatedPayment.serviceFee),
        totalAmount: toMoney(updatedPayment.totalAmount),
        completedAt: input.confirmedAt,
      },
    });

    return {
      paymentStatus: updatedPayment.status,
      alreadyFinalized: false,
    };
  }

  /**
   * `IPaymentFinalizationPort` bridge used by `BillerCallbacksService`
   * (`AsyncCallback`) and `RequeryPaymentCommand` (`ReQuery`) to refund
   * explicitly refused `SentToBiller` / `Unknown` payments inside their `tx`.
   */
  async finalizeFailedPayment(
    input: FinalizeFailedPaymentInput,
    tx?: DbExecutor,
  ): Promise<PaymentFinalizationOutcome> {
    if (!tx) {
      const outcome = await this.handleFailedOutcome(
        input.payment.paymentId,
        input.customerSafeReason,
      );
      return {
        paymentStatus: outcome.payment.status,
        alreadyFinalized: !outcome.applied,
      };
    }

    const outcome = await this.handleFailedOutcome(
      input.payment.paymentId,
      input.customerSafeReason,
      tx as DrizzleTx,
    );

    if (outcome.applied) {
      this.emitPostCommitEvent({
        eventName: PAYMENT_EVENTS.FAILED,
        payload: {
          paymentId: outcome.payment.paymentId,
          paymentReference: outcome.payment.paymentReference,
          customerId: outcome.payment.customerId,
          totalAmount: toMoney(outcome.payment.totalAmount),
          failureReason:
            outcome.payment.failureReason ?? input.customerSafeReason,
          failedAt: input.failedAt,
        },
      });
    }

    return {
      paymentStatus: outcome.payment.status,
      alreadyFinalized: !outcome.applied,
    };
  }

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

  private async applyFailedOutcomeInTx(
    deps: {
      readonly db: DrizzleDb;
      readonly paymentRepository: PaymentRepository;
      readonly paymentStateMachine: PaymentStateMachine;
      readonly walletRepository: WalletRepository;
      readonly walletsService: WalletsService;
    },
    paymentId: string,
    failureReason: string,
    tx: DrizzleTx,
  ): Promise<OutcomeHandlingResult> {
    const lockedPayment = await deps.paymentRepository.findForUpdate(
      paymentId,
      tx,
    );
    if (!lockedPayment) {
      throw new NotFoundException(`Payment "${paymentId}" was not found`);
    }

    if (deps.paymentStateMachine.isTerminalStatus(lockedPayment.status)) {
      return { payment: lockedPayment, applied: false };
    }

    const failedSnapshot = deps.paymentStateMachine.transition(
      lockedPayment,
      'Failed',
    );
    const refundedSnapshot = deps.paymentStateMachine.transition(
      failedSnapshot,
      'Refunded',
    );

    const fundingOwnerId = lockedPayment.agentId ?? lockedPayment.customerId;
    const fundingWallet = await deps.walletRepository.findByUserId(
      fundingOwnerId,
      tx,
    );
    if (!fundingWallet) {
      throw new NotFoundException(
        `Funding wallet not found for user "${fundingOwnerId}"`,
      );
    }

    await deps.walletsService.releaseHold(
      fundingWallet.walletId,
      toMoney(lockedPayment.totalAmount),
      lockedPayment.paymentId,
      tx,
      {
        referenceCode: lockedPayment.paymentReference,
        actor: {
          actorRole: AUDIT_ACTOR_ROLES.System,
          actorId: null,
        },
        reason: `Held wallet funds released for failed payment ${lockedPayment.paymentReference}`,
      },
    );

    const updatedPayment = await deps.paymentRepository.updateWithVersion(
      lockedPayment.paymentId,
      lockedPayment.version,
      {
        status: refundedSnapshot.status,
        failureReason,
        nextRetryAt: null,
      },
      tx,
    );
    if (!updatedPayment) {
      throw new ConflictException(
        'Concurrent payment state modification detected',
      );
    }

    return { payment: updatedPayment, applied: true };
  }

  private requireOutcomeDependencies() {
    if (
      !this.db ||
      !this.paymentRepository ||
      !this.paymentStateMachine ||
      !this.walletRepository ||
      !this.walletsService
    ) {
      throw new InternalServerErrorException(
        'Payment outcome handler dependencies are not configured',
      );
    }

    return {
      db: this.db,
      paymentRepository: this.paymentRepository,
      paymentStateMachine: this.paymentStateMachine,
      walletRepository: this.walletRepository,
      walletsService: this.walletsService,
    };
  }

  private emitPostCommitEvent(event: OutcomePostCommitEvent): void {
    if (!this.eventEmitter) {
      this.logger.warn(
        `EventEmitter2 is not configured; skipped post-commit event "${event.eventName}" for payment ${event.payload.paymentReference}`,
      );
      return;
    }

    try {
      this.eventEmitter.emit(event.eventName, event.payload);
    } catch (error) {
      this.logger.error(
        `Post-commit event "${event.eventName}" emission failed for payment ${event.payload.paymentReference}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
}
