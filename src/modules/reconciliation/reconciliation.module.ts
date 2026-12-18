import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { BillerCatalogModule } from '../biller-catalog/biller-catalog.module.js';
import { PaymentProcessingModule } from '../payment-processing/payment-processing.module.js';
import { ReconciliationController } from './controllers/reconciliation.controller.js';
import { SETTLEMENT_FILE_PROVIDER } from './interfaces/settlement-file-provider.interface.js';
import { NightlyReconciliationJob } from './jobs/nightly-reconciliation.job.js';
import { SettlementFileParser } from './parsers/settlement-file.parser.js';
import { FileSystemSettlementFileProvider } from './providers/filesystem-settlement-file.provider.js';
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
    FileSystemSettlementFileProvider,
    {
      provide: SETTLEMENT_FILE_PROVIDER,
      useExisting: FileSystemSettlementFileProvider,
    },
    ReconciliationService,
    NightlyReconciliationJob,
  ],
  exports: [
    SettlementFileRepository,
    ReconciliationItemRepository,
    SettlementFileParser,
    SETTLEMENT_FILE_PROVIDER,
    ReconciliationService,
    NightlyReconciliationJob,
  ],
})
export class ReconciliationModule {}
