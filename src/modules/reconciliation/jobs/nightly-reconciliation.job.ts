import { Injectable } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import type { DailyReconciliationReportDto } from '../dto/reconciliation.dto.js';
import { ReconciliationService } from '../services/reconciliation.service.js';

/**
 * Nightly reconciliation cron job running at 02:00 Africa/Cairo time
 * to reconcile the previous Africa/Cairo calendar date across all active billers.
 */
@Injectable()
export class NightlyReconciliationJob {
  constructor(private readonly reconciliationService: ReconciliationService) {}

  @Cron('0 2 * * *', {
    name: 'nightly-biller-reconciliation',
    timeZone: 'Africa/Cairo',
  })
  async handleNightlyReconciliation(
    _settlementDate?: string,
  ): Promise<DailyReconciliationReportDto> {
    throw new Error(
      'NightlyReconciliationJob.handleNightlyReconciliation is not implemented yet',
    );
  }
}
