import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { BillerCatalogModule } from '../biller-catalog/biller-catalog.module.js';
import { FeesController } from './fees.controller.js';
import {
  AGENT_COMMISSION_RATE_TOKEN,
  FeesService,
  loadAgentCommissionRate,
} from './fees.service.js';
import { FeeRuleRepository } from './repositories/fee-rule.repository.js';
import { PromotionRepository } from './repositories/promotion.repository.js';

@Module({
  imports: [BillerCatalogModule, AuditModule],
  controllers: [FeesController],
  providers: [
    PromotionRepository,
    FeeRuleRepository,
    {
      provide: AGENT_COMMISSION_RATE_TOKEN,
      useFactory: () => loadAgentCommissionRate(),
    },
    FeesService,
  ],
  exports: [PromotionRepository, FeesService], // Member 4 injects FeesService
})
export class FeesCommissionsModule {}