import type { DrizzleTx } from '../../../database/db.types.js';
import type { User } from '../../../database/schema/index.js';

export type FraudRejectionCode =
  | 'ACCOUNT_BLOCKED'
  | 'SINGLE_LIMIT_EXCEEDED'
  | 'DAILY_LIMIT_EXCEEDED'
  | 'VELOCITY_LIMIT_EXCEEDED';

export interface FraudCheckServiceBounds {
  readonly minAmount: string;
  readonly maxAmount: string;
}

export interface FraudCheckContext {
  readonly user: User;
  /** Exact DECIMAL(19, 2) EGP string representing principal bill amount. */
  readonly billAmount: string;
  /** Request idempotency key used to prevent double-counting duplicate retries. */
  readonly idempotencyKey?: string;
  /** Optional service-specific bounds intersected with platform bounds. */
  readonly serviceLimits?: FraudCheckServiceBounds;
  /**
   * Indicates whether the current payment request has already been persisted
   * in `payments` inside `tx` prior to invoking fraud checks.
   */
  readonly currentPaymentPersisted?: boolean;
  /** Evaluation timestamp (defaults to current UTC time when omitted). */
  readonly now?: Date;
  /** Active database transaction handle for consistent queries and atomic velocity blocking. */
  readonly tx?: DrizzleTx;
}

export type FraudValidationResult =
  | {
      readonly passed: true;
      readonly user: User;
    }
  | {
      readonly passed: false;
      readonly code: FraudRejectionCode;
      readonly reason: string;
      readonly ruleName: string;
      readonly user: User;
      readonly blockedUntil?: Date | null;
    };

export interface IFraudRuleHandler {
  setNext(next: IFraudRuleHandler): IFraudRuleHandler;
  check(context: FraudCheckContext): Promise<FraudValidationResult>;
}

/**
 * Shared Chain-of-Responsibility base handler so concrete rules focus solely
 * on their domain check and pass control uniformly when passing.
 */
export abstract class BaseFraudRuleHandler implements IFraudRuleHandler {
  private nextHandler: IFraudRuleHandler | null = null;

  setNext(next: IFraudRuleHandler): IFraudRuleHandler {
    this.nextHandler = next;
    return next;
  }

  async check(context: FraudCheckContext): Promise<FraudValidationResult> {
    const result = await this.evaluate(context);
    if (!result.passed) {
      return result;
    }

    if (this.nextHandler) {
      return this.nextHandler.check({
        ...context,
        user: result.user,
      });
    }

    return result;
  }

  protected abstract evaluate(
    context: FraudCheckContext,
  ): Promise<FraudValidationResult>;
}
