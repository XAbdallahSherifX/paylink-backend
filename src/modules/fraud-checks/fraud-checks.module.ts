import { forwardRef, Module } from '@nestjs/common';
import { AccountsWalletModule } from '../accounts-wallet/accounts-wallet.module.js';
import { AuditModule } from '../audit/audit.module.js';
import { PaymentProcessingModule } from '../payment-processing/payment-processing.module.js';
import { FraudConfigService } from './config/fraud-limits.config.js';
import { FraudChecksService } from './fraud-checks.service.js';
import { BlockedAccountRule } from './rules/blocked-account.rule.js';
import { DailyLimitRule } from './rules/daily-limit.rule.js';
import { SingleLimitRule } from './rules/single-limit.rule.js';
import { VelocityRule } from './rules/velocity.rule.js';

@Module({
  imports: [
    AccountsWalletModule,
    AuditModule,
    forwardRef(() => PaymentProcessingModule),
  ],
  providers: [
    FraudConfigService,
    BlockedAccountRule,
    SingleLimitRule,
    DailyLimitRule,
    VelocityRule,
    FraudChecksService,
  ],
  exports: [
    FraudConfigService,
    BlockedAccountRule,
    SingleLimitRule,
    DailyLimitRule,
    VelocityRule,
    FraudChecksService,
  ],
})
export class FraudChecksModule {}
