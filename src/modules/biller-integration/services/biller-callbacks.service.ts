import crypto from 'node:crypto';
import { InjectDrizzle } from '@nestjs/drizzle';
import {
  ForbiddenException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { DbExecutor, DrizzleDb } from '../../../database/db.types.js';
import type { Payment, PaymentStatus } from '../../../database/schema/index.js';
import {
  AUDIT_ACTOR_ROLES,
  AUDIT_SERVICE,
  AUDIT_TARGET_ENTITIES,
} from '../../audit/constants/audit.constants.js';
import type { IAppendOnlyAuditService } from '../../audit/interfaces/audit-service.interface.js';
import { BillerServiceRepository } from '../../biller-catalog/repositories/biller-service.repository.js';
import { PaymentAttemptRepository } from '../../payment-processing/repositories/payment-attempt.repository.js';
import { PaymentRepository } from '../../payment-processing/repositories/payment.repository.js';
import { TOPUPNET_ERROR_MAPPER } from '../adapters/topupnet/topupnet.error-mapper.js';
import type {
  TopUpNetCallbackDto,
  TopUpNetCallbackResult,
} from '../dto/topupnet-callback.dto.js';
import {
  PAYMENT_FINALIZATION_PORT,
  type IPaymentFinalizationPort,
} from '../interfaces/payment-finalization.port.js';
import { BillerAdapterRepository } from '../repositories/biller-adapter.repository.js';

export const ASYNC_CALLBACK_EXCHANGE_TYPE = 'AsyncCallback' as const;

export type TopUpNetCallbackDisposition =
  | 'Processed'
  | 'DuplicateIgnored'
  | 'ConflictingIgnored';

export interface TopUpNetCallbackAckDto {
  readonly status: TopUpNetCallbackDisposition;
  readonly paymentReference: string;
  readonly paymentStatus: PaymentStatus;
  readonly outcome?: 'Confirmed' | 'Refused';
  readonly attemptNumber?: number;
  readonly billerTransactionId?: string | null;
}

const ACTIONABLE_PAYMENT_STATUSES: ReadonlySet<PaymentStatus> = new Set([
  'SentToBiller',
  'Unknown',
]);

const FAILED_TERMINAL_STATUSES: ReadonlySet<PaymentStatus> = new Set([
  'Failed',
  'Refunded',
  'Rejected',
]);

function computeAsyncCallbackPayloadHash(rawBody: string | Buffer): string {
  const buffer =
    typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
  const digest = crypto.createHash('sha256').update(buffer).digest('hex');
  return `${ASYNC_CALLBACK_EXCHANGE_TYPE}:${digest}`;
}

function classifyNonActionableCallback(
  currentStatus: PaymentStatus,
  callbackResult: TopUpNetCallbackResult,
): 'DuplicateIgnored' | 'ConflictingIgnored' {
  if (currentStatus === 'Completed' && callbackResult === 'success') {
    return 'DuplicateIgnored';
  }
  if (
    FAILED_TERMINAL_STATUSES.has(currentStatus) &&
    callbackResult === 'failed'
  ) {
    return 'DuplicateIgnored';
  }
  return 'ConflictingIgnored';
}

/**
 * Processes authenticated TopUpNet asynchronous callbacks idempotently
 * (FR-14 / Hard Case 6):
 * - Serializes concurrent duplicate callbacks per `paymentReference` using an
 *   in-process keyed lock AND a PostgreSQL `SELECT ... FOR UPDATE` row lock.
 * - Logs `PaymentAttempt` (`exchangeType = AsyncCallback`) and forwards
 *   actionable (`SentToBiller` / `Unknown`) outcomes to `PaymentsService`.
 * - Ignores duplicate (`DuplicateIgnored`) and opposite-outcome terminal
 *   (`ConflictingIgnored`) callbacks idempotently with `200 OK` without
 *   triggering duplicate charges, refunds, ledger entries, or notifications.
 */
@Injectable()
export class BillerCallbacksService {
  private readonly logger = new Logger(BillerCallbacksService.name);
  private readonly inFlightLocks = new Map<string, Promise<void>>();

  constructor(
    @InjectDrizzle() private readonly db: DrizzleDb,
    private readonly paymentRepository: PaymentRepository,
    private readonly paymentAttemptRepository: PaymentAttemptRepository,
    @Optional()
    @Inject(PAYMENT_FINALIZATION_PORT)
    private readonly paymentFinalizationPort?: IPaymentFinalizationPort,
    @Optional()
    @Inject(AUDIT_SERVICE)
    private readonly auditService?: IAppendOnlyAuditService,
    @Optional()
    private readonly billerServiceRepository?: BillerServiceRepository,
    @Optional()
    private readonly billerAdapterRepository?: BillerAdapterRepository,
  ) {}

  async processTopUpNetCallback(
    dto: TopUpNetCallbackDto,
    rawBody: string | Buffer,
  ): Promise<TopUpNetCallbackAckDto> {
    const lockKey = dto.paymentReference.trim().toLowerCase();
    const { ack, publishPostCommitEvent } = await this.withReferenceLock(
      lockKey,
      () =>
        this.executeInTransaction((tx) =>
          this.processLockedCallback(dto, rawBody, tx),
        ),
    );
    publishPostCommitEvent?.();
    return ack;
  }

  private async processLockedCallback(
    dto: TopUpNetCallbackDto,
    rawBody: string | Buffer,
    tx?: DbExecutor,
  ): Promise<{
    readonly ack: TopUpNetCallbackAckDto;
    readonly publishPostCommitEvent?: () => void;
  }> {
    const found = await this.paymentRepository.findByReference(
      dto.paymentReference,
      tx,
    );
    if (!found) {
      throw new NotFoundException(
        `Payment with reference "${dto.paymentReference}" was not found`,
      );
    }

    // Acquire row-level lock when executing inside an active Drizzle transaction
    const payment: Payment =
      tx && typeof this.paymentRepository.findForUpdate === 'function'
        ? ((await this.paymentRepository.findForUpdate(
            found.paymentId,
            tx as Parameters<PaymentRepository['findForUpdate']>[1],
          )) ?? found)
        : found;

    await this.assertTopUpNetOwnership(payment, tx);

    if (!ACTIONABLE_PAYMENT_STATUSES.has(payment.status)) {
      return {
        ack: await this.handleNonActionableCallback(payment, dto, tx),
      };
    }

    if (!this.paymentFinalizationPort) {
      throw new InternalServerErrorException(
        'Payment finalization port (PaymentsService) is not configured',
      );
    }

    const now = new Date();
    const requestPayloadHash = computeAsyncCallbackPayloadHash(rawBody);
    const billerTransactionId = dto.billerTransactionId ?? null;

    if (dto.result === 'success') {
      const finalization =
        await this.paymentFinalizationPort.finalizeConfirmedPayment(
          {
            payment,
            paymentReference: payment.paymentReference,
            billerTransactionId,
            exchangeType: ASYNC_CALLBACK_EXCHANGE_TYPE,
            confirmedAt: now,
            deferEventPublish: true,
          },
          tx,
        );

      if (finalization.alreadyFinalized) {
        return {
          ack: await this.handleNonActionableCallback(
            { ...payment, status: finalization.paymentStatus },
            dto,
            tx,
          ),
        };
      }

      const existingAttempts =
        await this.paymentAttemptRepository.findByPaymentId(
          payment.paymentId,
          tx,
        );
      const attemptNumber =
        existingAttempts.reduce(
          (max, attempt) => Math.max(max, attempt.attemptNumber),
          0,
        ) + 1;

      await this.paymentAttemptRepository.save(
        {
          paymentId: payment.paymentId,
          attemptNumber,
          requestPayloadHash,
          billerTransactionId,
          outcome: 'Confirmed',
          errorCode: null,
          attemptedAt: now,
        },
        tx,
      );

      this.logger.log(
        `Processed TopUpNet AsyncCallback (success) for ${payment.paymentReference} -> ${finalization.paymentStatus} (attempt #${attemptNumber})`,
      );

      return {
        ack: {
          status: 'Processed',
          paymentReference: payment.paymentReference,
          paymentStatus: finalization.paymentStatus,
          outcome: 'Confirmed',
          attemptNumber,
          billerTransactionId,
        },
        publishPostCommitEvent: finalization.publishPostCommitEvent,
      };
    }

    const mappedError = TOPUPNET_ERROR_MAPPER.map(dto.errorCode);
    const finalization =
      await this.paymentFinalizationPort.finalizeFailedPayment(
        {
          payment,
          paymentReference: payment.paymentReference,
          billerTransactionId,
          canonicalErrorCode: mappedError.canonicalCode,
          customerSafeReason: mappedError.customerSafeReason,
          rawBillerErrorCode: mappedError.rawBillerErrorCode,
          exchangeType: ASYNC_CALLBACK_EXCHANGE_TYPE,
          failedAt: now,
          deferEventPublish: true,
        },
        tx,
      );

    if (finalization.alreadyFinalized) {
      return {
        ack: await this.handleNonActionableCallback(
          { ...payment, status: finalization.paymentStatus },
          dto,
          tx,
        ),
      };
    }

    const existingAttempts =
      await this.paymentAttemptRepository.findByPaymentId(
        payment.paymentId,
        tx,
      );
    const attemptNumber =
      existingAttempts.reduce(
        (max, attempt) => Math.max(max, attempt.attemptNumber),
        0,
      ) + 1;

    await this.paymentAttemptRepository.save(
      {
        paymentId: payment.paymentId,
        attemptNumber,
        requestPayloadHash,
        billerTransactionId,
        outcome: 'Refused',
        errorCode: mappedError.rawBillerErrorCode,
        attemptedAt: now,
      },
      tx,
    );

    this.logger.log(
      `Processed TopUpNet AsyncCallback (failed) for ${payment.paymentReference} -> ${finalization.paymentStatus} (attempt #${attemptNumber}, rawErrorCode=${mappedError.rawBillerErrorCode ?? 'NONE'})`,
    );

    return {
      ack: {
        status: 'Processed',
        paymentReference: payment.paymentReference,
        paymentStatus: finalization.paymentStatus,
        outcome: 'Refused',
        attemptNumber,
        billerTransactionId,
      },
      publishPostCommitEvent: finalization.publishPostCommitEvent,
    };
  }

  private async assertTopUpNetOwnership(
    payment: Payment,
    tx?: DbExecutor,
  ): Promise<void> {
    if (!this.billerServiceRepository || !this.billerAdapterRepository) {
      return;
    }

    const service = await this.billerServiceRepository.findById(
      payment.serviceId,
      tx,
    );
    const adapter = service
      ? typeof this.billerAdapterRepository.findByBillerIdWithCode === 'function'
        ? await this.billerAdapterRepository.findByBillerIdWithCode(
            service.billerId,
            tx,
          )
        : await this.billerAdapterRepository.findByBillerId(
            service.billerId,
            tx,
          )
      : null;

    const billerCode =
      adapter && 'billerCode' in adapter && typeof adapter.billerCode === 'string'
        ? adapter.billerCode.trim().toUpperCase()
        : null;
    const isTopUpNet =
      adapter !== null &&
      (adapter.adapterType === 'ASYNC_REST' || billerCode === 'TOPUPNET');

    if (service && isTopUpNet) {
      return;
    }

    const reason = `CallbackBillerMismatch: Rejected TopUpNet callback for payment ${payment.paymentReference} owned by non-TopUpNet biller`;
    this.logger.warn(reason);

    if (this.auditService) {
      await this.auditService.logAction(
        {
          actorRole: AUDIT_ACTOR_ROLES.System,
          actorId: null,
          actionType: 'CallbackBillerMismatch',
          targetEntity: AUDIT_TARGET_ENTITIES.Payment,
          targetId: payment.paymentId,
          reason,
          newValue: {
            expectedBiller: 'TopUpNet',
            actualBillerId: service?.billerId ?? null,
            actualAdapterType: adapter?.adapterType ?? null,
            paymentReference: payment.paymentReference,
          },
        },
        tx,
      );
    }

    throw new ForbiddenException('Callback biller mismatch for payment reference');
  }

  private async handleNonActionableCallback(
    payment: Payment,
    dto: TopUpNetCallbackDto,
    tx?: DbExecutor,
  ): Promise<TopUpNetCallbackAckDto> {
    const disposition = classifyNonActionableCallback(
      payment.status,
      dto.result,
    );
    const reason =
      disposition === 'DuplicateIgnored'
        ? `DuplicateIgnored: TopUpNet callback (${dto.result}) ignored for payment already in status ${payment.status}`
        : `ConflictingIgnored: TopUpNet callback (${dto.result}) conflicts with payment status ${payment.status}`;

    if (disposition === 'DuplicateIgnored') {
      this.logger.log(
        `${reason} (paymentReference=${payment.paymentReference})`,
      );
    } else {
      this.logger.warn(
        `${reason} (paymentReference=${payment.paymentReference})`,
      );
    }

    if (this.auditService) {
      await this.auditService.logAction(
        {
          actorRole: AUDIT_ACTOR_ROLES.System,
          actorId: null,
          actionType:
            disposition === 'DuplicateIgnored'
              ? 'CallbackDuplicateIgnored'
              : 'CallbackConflictingIgnored',
          targetEntity: AUDIT_TARGET_ENTITIES.Payment,
          targetId: payment.paymentId,
          reason,
          newValue: {
            biller: 'TopUpNet',
            exchangeType: ASYNC_CALLBACK_EXCHANGE_TYPE,
            disposition,
            paymentReference: payment.paymentReference,
            currentStatus: payment.status,
            callbackResult: dto.result,
            billerTransactionId: dto.billerTransactionId ?? null,
            rawBillerErrorCode: dto.errorCode ?? null,
          },
        },
        tx,
      );
    }

    return {
      status: disposition,
      paymentReference: payment.paymentReference,
      paymentStatus: payment.status,
    };
  }

  private async executeInTransaction<T>(
    work: (tx?: DbExecutor) => Promise<T>,
  ): Promise<T> {
    if (this.db && typeof this.db.transaction === 'function') {
      return this.db.transaction(async (tx) => work(tx));
    }
    return work(undefined);
  }

  private async withReferenceLock<T>(
    key: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.inFlightLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.inFlightLocks.set(key, tail);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.inFlightLocks.get(key) === tail) {
        this.inFlightLocks.delete(key);
      }
    }
  }
}
