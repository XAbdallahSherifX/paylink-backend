import { InjectDrizzle } from '@nestjs/drizzle';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { asc, eq } from 'drizzle-orm';
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';
import { toMoney } from '../../../common/utils/money.util.js';
import type { DrizzleDb } from '../../../database/db.types.js';
import {
  notifications,
  type LedgerEntryType,
  type NotificationChannel,
  type NotificationStatus,
  type PaymentAttemptOutcome,
  type PaymentStatus,
} from '../../../database/schema/index.js';
import { LedgerEntryRepository } from '../../accounts-wallet/repositories/ledger-entry.repository.js';
import { WalletRepository } from '../../accounts-wallet/repositories/wallet.repository.js';
import { AuditService } from '../../audit/audit.service.js';
import {
  AUDIT_ACTION_TYPES,
  AUDIT_ACTOR_ROLES,
  AUDIT_REDACTED_PLACEHOLDER,
  AUDIT_TARGET_ENTITIES,
} from '../../audit/constants/audit.constants.js';
import type {
  AuditJsonValue,
  AuditSnapshot,
} from '../../audit/dto/log-action.dto.js';
import { AuditLogRepository } from '../../audit/repositories/audit-log.repository.js';
import {
  isSensitiveAuditKey,
  redactAuditString,
} from '../../audit/utils/audit-redactor.util.js';
import { paymentReferenceParamSchema } from '../dto/payment-reference.dto.js';
import { PaymentAttemptRepository } from '../repositories/payment-attempt.repository.js';
import { PaymentRepository } from '../repositories/payment.repository.js';

export interface SupportPaymentSummaryDto {
  readonly paymentId: string;
  readonly paymentReference: string;
  readonly customerId: string;
  readonly agentId: string | null;
  readonly serviceId: string;
  readonly customerIdentifier: string;
  readonly billAmount: string;
  readonly serviceFee: string;
  readonly agentCommission: string;
  readonly totalAmount: string;
  readonly status: PaymentStatus;
  readonly failureReason: string | null;
  readonly retryCount: number;
  readonly nextRetryAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SupportStateTimelineItemDto {
  readonly auditId: string;
  readonly actionType: string;
  readonly actorRole: string;
  readonly actorId: string | null;
  readonly reason: string | null;
  readonly oldValue: AuditSnapshot | null;
  readonly newValue: AuditSnapshot | null;
  readonly createdAt: string;
}

export interface SupportLedgerEntryItemDto {
  readonly entryId: string;
  readonly walletId: string;
  readonly entryType: LedgerEntryType;
  readonly amount: string;
  readonly referenceCode: string;
  readonly createdAt: string;
}

export interface SupportBillerAttemptItemDto {
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly billerTransactionId: string | null;
  readonly outcome: PaymentAttemptOutcome;
  readonly errorCode: string | null;
  readonly attemptedAt: string;
}

export interface SupportNotificationItemDto {
  readonly notificationId: string;
  readonly channel: NotificationChannel;
  readonly recipientAddress: string;
  readonly status: NotificationStatus;
  readonly retryCount: number;
  readonly createdAt: string;
}

export interface SupportPaymentLookupResponseDto {
  readonly payment: SupportPaymentSummaryDto;
  readonly stateTimeline: readonly SupportStateTimelineItemDto[];
  readonly ledgerEntries: readonly SupportLedgerEntryItemDto[];
  readonly billerAttempts: readonly SupportBillerAttemptItemDto[];
  readonly notifications: readonly SupportNotificationItemDto[];
}

function redactSupportValue(value: unknown): AuditJsonValue {
  if (typeof value === 'string') {
    return redactAuditString(value);
  }
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'number'
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSupportValue(item));
  }
  if (typeof value === 'object') {
    return redactSupportRecord(value as Record<string, unknown>);
  }
  return null;
}

function redactSupportRecord(record: Record<string, unknown>): AuditSnapshot {
  const output: Record<string, AuditJsonValue> = {};
  for (const [key, val] of Object.entries(record)) {
    if (isSensitiveAuditKey(key)) {
      output[key] = AUDIT_REDACTED_PLACEHOLDER;
    } else {
      output[key] = redactSupportValue(val);
    }
  }
  return output;
}

function redactOptionalSnapshot(value: unknown): AuditSnapshot | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  return redactSupportRecord(value as Record<string, unknown>);
}

@Injectable()
export class SupportPaymentsService {
  constructor(
    @InjectDrizzle() private readonly db: DrizzleDb,
    private readonly paymentRepository: PaymentRepository,
    private readonly paymentAttemptRepository: PaymentAttemptRepository,
    private readonly walletRepository: WalletRepository,
    private readonly ledgerEntryRepository: LedgerEntryRepository,
    private readonly auditLogRepository: AuditLogRepository,
    private readonly auditService: AuditService,
  ) {}

  /**
   * Read-only Support investigation lookup by exact PayLink reference (FR-20).
   * Returns complete chronological lifecycle history, ledger entries, raw
   * biller attempt error codes, and notification statuses while redacting all
   * sensitive credentials/tokens/secrets, and records a `SupportLookup` audit log.
   */
  async lookupByReference(
    actor: AuthenticatedUser,
    rawReference: string,
  ): Promise<SupportPaymentLookupResponseDto> {
    const parsed = paymentReferenceParamSchema.safeParse(rawReference);
    if (!parsed.success) {
      const message =
        parsed.error.issues[0]?.message ??
        'Payment reference must match exact PayLink format PAY-YYYYMMDD-NNNN';
      throw new BadRequestException(message);
    }

    const normalizedReference = parsed.data;
    const payment =
      await this.paymentRepository.findByReference(normalizedReference);
    if (!payment) {
      throw new NotFoundException(
        `Payment with reference "${normalizedReference}" was not found`,
      );
    }

    const fundingOwnerId = payment.agentId ?? payment.customerId;
    const [wallet, attempts, auditLogs, notificationRows] = await Promise.all([
      this.walletRepository.findByUserId(fundingOwnerId),
      this.paymentAttemptRepository.findByPaymentId(payment.paymentId),
      this.auditLogRepository.findByTarget(
        AUDIT_TARGET_ENTITIES.Payment,
        payment.paymentId,
      ),
      this.db
        .select()
        .from(notifications)
        .where(eq(notifications.paymentId, payment.paymentId))
        .orderBy(asc(notifications.createdAt)),
    ]);

    const ledgerRows = wallet
      ? await this.ledgerEntryRepository.findByWalletAndTrigger(
          wallet.walletId,
          payment.paymentId,
        )
      : [];

    const chronologicalAuditLogs = [...auditLogs].sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
    );

    const chronologicalAttempts = [...attempts].sort(
      (a, b) => a.attemptNumber - b.attemptNumber,
    );

    const chronologicalLedger = [...ledgerRows].sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
    );

    const chronologicalNotifications = [...notificationRows].sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
    );

    await this.auditService.logAction({
      actorRole: AUDIT_ACTOR_ROLES.Support,
      actorId: actor.userId,
      actionType: AUDIT_ACTION_TYPES.SupportLookup,
      targetEntity: AUDIT_TARGET_ENTITIES.Payment,
      targetId: payment.paymentId,
      reason: `Support lookup for payment reference ${payment.paymentReference}`,
      newValue: {
        paymentReference: payment.paymentReference,
        status: payment.status,
      },
    });

    return {
      payment: {
        paymentId: payment.paymentId,
        paymentReference: payment.paymentReference,
        customerId: payment.customerId,
        agentId: payment.agentId,
        serviceId: payment.serviceId,
        customerIdentifier: payment.customerIdentifier,
        billAmount: toMoney(payment.billAmount),
        serviceFee: toMoney(payment.serviceFee),
        agentCommission: toMoney(payment.agentCommission),
        totalAmount: toMoney(payment.totalAmount),
        status: payment.status,
        failureReason: payment.failureReason,
        retryCount: payment.retryCount,
        nextRetryAt: payment.nextRetryAt
          ? payment.nextRetryAt.toISOString()
          : null,
        createdAt: payment.createdAt.toISOString(),
        updatedAt: payment.updatedAt.toISOString(),
      },
      stateTimeline: chronologicalAuditLogs.map((log) => ({
        auditId: log.auditId,
        actionType: log.actionType,
        actorRole: log.actorRole,
        actorId: log.actorId,
        reason: log.reason ? redactAuditString(log.reason) : null,
        oldValue: redactOptionalSnapshot(log.oldValue),
        newValue: redactOptionalSnapshot(log.newValue),
        createdAt: log.createdAt.toISOString(),
      })),
      ledgerEntries: chronologicalLedger.map((entry) => ({
        entryId: entry.entryId,
        walletId: entry.walletId,
        entryType: entry.entryType,
        amount: toMoney(entry.amount),
        referenceCode: entry.referenceCode,
        createdAt: entry.createdAt.toISOString(),
      })),
      billerAttempts: chronologicalAttempts.map((attempt) => ({
        attemptId: attempt.attemptId,
        attemptNumber: attempt.attemptNumber,
        billerTransactionId: attempt.billerTransactionId,
        outcome: attempt.outcome,
        errorCode: attempt.errorCode,
        attemptedAt: attempt.attemptedAt.toISOString(),
      })),
      notifications: chronologicalNotifications.map((notification) => ({
        notificationId: notification.notificationId,
        channel: notification.channel,
        recipientAddress: notification.recipientAddress,
        status: notification.status,
        retryCount: notification.retryCount,
        createdAt: notification.createdAt.toISOString(),
      })),
    };
  }
}
