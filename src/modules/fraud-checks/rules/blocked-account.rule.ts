import { Injectable } from '@nestjs/common';
import {
  getAccountBlockStatus,
  isAccountBlocked,
} from '../../accounts-wallet/utils/account-block.util.js';
import {
  BaseFraudRuleHandler,
  type FraudCheckContext,
  type FraudValidationResult,
} from '../interfaces/fraud-rule-handler.interface.js';

@Injectable()
export class BlockedAccountRule extends BaseFraudRuleHandler {
  protected evaluate(
    context: FraudCheckContext,
  ): Promise<FraudValidationResult> {
    const now = context.now ?? new Date();
    const { user } = context;

    if (!isAccountBlocked(user, now)) {
      return Promise.resolve({ passed: true, user });
    }

    const blockStatus = getAccountBlockStatus(user, now);
    if (blockStatus === 'VelocityBlocked' && user.blockedUntil !== null) {
      return Promise.resolve({
        passed: false,
        code: 'ACCOUNT_BLOCKED',
        ruleName: BlockedAccountRule.name,
        reason: `Account is temporarily blocked due to velocity limits until ${user.blockedUntil.toISOString()}`,
        user,
        blockedUntil: user.blockedUntil,
      });
    }

    return Promise.resolve({
      passed: false,
      code: 'ACCOUNT_BLOCKED',
      ruleName: BlockedAccountRule.name,
      reason: 'Account is blocked and cannot perform bill payments',
      user,
      blockedUntil: null,
    });
  }
}
