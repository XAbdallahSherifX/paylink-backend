import { Injectable } from '@nestjs/common';
import type {
  FraudCheckContext,
  FraudValidationResult,
  IFraudRuleHandler,
} from './interfaces/fraud-rule-handler.interface.js';
import { BlockedAccountRule } from './rules/blocked-account.rule.js';
import { DailyLimitRule } from './rules/daily-limit.rule.js';
import { SingleLimitRule } from './rules/single-limit.rule.js';
import { VelocityRule } from './rules/velocity.rule.js';

@Injectable()
export class FraudChecksService {
  private readonly ruleChain: IFraudRuleHandler;

  constructor(
    blockedAccountRule: BlockedAccountRule,
    singleLimitRule: SingleLimitRule,
    dailyLimitRule: DailyLimitRule,
    velocityRule: VelocityRule,
  ) {
    blockedAccountRule
      .setNext(singleLimitRule)
      .setNext(dailyLimitRule)
      .setNext(velocityRule);

    this.ruleChain = blockedAccountRule;
  }

  /**
   * Executes the full fraud and spending-limit validation chain in strict
   * order: BlockedAccountRule -> SingleLimitRule -> DailyLimitRule -> VelocityRule.
   *
   * Returns a structured pass/fail result so callers can persist `Rejected`
   * payment records, velocity account blocks, and audit logs atomically inside
   * a single database transaction without rollback conflicts.
   */
  async validatePayment(
    context: FraudCheckContext,
  ): Promise<FraudValidationResult> {
    return this.ruleChain.check(context);
  }
}
