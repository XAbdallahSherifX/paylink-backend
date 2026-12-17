import { Injectable } from '@nestjs/common';
import { Role } from '../../../common/enums/role.enum.js';
import { addMoney, compareMoney } from '../../../common/utils/money.util.js';
import { positiveEgpAmountSchema } from '../../accounts-wallet/dto/egp-money.schema.js';
import { AccountLimitsService } from '../../accounts-wallet/utils/account-limits.util.js';
import { PaymentRepository } from '../../payment-processing/repositories/payment.repository.js';
import {
  BaseFraudRuleHandler,
  type FraudCheckContext,
  type FraudValidationResult,
} from '../interfaces/fraud-rule-handler.interface.js';

const CAIRO_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Cairo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/**
 * Formats a UTC instant into its `YYYY-MM-DD` calendar date in `Africa/Cairo`.
 */
export function toCairoCalendarDate(at: Date): string {
  const parts = CAIRO_DATE_FORMATTER.formatToParts(at);
  const year = parts.find((part) => part.type === 'year')?.value;
  const month = parts.find((part) => part.type === 'month')?.value;
  const day = parts.find((part) => part.type === 'day')?.value;

  if (!year || !month || !day) {
    throw new Error('Failed to resolve Africa/Cairo calendar date');
  }

  return `${year}-${month}-${day}`;
}

@Injectable()
export class DailyLimitRule extends BaseFraudRuleHandler {
  constructor(
    private readonly paymentRepository: PaymentRepository,
    private readonly accountLimitsService: AccountLimitsService,
  ) {
    super();
  }

  protected async evaluate(
    context: FraudCheckContext,
  ): Promise<FraudValidationResult> {
    const parsedAmount = positiveEgpAmountSchema.safeParse(context.billAmount);
    if (!parsedAmount.success) {
      return {
        passed: false,
        code: 'DAILY_LIMIT_EXCEEDED',
        ruleName: DailyLimitRule.name,
        reason:
          parsedAmount.error.issues[0]?.message ??
          'Bill amount must be a positive EGP decimal string with at most two decimal places',
        user: context.user,
      };
    }

    const now = context.now ?? new Date();
    const cairoDate = toCairoCalendarDate(now);
    const billAmount = parsedAmount.data;

    const dailySpent = await this.paymentRepository.sumDailyAmount(
      context.user.userId,
      cairoDate,
      context.tx,
    );
    const dailyLimit = this.accountLimitsService.getDailyPaymentLimitForUser(
      context.user,
    );
    const projectedDailyTotal = addMoney(dailySpent, billAmount);

    if (compareMoney(projectedDailyTotal, dailyLimit) > 0) {
      const accountTier =
        context.user.role === Role.Agent
          ? 'agent'
          : context.user.verificationLevel === 'Verified'
            ? 'verified'
            : 'basic';

      return {
        passed: false,
        code: 'DAILY_LIMIT_EXCEEDED',
        ruleName: DailyLimitRule.name,
        reason: `Daily payment limit exceeded: adding ${billAmount} EGP to today's ${dailySpent} EGP total (${projectedDailyTotal} EGP) exceeds the ${accountTier} daily limit of ${dailyLimit} EGP`,
        user: context.user,
      };
    }

    return {
      passed: true,
      user: context.user,
    };
  }
}
