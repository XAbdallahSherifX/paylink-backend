import { Module } from '@nestjs/common';
import { ReconciliationItemRepository } from './repositories/reconciliation-item.repository.js';
import { SettlementFileRepository } from './repositories/settlement-file.repository.js';

@Module({
  providers: [SettlementFileRepository, ReconciliationItemRepository],
  exports: [SettlementFileRepository, ReconciliationItemRepository],
})
export class ReconciliationModule {}
