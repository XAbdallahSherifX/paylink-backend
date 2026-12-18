import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { BillerCatalogModule } from '../biller-catalog/biller-catalog.module.js';
import { PaymentProcessingModule } from '../payment-processing/payment-processing.module.js';
import { ReconciliationController } from './controllers/reconciliation.controller.js';
import { NightlyReconciliationJob } from './jobs/nightly-reconciliation.job.js';
import { SettlementFileParser } from './parsers/settlement-file.parser.js';
import { ReconciliationItemRepository } from './repositories/reconciliation-item.repository.js';
import { SettlementFileRepository } from './repositories/settlement-file.repository.js';
import { ReconciliationService } from './services/reconciliation.service.js';

@Module({
  imports: [AuditModule, BillerCatalogModule, PaymentProcessingModule],
  controllers: [ReconciliationController],
  providers: [
    SettlementFileRepository,
    ReconciliationItemRepository,
    SettlementFileParser,
    ReconciliationService,
    NightlyReconciliationJob,
  ],
  exports: [
    SettlementFileRepository,
    ReconciliationItemRepository,
    SettlementFileParser,
    ReconciliationService,
    NightlyReconciliationJob,
  ],
})
export class ReconciliationModule {}
