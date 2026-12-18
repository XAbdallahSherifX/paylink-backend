import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { BillerCatalogModule } from '../biller-catalog/biller-catalog.module.js';
import { PaymentProcessingModule } from '../payment-processing/payment-processing.module.js';
import { ReconciliationController } from './controllers/reconciliation.controller.js';
import {
  SETTLEMENT_FILE_PROVIDER,
  type ISettlementFileProvider,
} from './interfaces/settlement-file-provider.interface.js';
import { NightlyReconciliationJob } from './jobs/nightly-reconciliation.job.js';
import { SettlementFileParser } from './parsers/settlement-file.parser.js';
import { ReconciliationItemRepository } from './repositories/reconciliation-item.repository.js';
import { SettlementFileRepository } from './repositories/settlement-file.repository.js';
import { ReconciliationService } from './services/reconciliation.service.js';

const defaultSettlementFileProvider: ISettlementFileProvider = {
  async getSettlementFile() {
    return null;
  },
};

@Module({
  imports: [AuditModule, BillerCatalogModule, PaymentProcessingModule],
  controllers: [ReconciliationController],
  providers: [
    SettlementFileRepository,
    ReconciliationItemRepository,
    SettlementFileParser,
    {
      provide: SETTLEMENT_FILE_PROVIDER,
      useValue: defaultSettlementFileProvider,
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
