import { Injectable } from '@nestjs/common';
import { compareMoney } from '../../../common/utils/money.util.js';
import { positiveEgpAmountSchema } from '../../accounts-wallet/dto/egp-money.schema.js';
import { FraudConfigService } from '../config/fraud-limits.config.js';
import {
  BaseFraudRuleHandler,
  type FraudCheckContext,
  type FraudValidationResult,
} from '../interfaces/fraud-rule-handler.interface.js';

@Injectable()
export class SingleLimitRule extends BaseFraudRuleHandler {
  constructor(private readonly fraudConfigService: FraudConfigService) {
    super();
  }

  protected evaluate(
    context: FraudCheckContext,
  ): Promise<FraudValidationResult> {
    const parsedAmount = positiveEgpAmountSchema.safeParse(context.billAmount);
    if (!parsedAmount.success) {
      return Promise.resolve({
        passed: false,
        code: 'SINGLE_LIMIT_EXCEEDED',
        ruleName: SingleLimitRule.name,
        reason:
          parsedAmount.error.issues[0]?.message ??
          'Bill amount must be a positive EGP decimal string with at most two decimal places',
        user: context.user,
      });
    }

    const billAmount = parsedAmount.data;
    const platformBounds = this.fraudConfigService.getSinglePaymentLimits();
    let effectiveMin = platformBounds.minAmount;
    let effectiveMax = platformBounds.maxAmount;

    if (context.serviceLimits) {
      const parsedServiceMin = positiveEgpAmountSchema.safeParse(
        context.serviceLimits.minAmount,
      );
      const parsedServiceMax = positiveEgpAmountSchema.safeParse(
        context.serviceLimits.maxAmount,
      );

      if (!parsedServiceMin.success || !parsedServiceMax.success) {
        return Promise.resolve({
          passed: false,
          code: 'SINGLE_LIMIT_EXCEEDED',
          ruleName: SingleLimitRule.name,
          reason: 'Service single-payment limits configuration is invalid',
          user: context.user,
        });
      }

      if (compareMoney(parsedServiceMin.data, effectiveMin) > 0) {
        effectiveMin = parsedServiceMin.data;
      }
      if (compareMoney(parsedServiceMax.data, effectiveMax) < 0) {
        effectiveMax = parsedServiceMax.data;
      }
    }

    if (compareMoney(effectiveMin, effectiveMax) > 0) {
      return Promise.resolve({
        passed: false,
        code: 'SINGLE_LIMIT_EXCEEDED',
        ruleName: SingleLimitRule.name,
        reason: 'Configured single-payment limit range is inconsistent',
        user: context.user,
      });
    }

    if (compareMoney(billAmount, effectiveMin) < 0) {
      return Promise.resolve({
        passed: false,
        code: 'SINGLE_LIMIT_EXCEEDED',
        ruleName: SingleLimitRule.name,
        reason: `Bill amount (${billAmount} EGP) is below the minimum single-payment limit of ${effectiveMin} EGP`,
        user: context.user,
      });
    }

    if (compareMoney(billAmount, effectiveMax) > 0) {
      return Promise.resolve({
        passed: false,
        code: 'SINGLE_LIMIT_EXCEEDED',
        ruleName: SingleLimitRule.name,
        reason: `Bill amount (${billAmount} EGP) exceeds the maximum single-payment limit of ${effectiveMax} EGP`,
        user: context.user,
      });
    }

    return Promise.resolve({
      passed: true,
      user: context.user,
    });
  }
}
