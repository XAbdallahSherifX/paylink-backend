import { InjectDrizzle } from '@nestjs/drizzle';
import { Injectable } from '@nestjs/common';
import type { DrizzleDb, DrizzleTx } from '../../../database/db.types.js';
import type { User } from '../../../database/schema/index.js';
import { UserRepository } from '../../accounts-wallet/repositories/user.repository.js';
import {
  getAccountBlockStatus,
  isManuallyBlocked,
  isVelocityBlocked,
} from '../../accounts-wallet/utils/account-block.util.js';
import { AuditService } from '../../audit/audit.service.js';
import {
  AUDIT_ACTION_TYPES,
  AUDIT_ACTOR_ROLES,
  AUDIT_TARGET_ENTITIES,
} from '../../audit/constants/audit.constants.js';
import { PaymentRepository } from '../../payment-processing/repositories/payment.repository.js';
import { FraudConfigService } from '../config/fraud-limits.config.js';
import {
  BaseFraudRuleHandler,
  type FraudCheckContext,
  type FraudValidationResult,
} from '../interfaces/fraud-rule-handler.interface.js';

const MS_PER_SECOND = 1_000;
const MS_PER_MINUTE = 60_000;

@Injectable()
export class VelocityRule extends BaseFraudRuleHandler {
  constructor(
    @InjectDrizzle() private readonly db: DrizzleDb,
    private readonly paymentRepository: PaymentRepository,
    private readonly userRepository: UserRepository,
    private readonly auditService: AuditService,
    private readonly fraudConfigService: FraudConfigService,
  ) {
    super();
  }

  protected async evaluate(
    context: FraudCheckContext,
  ): Promise<FraudValidationResult> {
    const now = context.now ?? new Date();
    const policy = this.fraudConfigService.getVelocityPolicy();
    const windowStart = new Date(
      now.getTime() - policy.windowSeconds * MS_PER_SECOND,
    );

    const distinctRequestCount = await this.countDistinctRequestsInWindow(
      context,
      windowStart,
    );

    if (distinctRequestCount <= policy.maxRequests) {
      return {
        passed: true,
        user: context.user,
      };
    }

    const requestedBlockedUntil = new Date(
      now.getTime() + policy.blockMinutes * MS_PER_MINUTE,
    );

    return this.executeInTransaction(context.tx, async (executorTx) => {
      const lockedUser = await this.loadLockedUser(context.user, executorTx);

      if (isManuallyBlocked(lockedUser)) {
        return {
          passed: false,
          code: 'ACCOUNT_BLOCKED',
          ruleName: VelocityRule.name,
          reason: 'Account is blocked and cannot perform bill payments',
          user: lockedUser,
          blockedUntil: null,
        };
      }

      if (isVelocityBlocked(lockedUser, now) && lockedUser.blockedUntil) {
        return {
          passed: false,
          code: 'VELOCITY_LIMIT_EXCEEDED',
          ruleName: VelocityRule.name,
          reason: `Velocity limit exceeded: account is temporarily blocked until ${lockedUser.blockedUntil.toISOString()}`,
          user: lockedUser,
          blockedUntil: lockedUser.blockedUntil,
        };
      }

      const updatedUser = await this.userRepository.save(
        {
          ...lockedUser,
          isBlocked: true,
          blockedUntil: requestedBlockedUntil,
        },
        executorTx,
      );

      await this.auditService.logAction(
        {
          actorRole: AUDIT_ACTOR_ROLES.System,
          actorId: null,
          actionType: AUDIT_ACTION_TYPES.AccountBlock,
          targetEntity: AUDIT_TARGET_ENTITIES.User,
          targetId: updatedUser.userId,
          reason: `Automated ${policy.blockMinutes}-minute velocity block applied after ${distinctRequestCount} distinct payment requests within ${policy.windowSeconds} seconds`,
          oldValue: {
            isBlocked: lockedUser.isBlocked,
            blockedUntil: lockedUser.blockedUntil
              ? lockedUser.blockedUntil.toISOString()
              : null,
            blockStatus: getAccountBlockStatus(lockedUser, now),
          },
          newValue: {
            isBlocked: updatedUser.isBlocked,
            blockedUntil: requestedBlockedUntil.toISOString(),
            blockStatus: 'VelocityBlocked',
            distinctRequestCount,
            maxRequests: policy.maxRequests,
            windowSeconds: policy.windowSeconds,
            blockMinutes: policy.blockMinutes,
          },
        },
        executorTx,
      );

      return {
        passed: false,
        code: 'VELOCITY_LIMIT_EXCEEDED',
        ruleName: VelocityRule.name,
        reason: `Velocity limit exceeded: more than ${policy.maxRequests} distinct payment requests within ${policy.windowSeconds} seconds; account blocked until ${requestedBlockedUntil.toISOString()}`,
        user: updatedUser,
        blockedUntil: requestedBlockedUntil,
      };
    });
  }

  private async countDistinctRequestsInWindow(
    context: FraudCheckContext,
    windowStart: Date,
  ): Promise<number> {
    const recentCount = await this.paymentRepository.countRecentAttempts(
      context.user.userId,
      windowStart,
      context.tx,
    );

    if (context.currentPaymentPersisted) {
      return recentCount;
    }

    const normalizedKey = context.idempotencyKey?.trim();
    if (
      normalizedKey &&
      typeof this.paymentRepository.findByIdempotencyKey === 'function'
    ) {
      const existing = await this.paymentRepository.findByIdempotencyKey(
        normalizedKey,
        context.tx,
      );
      if (existing && existing.customerId === context.user.userId) {
        return recentCount;
      }
    }

    return recentCount + 1;
  }

  private async loadLockedUser(
    fallbackUser: User,
    tx?: DrizzleTx,
  ): Promise<User> {
    if (tx && typeof this.userRepository.findForUpdate === 'function') {
      return (
        (await this.userRepository.findForUpdate(fallbackUser.userId, tx)) ??
        fallbackUser
      );
    }

    if (typeof this.userRepository.findById === 'function') {
      return (
        (await this.userRepository.findById(fallbackUser.userId, tx)) ??
        fallbackUser
      );
    }

    return fallbackUser;
  }

  private async executeInTransaction<T>(
    tx: DrizzleTx | undefined,
    work: (executorTx?: DrizzleTx) => Promise<T>,
  ): Promise<T> {
    if (tx) {
      return work(tx);
    }
    if (this.db && typeof this.db.transaction === 'function') {
      return this.db.transaction(async (innerTx) => work(innerTx));
    }
    return work(undefined);
  }
}
