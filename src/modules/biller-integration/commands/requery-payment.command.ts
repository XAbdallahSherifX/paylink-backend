import crypto from 'node:crypto';
import { InjectDrizzle } from '@nestjs/drizzle';
import {
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import type { DbExecutor, DrizzleDb } from '../../../database/db.types.js';
import type {
  Payment,
  PaymentAttempt,
  PaymentAttemptOutcome,
  PaymentStatus,
} from '../../../database/schema/index.js';
import {
  AUDIT_ACTOR_ROLES,
  AUDIT_SERVICE,
  AUDIT_TARGET_ENTITIES,
} from '../../audit/constants/audit.constants.js';
import type { IAppendOnlyAuditService } from '../../audit/interfaces/audit-service.interface.js';
import { BillerServiceRepository } from '../../biller-catalog/repositories/biller-service.repository.js';
import { PaymentAttemptRepository } from '../../payment-processing/repositories/payment-attempt.repository.js';
import { PaymentRepository } from '../../payment-processing/repositories/payment.repository.js';
import {
  BILLER_RESULT_STATUS,
  type BillerRequeryResult,
} from '../dto/biller-result.dto.js';
import { CANONICAL_BILLER_ERROR_CODES } from '../errors/biller-error.types.js';
import { BillerAdapterFactory } from '../factory/biller-adapter.factory.js';
import {
  PAYMENT_FINALIZATION_PORT,
  type IPaymentFinalizationPort,
} from '../interfaces/payment-finalization.port.js';
import {
  DEFAULT_REQUERY_SCHEDULE_CONFIG,
  REQUERY_CLOCK,
  REQUERY_SCHEDULE_CONFIG,
  computeNextRequeryAt,
  type RequeryClock,
  type RequeryScheduleConfig,
} from './requery-payment.config.js';

export const REQUERY_EXCHANGE_TYPE = 'ReQuery' as const;

const MINUTE_MS = 60_000;

export interface ICommand<TInput, TOutput> {
  execute(input: TInput): Promise<TOutput>;
}

export interface RequeryPaymentExecuteOptions {
  /** Override schedule due check (e.g., manual Support-triggered re-query). */
  readonly force?: boolean;
  /** Explicit original `timeoutAt` override (otherwise derived from attempt/payment records). */
  readonly timeoutAt?: Date;
}

export type RequeryInconclusiveReason =
  | 'NoRecordYet'
  | 'Pending'
  | 'BillerTimeout'
  | 'BillerError';

export type RequeryPaymentExecutionResult =
  | {
      readonly status: 'Confirmed';
      readonly paymentId: string;
      readonly paymentReference: string;
      readonly paymentStatus: PaymentStatus;
      readonly requeryAttemptNumber: number;
      readonly attemptNumber: number;
      readonly billerTransactionId: string;
      readonly nextRetryAt: null;
    }
  | {
      readonly status: 'Refused';
      readonly paymentId: string;
      readonly paymentReference: string;
      readonly paymentStatus: PaymentStatus;
      readonly requeryAttemptNumber: number;
      readonly attemptNumber: number;
      readonly rawBillerErrorCode: string | null;
      readonly nextRetryAt: null;
    }
  | {
      readonly status: 'Inconclusive';
      readonly inconclusiveReason: RequeryInconclusiveReason;
      readonly paymentId: string;
      readonly paymentReference: string;
      readonly paymentStatus: 'Unknown';
      readonly requeryAttemptNumber: number;
      readonly attemptNumber: number;
      readonly rawBillerErrorCode: string | null;
      readonly nextRetryAt: Date | null;
      readonly retriesExhausted: boolean;
    }
  | {
      readonly status: 'SkippedNotUnknown';
      readonly paymentId: string;
      readonly paymentReference: string;
      readonly paymentStatus: PaymentStatus;
    }
  | {
      readonly status: 'NotDueYet';
      readonly paymentId: string;
      readonly paymentReference: string;
      readonly paymentStatus: 'Unknown';
      readonly nextRetryAt: Date;
    }
  | {
      readonly status: 'RetriesExhausted';
      readonly paymentId: string;
      readonly paymentReference: string;
      readonly paymentStatus: 'Unknown';
      readonly retryCount: number;
    }
  | {
      readonly status: 'AlreadyInFlight';
      readonly paymentId: string;
    };

function computeRequeryPayloadHash(
  paymentReference: string,
  requeryAttemptNumber: number,
  executedAt: Date,
): string {
  const digest = crypto
    .createHash('sha256')
    .update(
      `${REQUERY_EXCHANGE_TYPE}:${paymentReference}:${requeryAttemptNumber}:${executedAt.toISOString()}`,
    )
    .digest('hex');
  return `${REQUERY_EXCHANGE_TYPE}:${requeryAttemptNumber}:${digest}`;
}

function isLiveNoRecordYet(result: BillerRequeryResult): boolean {
  return (
    result.status === BILLER_RESULT_STATUS.NotFound ||
    (result.status === BILLER_RESULT_STATUS.Refused &&
      result.canonicalErrorCode === CANONICAL_BILLER_ERROR_CODES.PAYMENT_NOT_FOUND)
  );
}

function deriveInconclusiveDetails(result: BillerRequeryResult): {
  readonly inconclusiveReason: RequeryInconclusiveReason;
  readonly attemptOutcome: PaymentAttemptOutcome;
  readonly billerTransactionId: string | null;
  readonly rawBillerErrorCode: string | null;
} {
  if (result.status === BILLER_RESULT_STATUS.Accepted) {
    return {
      inconclusiveReason: 'Pending',
      attemptOutcome: 'Accepted',
      billerTransactionId: result.billerTransactionId,
      rawBillerErrorCode: result.subStatus ?? null,
    };
  }

  if (result.status === BILLER_RESULT_STATUS.Timeout) {
    return {
      inconclusiveReason: 'BillerTimeout',
      attemptOutcome: 'Timeout',
      billerTransactionId: null,
      rawBillerErrorCode: result.rawBillerErrorCode,
    };
  }

  if (result.status === BILLER_RESULT_STATUS.NotFound) {
    return {
      inconclusiveReason: 'NoRecordYet',
      attemptOutcome: 'Timeout',
      billerTransactionId: null,
      rawBillerErrorCode: result.rawBillerErrorCode,
    };
  }

  if (isLiveNoRecordYet(result) && result.status === BILLER_RESULT_STATUS.Refused) {
    return {
      inconclusiveReason: 'NoRecordYet',
      attemptOutcome: 'Timeout',
      billerTransactionId: result.billerTransactionId,
      rawBillerErrorCode: result.rawBillerErrorCode,
    };
  }

  return {
    inconclusiveReason: 'BillerError',
    attemptOutcome: 'Timeout',
    billerTransactionId: null,
    rawBillerErrorCode:
      result.status === BILLER_RESULT_STATUS.TechnicalError
        ? result.rawBillerErrorCode
        : null,
  };
}

function resolveTimeoutAt(
  payment: Payment,
  existingAttempts: readonly PaymentAttempt[],
  schedule: RequeryScheduleConfig,
  explicitTimeoutAt?: Date,
): Date {
  if (explicitTimeoutAt) {
    return explicitTimeoutAt;
  }

  // Prefer the original live pay() Timeout attempt (excluding prior ReQuery attempts)
  const initialTimeoutAttempt = existingAttempts.find(
    (attempt) =>
      attempt.outcome === 'Timeout' &&
      !attempt.requestPayloadHash.startsWith(`${REQUERY_EXCHANGE_TYPE}:`),
  );
  if (initialTimeoutAttempt) {
    return initialTimeoutAttempt.attemptedAt;
  }

  // Otherwise reverse-derive timeoutAt from the scheduled nextRetryAt using the current retryCount offset
  if (payment.nextRetryAt !== null) {
    const currentOffsetMinutes = schedule.intervalsMinutes[payment.retryCount];
    if (currentOffsetMinutes !== undefined) {
      return new Date(
        payment.nextRetryAt.getTime() - currentOffsetMinutes * MINUTE_MS,
      );
    }
  }

  return payment.updatedAt;
}

/**
 * Command-pattern worker (`execute(paymentId)`) that re-queries `Unknown`
 * payments using `BillerAdapterFactory` on the configurable 1 / 5 / 15-minute
 * schedule measured from `timeoutAt` (up to 3 total attempts, FR-13).
 *
 * Uses a 3-phase flow (fast pre-flight read -> lock-free outbound HTTP call ->
 * short `SELECT ... FOR UPDATE` transaction) so DB locks are never held across
 * 10-second biller network calls and concurrent async callbacks never race.
 */
@Injectable()
export class RequeryPaymentCommand
  implements ICommand<string, RequeryPaymentExecutionResult>
{
  private readonly logger = new Logger(RequeryPaymentCommand.name);
  private readonly schedule: RequeryScheduleConfig;
  private readonly clock: RequeryClock;
  private sweepRunning = false;
  private readonly inFlightPaymentIds = new Set<string>();

  constructor(
    @InjectDrizzle() private readonly db: DrizzleDb,
    private readonly paymentRepository: PaymentRepository,
    private readonly paymentAttemptRepository: PaymentAttemptRepository,
    private readonly billerServiceRepository: BillerServiceRepository,
    private readonly billerAdapterFactory: BillerAdapterFactory,
    @Optional()
    @Inject(PAYMENT_FINALIZATION_PORT)
    private readonly paymentFinalizationPort?: IPaymentFinalizationPort,
    @Optional()
    @Inject(AUDIT_SERVICE)
    private readonly auditService?: IAppendOnlyAuditService,
    @Optional()
    @Inject(REQUERY_SCHEDULE_CONFIG)
    schedule?: RequeryScheduleConfig,
    @Optional()
    @Inject(REQUERY_CLOCK)
    clock?: RequeryClock,
  ) {
    this.schedule = schedule ?? DEFAULT_REQUERY_SCHEDULE_CONFIG;
    this.clock = clock ?? (() => new Date());
  }

  /**
   * Periodic scheduled worker sweeping all due `Unknown` payments
   * (`status = 'Unknown' AND next_retry_at <= now`) every minute.
   */
  @Cron(CronExpression.EVERY_MINUTE, {
    name: 'paylink-unknown-payment-requery',
  })
  async runScheduledSweep(): Promise<RequeryPaymentExecutionResult[]> {
    if (this.sweepRunning) {
      this.logger.warn(
        'Skipping scheduled ReQuery sweep because previous sweep is still running',
      );
      return [];
    }

    this.sweepRunning = true;
    try {
      const now = this.nowUtc();
      const duePayments = await this.paymentRepository.findDueRetries(now);
      const results: RequeryPaymentExecutionResult[] = [];

      for (const payment of duePayments) {
        try {
          const result = await this.execute(payment.paymentId);
          results.push(result);
        } catch (error) {
          this.logger.error(
            `Scheduled ReQuery failed for payment ${payment.paymentReference} (${payment.paymentId})`,
            error instanceof Error ? error.stack : String(error),
          );
        }
      }

      return results;
    } finally {
      this.sweepRunning = false;
    }
  }

  /**
   * Executes a single scheduled re-query command for `paymentId`.
   */
  async execute(
    paymentId: string,
    options: RequeryPaymentExecuteOptions = {},
  ): Promise<RequeryPaymentExecutionResult> {
    if (this.inFlightPaymentIds.has(paymentId)) {
      this.logger.warn(
        `Skipping overlapping ReQuery execution for in-flight payment "${paymentId}"`,
      );
      return {
        status: 'AlreadyInFlight',
        paymentId,
      };
    }

    this.inFlightPaymentIds.add(paymentId);
    try {
      const now = this.nowUtc();

      // Phase 1: Fast pre-flight read (no DB lock held across outbound HTTP call)
      const initialPayment = await this.paymentRepository.findById(paymentId);
      if (!initialPayment) {
        throw new NotFoundException(`Payment "${paymentId}" was not found`);
      }

      if (initialPayment.status !== 'Unknown') {
        return {
          status: 'SkippedNotUnknown',
          paymentId: initialPayment.paymentId,
          paymentReference: initialPayment.paymentReference,
          paymentStatus: initialPayment.status,
        };
      }

      if (initialPayment.retryCount >= this.schedule.maxAttempts) {
        return {
          status: 'RetriesExhausted',
          paymentId: initialPayment.paymentId,
          paymentReference: initialPayment.paymentReference,
          paymentStatus: 'Unknown',
          retryCount: initialPayment.retryCount,
        };
      }

      if (
        !options.force &&
        initialPayment.nextRetryAt !== null &&
        now.getTime() < initialPayment.nextRetryAt.getTime()
      ) {
        return {
          status: 'NotDueYet',
          paymentId: initialPayment.paymentId,
          paymentReference: initialPayment.paymentReference,
          paymentStatus: 'Unknown',
          nextRetryAt: initialPayment.nextRetryAt,
        };
      }

      const service = await this.billerServiceRepository.findById(
        initialPayment.serviceId,
      );
      if (!service) {
        throw new NotFoundException(
          `Biller service "${initialPayment.serviceId}" for payment "${paymentId}" was not found`,
        );
      }

      const adapter = await this.billerAdapterFactory.resolve(
        service.billerId,
        undefined,
        { allowInactive: true },
      );

      // Phase 2: Outbound biller re-query (strict 10s per-biller timeout, zero DB lock held)
      const requeryResult = await adapter.requery(
        initialPayment.paymentReference,
      );

      // Phase 3: Short atomic transaction with pessimistic row lock + fresh state check
      const { result, publishPostCommitEvent } =
        await this.executeInTransaction((tx) =>
          this.applyRequeryOutcome(
            initialPayment.paymentId,
            requeryResult,
            options.timeoutAt,
            initialPayment.retryCount,
            options.force === true,
            tx,
          ),
        );
      publishPostCommitEvent?.();
      return result;
    } finally {
      this.inFlightPaymentIds.delete(paymentId);
    }
  }

  private async applyRequeryOutcome(
    paymentId: string,
    requeryResult: BillerRequeryResult,
    explicitTimeoutAt: Date | undefined,
    expectedRetryCount: number,
    force: boolean,
    tx?: DbExecutor,
  ): Promise<{
    readonly result: RequeryPaymentExecutionResult;
    readonly publishPostCommitEvent?: () => void;
  }> {
    const locked =
      tx && typeof this.paymentRepository.findForUpdate === 'function'
        ? await this.paymentRepository.findForUpdate(
            paymentId,
            tx as Parameters<PaymentRepository['findForUpdate']>[1],
          )
        : await this.paymentRepository.findById(paymentId, tx);

    if (!locked) {
      throw new NotFoundException(`Payment "${paymentId}" was not found`);
    }

    // Re-check under lock in case an async callback finalized the payment while HTTP requery was in flight
    if (locked.status !== 'Unknown') {
      this.logger.log(
        `Skipping stale ReQuery outcome (${requeryResult.status}) for ${locked.paymentReference}: status is already "${locked.status}"`,
      );
      return {
        result: {
          status: 'SkippedNotUnknown',
          paymentId: locked.paymentId,
          paymentReference: locked.paymentReference,
          paymentStatus: locked.status,
        },
      };
    }

    if (locked.retryCount >= this.schedule.maxAttempts) {
      this.logger.warn(
        `Skipping ReQuery outcome (${requeryResult.status}) for ${locked.paymentReference}: retryCount (${locked.retryCount}) already reached maxAttempts (${this.schedule.maxAttempts})`,
      );
      return {
        result: {
          status: 'RetriesExhausted',
          paymentId: locked.paymentId,
          paymentReference: locked.paymentReference,
          paymentStatus: 'Unknown',
          retryCount: locked.retryCount,
        },
      };
    }

    const attemptedAt = this.nowUtc();
    const existingAttempts =
      await this.paymentAttemptRepository.findByPaymentId(locked.paymentId, tx);
    const maxExistingAttemptNumber = existingAttempts.reduce(
      (max, attempt) => Math.max(max, attempt.attemptNumber),
      0,
    );

    const requeryAttemptNumber = locked.retryCount + 1;
    const dbAttemptNumber = Math.max(
      requeryAttemptNumber,
      maxExistingAttemptNumber + 1,
    );
    const requestPayloadHash = computeRequeryPayloadHash(
      locked.paymentReference,
      requeryAttemptNumber,
      attemptedAt,
    );

    // Case 1: Definitive biller confirmation -> forward to PaymentsService and cancel remaining retries
    if (requeryResult.status === BILLER_RESULT_STATUS.Confirmed) {
      if (!this.paymentFinalizationPort) {
        throw new InternalServerErrorException(
          'Payment finalization port (PaymentsService) is not configured',
        );
      }

      const finalization =
        await this.paymentFinalizationPort.finalizeConfirmedPayment(
          {
            payment: locked,
            paymentReference: locked.paymentReference,
            billerTransactionId: requeryResult.billerTransactionId,
            exchangeType: REQUERY_EXCHANGE_TYPE,
            confirmedAt: requeryResult.confirmedAt,
            deferEventPublish: true,
          },
          tx,
        );

      if (finalization.alreadyFinalized) {
        this.logger.log(
          `Skipping stale ReQuery confirmation for ${locked.paymentReference}: already finalized as ${finalization.paymentStatus}`,
        );
        return {
          result: {
            status: 'SkippedNotUnknown',
            paymentId: locked.paymentId,
            paymentReference: locked.paymentReference,
            paymentStatus: finalization.paymentStatus,
          },
        };
      }

      await this.paymentAttemptRepository.save(
        {
          paymentId: locked.paymentId,
          attemptNumber: dbAttemptNumber,
          requestPayloadHash,
          billerTransactionId: requeryResult.billerTransactionId,
          outcome: 'Confirmed',
          errorCode: null,
          attemptedAt,
        },
        tx,
      );

      this.logger.log(
        `ReQuery attempt #${requeryAttemptNumber} confirmed payment ${locked.paymentReference} -> ${finalization.paymentStatus}`,
      );

      return {
        result: {
          status: 'Confirmed',
          paymentId: locked.paymentId,
          paymentReference: locked.paymentReference,
          paymentStatus: finalization.paymentStatus,
          requeryAttemptNumber,
          attemptNumber: dbAttemptNumber,
          billerTransactionId: requeryResult.billerTransactionId,
          nextRetryAt: null,
        },
        publishPostCommitEvent: finalization.publishPostCommitEvent,
      };
    }

    // Case 2: Explicit biller refusal (excluding inconclusive live "no record yet" / PAYMENT_NOT_FOUND / NotFound)
    if (
      requeryResult.status === BILLER_RESULT_STATUS.Refused &&
      !isLiveNoRecordYet(requeryResult)
    ) {
      if (!this.paymentFinalizationPort) {
        throw new InternalServerErrorException(
          'Payment finalization port (PaymentsService) is not configured',
        );
      }

      const finalization =
        await this.paymentFinalizationPort.finalizeFailedPayment(
          {
            payment: locked,
            paymentReference: locked.paymentReference,
            billerTransactionId: requeryResult.billerTransactionId,
            canonicalErrorCode: requeryResult.canonicalErrorCode,
            customerSafeReason: requeryResult.customerSafeReason,
            rawBillerErrorCode: requeryResult.rawBillerErrorCode,
            exchangeType: REQUERY_EXCHANGE_TYPE,
            failedAt: attemptedAt,
            deferEventPublish: true,
          },
          tx,
        );

      if (finalization.alreadyFinalized) {
        this.logger.log(
          `Skipping stale ReQuery refusal for ${locked.paymentReference}: already finalized as ${finalization.paymentStatus}`,
        );
        return {
          result: {
            status: 'SkippedNotUnknown',
            paymentId: locked.paymentId,
            paymentReference: locked.paymentReference,
            paymentStatus: finalization.paymentStatus,
          },
        };
      }

      await this.paymentAttemptRepository.save(
        {
          paymentId: locked.paymentId,
          attemptNumber: dbAttemptNumber,
          requestPayloadHash,
          billerTransactionId: requeryResult.billerTransactionId,
          outcome: 'Refused',
          errorCode: requeryResult.rawBillerErrorCode,
          attemptedAt,
        },
        tx,
      );

      this.logger.log(
        `ReQuery attempt #${requeryAttemptNumber} received explicit refusal for ${locked.paymentReference} -> ${finalization.paymentStatus} (rawErrorCode=${requeryResult.rawBillerErrorCode ?? 'NONE'})`,
      );

      return {
        result: {
          status: 'Refused',
          paymentId: locked.paymentId,
          paymentReference: locked.paymentReference,
          paymentStatus: finalization.paymentStatus,
          requeryAttemptNumber,
          attemptNumber: dbAttemptNumber,
          rawBillerErrorCode: requeryResult.rawBillerErrorCode,
          nextRetryAt: null,
        },
        publishPostCommitEvent: finalization.publishPostCommitEvent,
      };
    }

    // Case 3: Inconclusive (Pending, live NoRecordYet/NotFound, 5xx/network TechnicalError, or Timeout)
    // Verify retry slot wasn't already advanced by another worker while HTTP requery was in flight.
    if (
      !force &&
      (locked.retryCount !== expectedRetryCount ||
        (locked.nextRetryAt !== null &&
          attemptedAt.getTime() < locked.nextRetryAt.getTime()))
    ) {
      this.logger.warn(
        `Skipping stale inconclusive ReQuery for ${locked.paymentReference}: retry slot already advanced (expectedRetryCount=${expectedRetryCount}, currentRetryCount=${locked.retryCount}, nextRetryAt=${locked.nextRetryAt?.toISOString() ?? 'null'})`,
      );
      return {
        result: {
          status: 'NotDueYet',
          paymentId: locked.paymentId,
          paymentReference: locked.paymentReference,
          paymentStatus: 'Unknown',
          nextRetryAt: locked.nextRetryAt ?? attemptedAt,
        },
      };
    }

    // Keep payment in Unknown with funds held (ZERO automatic refund!) and advance 1/5/15m schedule.
    const inconclusive = deriveInconclusiveDetails(requeryResult);
    await this.paymentAttemptRepository.save(
      {
        paymentId: locked.paymentId,
        attemptNumber: dbAttemptNumber,
        requestPayloadHash,
        billerTransactionId: inconclusive.billerTransactionId,
        outcome: inconclusive.attemptOutcome,
        errorCode: inconclusive.rawBillerErrorCode,
        attemptedAt,
      },
      tx,
    );

    const timeoutAt = resolveTimeoutAt(
      locked,
      existingAttempts,
      this.schedule,
      explicitTimeoutAt,
    );
    const nextRetryAt = computeNextRequeryAt(
      timeoutAt,
      requeryAttemptNumber,
      this.schedule,
    );
    const retriesExhausted = nextRetryAt === null;

    const updated = await this.paymentRepository.updateWithVersion(
      locked.paymentId,
      locked.version,
      {
        retryCount: requeryAttemptNumber,
        nextRetryAt,
      },
      tx,
    );

    if (!updated) {
      this.logger.warn(
        `ReQuery version conflict while updating schedule for ${locked.paymentReference} (expectedVersion=${locked.version})`,
      );
      const latest = await this.paymentRepository.findById(locked.paymentId, tx);
      if (latest && latest.status !== 'Unknown') {
        return {
          result: {
            status: 'SkippedNotUnknown',
            paymentId: latest.paymentId,
            paymentReference: latest.paymentReference,
            paymentStatus: latest.status,
          },
        };
      }
    }

    if (retriesExhausted) {
      this.logger.warn(
        `ReQuery exhausted all ${this.schedule.maxAttempts} attempts for ${locked.paymentReference}; keeping Unknown with funds held for nightly reconciliation`,
      );

      if (this.auditService) {
        await this.auditService.logAction(
          {
            actorRole: AUDIT_ACTOR_ROLES.System,
            actorId: null,
            actionType: 'RequeryRetriesExhausted',
            targetEntity: AUDIT_TARGET_ENTITIES.Payment,
            targetId: locked.paymentId,
            reason: `Exhausted all ${this.schedule.maxAttempts} scheduled ReQuery attempts; payment remains Unknown with funds held pending nightly reconciliation`,
            newValue: {
              exchangeType: REQUERY_EXCHANGE_TYPE,
              paymentReference: locked.paymentReference,
              retryCount: requeryAttemptNumber,
              inconclusiveReason: inconclusive.inconclusiveReason,
              rawBillerErrorCode: inconclusive.rawBillerErrorCode,
            },
          },
          tx,
        );
      }
    } else {
      this.logger.log(
        `ReQuery attempt #${requeryAttemptNumber} inconclusive (${inconclusive.inconclusiveReason}) for ${locked.paymentReference}; next retry at ${nextRetryAt.toISOString()}`,
      );
    }

    return {
      result: {
        status: 'Inconclusive',
        inconclusiveReason: inconclusive.inconclusiveReason,
        paymentId: locked.paymentId,
        paymentReference: locked.paymentReference,
        paymentStatus: 'Unknown',
        requeryAttemptNumber,
        attemptNumber: dbAttemptNumber,
        rawBillerErrorCode: inconclusive.rawBillerErrorCode,
        nextRetryAt,
        retriesExhausted,
      },
    };
  }

  private nowUtc(): Date {
    const raw = this.clock();
    return new Date(raw.getTime());
  }

  private async executeInTransaction<T>(
    work: (tx?: DbExecutor) => Promise<T>,
  ): Promise<T> {
    if (this.db && typeof this.db.transaction === 'function') {
      return this.db.transaction(async (tx) => work(tx));
    }
    return work(undefined);
  }
}
