import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import type { DailyReconciliationReportDto } from '../dto/reconciliation.dto.js';
import { ReconciliationService } from '../services/reconciliation.service.js';

/**
 * Nightly reconciliation cron job running at 02:00 Africa/Cairo time
 * to reconcile staged settlement files for the prior Africa/Cairo calendar date
 * across all active billers.
 */
@Injectable()
export class NightlyReconciliationJob {
  private readonly logger = new Logger(NightlyReconciliationJob.name);

  constructor(private readonly reconciliationService: ReconciliationService) {}

  @Cron('0 2 * * *', {
    name: 'nightly-biller-reconciliation',
    timeZone: 'Africa/Cairo',
  })
  async handleNightlyReconciliation(
    settlementDate?: string,
  ): Promise<DailyReconciliationReportDto> {
    this.logger.log(
      `Starting nightly reconciliation job${settlementDate ? ` for ${settlementDate}` : ' for prior Africa/Cairo date'}`,
    );

    const report =
      await this.reconciliationService.runNightlyReconciliation(settlementDate);

    this.logger.log(
      `Completed nightly reconciliation for ${report.settlementDate}: ` +
        `${report.summary.reconciledBillers}/${report.summary.totalBillers} billers reconciled, ` +
        `${report.summary.missingBillers} missing, ${report.summary.rejectedFiles} rejected, ` +
        `${report.summary.matchedCount} matched (${report.summary.matchedTotalAmount} EGP), ` +
        `${report.summary.discrepancyCount} discrepancies`,
    );

    return report;
  }
}
