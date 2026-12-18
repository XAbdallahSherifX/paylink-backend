import { InjectDrizzle } from '@nestjs/drizzle';
import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  PAYMENT_EVENTS,
  type PaymentCompletedEvent,
  type PaymentFailedEvent,
} from '../../../common/constants/events.js';
import {
  PAYMENT_EVENT_PUBLISHER,
  type PaymentEventPublisher,
} from '../ports/payment-event-publisher.port.js';
import { isPositiveMoney, toMoney } from '../../../common/utils/money.util.js';
import type { DrizzleDb } from '../../../database/db.types.js';
import type { Payment } from '../../../database/schema/index.js';
import { WalletsService } from '../../accounts-wallet/services/wallets.service.js';
import { AUDIT_ACTOR_ROLES } from '../../audit/constants/audit.constants.js';
import {
  DEFAULT_REQUERY_SCHEDULE_CONFIG,
  REQUERY_SCHEDULE_CONFIG,
  computeInitialRequeryAt,
  type RequeryScheduleConfig,
} from '../../biller-integration/commands/requery-payment.config.js';
import {
  BILLER_TIMEOUT_MS,
  CURRENCY_EGP,
  MAX_RAW_ERROR_CODE_LENGTH,
  STRICT_BILLER_TIMEOUT_MS,
} from '../../biller-integration/constants/biller-integration.constants.js';
import {
  BILLER_RESULT_STATUS,
  type BillerPaymentInput,
  type BillerPaymentResult,
} from '../../biller-integration/dto/biller-result.dto.js';
import {
  CANONICAL_BILLER_ERROR_CODES,
  CANONICAL_ERROR_MESSAGES,
} from '../../biller-integration/errors/biller-error.types.js';
import { BillerHttpTimeoutError } from '../../biller-integration/errors/biller-integration.errors.js';
import { BillerAdapterFactory } from '../../biller-integration/factory/biller-adapter.factory.js';
import type { IBillerAdapter } from '../../biller-integration/interfaces/biller-adapter.interface.js';
import { PaymentAttemptRepository } from '../repositories/payment-attempt.repository.js';
import { PaymentRepository } from '../repositories/payment.repository.js';
import { PaymentStateMachine } from '../state-machine/payment-state-machine.js';
import {
  formatPaymentAttemptRequestHash,
  toPaymentResultSummary,
  type PaymentResultSummaryDto,
} from './payment-idempotency.service.js';

export const INITIAL_DISPATCH_ATTEMPT_NUMBER = 0;

export type PaymentExecutionOutcome =
  'Confirmed' | 'Accepted' | 'Refused' | 'Unknown' | 'AlreadyResolved';

export interface DispatchPaymentInput {
  readonly payment: Payment;
  readonly billerId: string;
  readonly fundingWalletId: string;
  readonly requestPayloadHash: string;
  readonly billerName?: string;
  readonly customerMobile?: string | null;
  readonly customerDeviceToken?: string | null;
  readonly customerEmail?: string | null;
}

interface PaymentEventNotificationEnrichment {
  readonly billerName?: string;
  readonly customerMobile?: string | null;
  readonly customerDeviceToken?: string | null;
  readonly customerEmail?: string | null;
}

function buildEventEnrichment(
  input: DispatchPaymentInput,
): PaymentEventNotificationEnrichment {
  return {
    ...(input.billerName !== undefined
      ? { billerName: input.billerName }
      : {}),
    ...(input.customerMobile !== undefined
      ? { customerMobile: input.customerMobile }
      : {}),
    ...(input.customerDeviceToken !== undefined
      ? { customerDeviceToken: input.customerDeviceToken }
      : {}),
    ...(input.customerEmail !== undefined
      ? { customerEmail: input.customerEmail }
      : {}),
  };
}

export interface PaymentExecutionResult {
  readonly outcome: PaymentExecutionOutcome;
  readonly payment: Payment;
  readonly result: PaymentResultSummaryDto;
  readonly message: string;
  readonly billerTransactionId: string | null;
  readonly receiptNumber: string | null;
  readonly nextRetryAt: Date | null;
  readonly scheduledRequeryOffsetsMinutes: readonly number[] | null;
}

type PostCommitEvent =
  | {
      readonly eventName: typeof PAYMENT_EVENTS.COMPLETED;
      readonly payload: PaymentCompletedEvent;
    }
  | {
      readonly eventName: typeof PAYMENT_EVENTS.FAILED;
      readonly payload: PaymentFailedEvent;
    };

interface TransactionResolution {
  readonly executionResult: PaymentExecutionResult;
  readonly postCommitEvent: PostCommitEvent | null;
}

function normalizeRawErrorCode(
  rawCode: string | null | undefined,
): string | null {
  if (!rawCode) {
    return null;
  }
  const trimmed = rawCode.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return trimmed.slice(0, MAX_RAW_ERROR_CODE_LENGTH);
}

@Injectable()
export class PaymentExecutionService {
  private readonly logger = new Logger(PaymentExecutionService.name);
  private readonly requerySchedule: RequeryScheduleConfig;
  private readonly billerTimeoutMs: number;

  constructor(
    @InjectDrizzle() private readonly db: DrizzleDb,
    private readonly paymentRepository: PaymentRepository,
    private readonly paymentAttemptRepository: PaymentAttemptRepository,
    private readonly paymentStateMachine: PaymentStateMachine,
    private readonly billerAdapterFactory: BillerAdapterFactory,
    private readonly walletsService: WalletsService,
    @Optional()
    @Inject(PAYMENT_EVENT_PUBLISHER)
    private readonly paymentEventPublisher?: PaymentEventPublisher,
    @Optional()
    @Inject(REQUERY_SCHEDULE_CONFIG)
    requerySchedule?: RequeryScheduleConfig,
    @Optional()
    @Inject(BILLER_TIMEOUT_MS)
    billerTimeoutMs?: number,
  ) {
    this.requerySchedule = requerySchedule ?? DEFAULT_REQUERY_SCHEDULE_CONFIG;
    this.billerTimeoutMs = billerTimeoutMs ?? STRICT_BILLER_TIMEOUT_MS;
  }

  /**
   * Dispatches a `SentToBiller` payment to the resolved biller adapter with a
   * strict 10-second timeout outside any open DB transaction, records
   * `PaymentAttempt` (`attemptNumber = 0`), and atomically resolves the outcome
   * (`Confirmed`, `Accepted`, `Refused`, or `Unknown` with 1/5/15m requery).
   *
   * `PAYMENT_EVENTS.COMPLETED` and `PAYMENT_EVENTS.FAILED` are emitted strictly
   * after the database transaction commits, and never for `Accepted` or `Unknown`.
   */
  async dispatchAndResolvePayment(
    input: DispatchPaymentInput,
    now?: Date,
  ): Promise<PaymentExecutionResult> {
    const adapter = await this.billerAdapterFactory.resolve(input.billerId);

    const paymentInput: BillerPaymentInput = {
      paymentReference: input.payment.paymentReference,
      idempotencyKey: input.payment.idempotencyKey,
      billerId: input.billerId,
      serviceId: input.payment.serviceId,
      customerIdentifier: input.payment.customerIdentifier,
      amount: toMoney(input.payment.billAmount),
      currency: CURRENCY_EGP,
    };

    // Execute external biller I/O strictly outside any database transaction.
    const billerResult = await this.dispatchWithTimeout(adapter, paymentInput);
    const resolvedAt = now ? new Date(now.getTime()) : new Date();

    const resolution = await this.db.transaction(async (tx) =>
      this.applyBillerOutcome(input, billerResult, resolvedAt, tx),
    );

    if (resolution.postCommitEvent !== null) {
      this.emitPostCommitEvent(resolution.postCommitEvent);
    }

    return resolution.executionResult;
  }

  private async dispatchWithTimeout(
    adapter: IBillerAdapter,
    paymentInput: BillerPaymentInput,
  ): Promise<BillerPaymentResult> {
    const startedAt = Date.now();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

    const timeoutPromise = new Promise<BillerPaymentResult>((resolve) => {
      timeoutHandle = setTimeout(() => {
        resolve({
          status: BILLER_RESULT_STATUS.Timeout,
          paymentReference: paymentInput.paymentReference,
          canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT,
          customerSafeReason:
            CANONICAL_ERROR_MESSAGES[
              CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT
            ],
          rawBillerErrorCode: 'ETIMEDOUT',
          elapsedMs: Math.max(Date.now() - startedAt, this.billerTimeoutMs),
        });
      }, this.billerTimeoutMs);
    });

    try {
      const payPromise = Promise.resolve()
        .then(() => adapter.pay(paymentInput))
        .catch((error: unknown): BillerPaymentResult => {
          if (error instanceof BillerHttpTimeoutError) {
            return {
              status: BILLER_RESULT_STATUS.Timeout,
              paymentReference: paymentInput.paymentReference,
              canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT,
              customerSafeReason:
                CANONICAL_ERROR_MESSAGES[
                  CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT
                ],
              rawBillerErrorCode: 'ETIMEDOUT',
              elapsedMs: error.elapsedMs,
            };
          }

          this.logger.error(
            `Unexpected error while dispatching payment ${paymentInput.paymentReference} to biller "${paymentInput.billerId}"`,
            error instanceof Error ? error.stack : String(error),
          );

          return {
            status: BILLER_RESULT_STATUS.TechnicalError,
            paymentReference: paymentInput.paymentReference,
            canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR,
            customerSafeReason:
              CANONICAL_ERROR_MESSAGES[
                CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR
              ],
            rawBillerErrorCode: 'UNEXPECTED_DISPATCH_ERROR',
            httpStatus: null,
          };
        });

      return await Promise.race([payPromise, timeoutPromise]);
    } finally {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  private async applyBillerOutcome(
    input: DispatchPaymentInput,
    billerResult: BillerPaymentResult,
    resolvedAt: Date,
    tx: Parameters<PaymentRepository['findForUpdate']>[1],
  ): Promise<TransactionResolution> {
    const lockedPayment = await this.paymentRepository.findForUpdate(
      input.payment.paymentId,
      tx,
    );
    if (!lockedPayment) {
      throw new NotFoundException(
        `Payment "${input.payment.paymentId}" was not found`,
      );
    }

    // Stale/duplicate transition guard: if an async callback or requery already
    // transitioned this payment out of SentToBiller, never double-charge or refund.
    if (lockedPayment.status !== 'SentToBiller') {
      this.logger.warn(
        `Skipping initial dispatch outcome (${billerResult.status}) for payment ${lockedPayment.paymentReference}: current status is already "${lockedPayment.status}"`,
      );

      return {
        executionResult: {
          outcome: 'AlreadyResolved',
          payment: lockedPayment,
          result: toPaymentResultSummary(lockedPayment),
          message:
            'Payment status was already updated by a concurrent confirmation or reconciliation event.',
          billerTransactionId: null,
          receiptNumber: null,
          nextRetryAt: lockedPayment.nextRetryAt,
          scheduledRequeryOffsetsMinutes: null,
        },
        postCommitEvent: null,
      };
    }

    const attemptRequestHash = formatPaymentAttemptRequestHash(
      input.requestPayloadHash,
    );

    const enrichment = buildEventEnrichment(input);

    switch (billerResult.status) {
      case BILLER_RESULT_STATUS.Confirmed:
        return this.resolveConfirmed(
          lockedPayment,
          input.fundingWalletId,
          attemptRequestHash,
          billerResult,
          enrichment,
          tx,
        );

      case BILLER_RESULT_STATUS.Accepted:
        return this.resolveAccepted(
          lockedPayment,
          attemptRequestHash,
          billerResult,
          tx,
        );

      case BILLER_RESULT_STATUS.Refused:
        return this.resolveRefused(
          lockedPayment,
          input.fundingWalletId,
          attemptRequestHash,
          billerResult,
          resolvedAt,
          enrichment,
          tx,
        );

      case BILLER_RESULT_STATUS.Timeout:
      case BILLER_RESULT_STATUS.TechnicalError:
        return this.resolveUncertainTimeout(
          lockedPayment,
          attemptRequestHash,
          billerResult,
          resolvedAt,
          tx,
        );
    }
  }

  private async resolveConfirmed(
    lockedPayment: Payment,
    fundingWalletId: string,
    attemptRequestHash: string,
    billerResult: Extract<
      BillerPaymentResult,
      { status: typeof BILLER_RESULT_STATUS.Confirmed }
    >,
    enrichment: PaymentEventNotificationEnrichment,
    tx: Parameters<PaymentRepository['findForUpdate']>[1],
  ): Promise<TransactionResolution> {
    const completedSnapshot = this.paymentStateMachine.transition(
      lockedPayment,
      'Completed',
    );

    const totalAmount = toMoney(lockedPayment.totalAmount);
    const serviceFee = toMoney(lockedPayment.serviceFee);
    const agentCommission = toMoney(lockedPayment.agentCommission);

    await this.walletsService.finalizeCharge(
      fundingWalletId,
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
        reason: `Payment ${lockedPayment.paymentReference} confirmed by biller`,
      },
    );

    if (lockedPayment.agentId !== null && isPositiveMoney(agentCommission)) {
      await this.walletsService.creditCommission(
        fundingWalletId,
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

    await this.paymentAttemptRepository.save(
      {
        paymentId: lockedPayment.paymentId,
        attemptNumber: INITIAL_DISPATCH_ATTEMPT_NUMBER,
        requestPayloadHash: attemptRequestHash,
        billerTransactionId: billerResult.billerTransactionId,
        outcome: 'Confirmed',
        errorCode: null,
        attemptedAt: billerResult.confirmedAt,
      },
      tx,
    );

    const updatedPayment = await this.paymentRepository.updateWithVersion(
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

    return {
      executionResult: {
        outcome: 'Confirmed',
        payment: updatedPayment,
        result: toPaymentResultSummary(updatedPayment),
        message: 'Payment completed successfully.',
        billerTransactionId: billerResult.billerTransactionId,
        receiptNumber: billerResult.receiptNumber ?? null,
        nextRetryAt: null,
        scheduledRequeryOffsetsMinutes: null,
      },
      postCommitEvent: {
        eventName: PAYMENT_EVENTS.COMPLETED,
        payload: {
          paymentId: updatedPayment.paymentId,
          paymentReference: updatedPayment.paymentReference,
          customerId: updatedPayment.customerId,
          agentId: updatedPayment.agentId,
          billAmount: toMoney(updatedPayment.billAmount),
          serviceFee: toMoney(updatedPayment.serviceFee),
          totalAmount: toMoney(updatedPayment.totalAmount),
          completedAt: billerResult.confirmedAt,
          ...enrichment,
        },
      },
    };
  }

  private async resolveAccepted(
    lockedPayment: Payment,
    attemptRequestHash: string,
    billerResult: Extract<
      BillerPaymentResult,
      { status: typeof BILLER_RESULT_STATUS.Accepted }
    >,
    tx: Parameters<PaymentRepository['findForUpdate']>[1],
  ): Promise<TransactionResolution> {
    await this.paymentAttemptRepository.save(
      {
        paymentId: lockedPayment.paymentId,
        attemptNumber: INITIAL_DISPATCH_ATTEMPT_NUMBER,
        requestPayloadHash: attemptRequestHash,
        billerTransactionId: billerResult.billerTransactionId,
        outcome: 'Accepted',
        errorCode: normalizeRawErrorCode(billerResult.subStatus),
        attemptedAt: billerResult.acceptedAt,
      },
      tx,
    );

    const message =
      billerResult.subStatus === 'PendingBatch'
        ? 'Payment accepted and queued for biller batch processing. You will be notified once confirmed.'
        : 'Payment accepted by biller and is awaiting asynchronous confirmation.';

    return {
      executionResult: {
        outcome: 'Accepted',
        payment: lockedPayment,
        result: toPaymentResultSummary(lockedPayment),
        message,
        billerTransactionId: billerResult.billerTransactionId,
        receiptNumber: null,
        nextRetryAt: lockedPayment.nextRetryAt,
        scheduledRequeryOffsetsMinutes: null,
      },
      postCommitEvent: null,
    };
  }

  private async resolveRefused(
    lockedPayment: Payment,
    fundingWalletId: string,
    attemptRequestHash: string,
    billerResult: Extract<
      BillerPaymentResult,
      { status: typeof BILLER_RESULT_STATUS.Refused }
    >,
    failedAt: Date,
    enrichment: PaymentEventNotificationEnrichment,
    tx: Parameters<PaymentRepository['findForUpdate']>[1],
  ): Promise<TransactionResolution> {
    const failedSnapshot = this.paymentStateMachine.transition(
      lockedPayment,
      'Failed',
    );
    const refundedSnapshot = this.paymentStateMachine.transition(
      failedSnapshot,
      'Refunded',
    );

    const totalAmount = toMoney(lockedPayment.totalAmount);

    await this.walletsService.releaseHold(
      fundingWalletId,
      totalAmount,
      lockedPayment.paymentId,
      tx,
      {
        referenceCode: lockedPayment.paymentReference,
        actor: {
          actorRole: AUDIT_ACTOR_ROLES.System,
          actorId: null,
        },
        reason: `Held wallet funds released after biller refusal for payment ${lockedPayment.paymentReference}`,
      },
    );

    await this.paymentAttemptRepository.save(
      {
        paymentId: lockedPayment.paymentId,
        attemptNumber: INITIAL_DISPATCH_ATTEMPT_NUMBER,
        requestPayloadHash: attemptRequestHash,
        billerTransactionId: billerResult.billerTransactionId,
        outcome: 'Refused',
        errorCode: normalizeRawErrorCode(billerResult.rawBillerErrorCode),
        attemptedAt: failedAt,
      },
      tx,
    );

    const updatedPayment = await this.paymentRepository.updateWithVersion(
      lockedPayment.paymentId,
      lockedPayment.version,
      {
        status: refundedSnapshot.status,
        failureReason: billerResult.customerSafeReason,
        nextRetryAt: null,
      },
      tx,
    );
    if (!updatedPayment) {
      throw new ConflictException(
        'Concurrent payment state modification detected',
      );
    }

    return {
      executionResult: {
        outcome: 'Refused',
        payment: updatedPayment,
        result: toPaymentResultSummary(updatedPayment),
        message: billerResult.customerSafeReason,
        billerTransactionId: billerResult.billerTransactionId,
        receiptNumber: null,
        nextRetryAt: null,
        scheduledRequeryOffsetsMinutes: null,
      },
      postCommitEvent: {
        eventName: PAYMENT_EVENTS.FAILED,
        payload: {
          paymentId: updatedPayment.paymentId,
          paymentReference: updatedPayment.paymentReference,
          customerId: updatedPayment.customerId,
          totalAmount: toMoney(updatedPayment.totalAmount),
          failureReason: billerResult.customerSafeReason,
          failedAt,
          ...enrichment,
        },
      },
    };
  }

  private async resolveUncertainTimeout(
    lockedPayment: Payment,
    attemptRequestHash: string,
    billerResult: Extract<
      BillerPaymentResult,
      {
        status:
          | typeof BILLER_RESULT_STATUS.Timeout
          | typeof BILLER_RESULT_STATUS.TechnicalError;
      }
    >,
    timeoutAt: Date,
    tx: Parameters<PaymentRepository['findForUpdate']>[1],
  ): Promise<TransactionResolution> {
    const unknownSnapshot = this.paymentStateMachine.transition(
      lockedPayment,
      'Unknown',
    );
    const nextRetryAt = computeInitialRequeryAt(
      timeoutAt,
      this.requerySchedule,
    );

    // Keep funds locked in held_balance (zero automatic refund!) and persist
    // attemptNumber = 0 with attemptedAt = timeoutAt so RequeryPaymentCommand
    // executes strictly at 1, 5, and 15 minutes from timeoutAt.
    await this.paymentAttemptRepository.save(
      {
        paymentId: lockedPayment.paymentId,
        attemptNumber: INITIAL_DISPATCH_ATTEMPT_NUMBER,
        requestPayloadHash: attemptRequestHash,
        billerTransactionId: null,
        outcome: 'Timeout',
        errorCode: normalizeRawErrorCode(billerResult.rawBillerErrorCode),
        attemptedAt: timeoutAt,
      },
      tx,
    );

    const updatedPayment = await this.paymentRepository.updateWithVersion(
      lockedPayment.paymentId,
      lockedPayment.version,
      {
        status: unknownSnapshot.status,
        retryCount: 0,
        nextRetryAt,
      },
      tx,
    );
    if (!updatedPayment) {
      throw new ConflictException(
        'Concurrent payment state modification detected',
      );
    }

    const message =
      billerResult.status === BILLER_RESULT_STATUS.Timeout
        ? 'Your payment is still being processed while we verify confirmation with the biller. Your funds remain safely held until verification completes.'
        : 'Your payment is still being processed due to a temporary communication issue with the biller. Your funds remain safely held while we verify the status.';

    return {
      executionResult: {
        outcome: 'Unknown',
        payment: updatedPayment,
        result: toPaymentResultSummary(updatedPayment),
        message,
        billerTransactionId: null,
        receiptNumber: null,
        nextRetryAt,
        scheduledRequeryOffsetsMinutes: [
          ...this.requerySchedule.intervalsMinutes,
        ],
      },
      postCommitEvent: null,
    };
  }

  private emitPostCommitEvent(event: PostCommitEvent): void {
    if (!this.paymentEventPublisher) {
      this.logger.warn(
        `PaymentEventPublisher is not configured; skipped post-commit event "${event.eventName}" for payment ${event.payload.paymentReference}`,
      );
      return;
    }

    try {
      if (event.eventName === PAYMENT_EVENTS.COMPLETED) {
        this.paymentEventPublisher.publishCompleted(event.payload);
      } else {
        this.paymentEventPublisher.publishFailed(event.payload);
      }
    } catch (error) {
      this.logger.error(
        `Post-commit event "${event.eventName}" publishing failed for payment ${event.payload.paymentReference}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
}
