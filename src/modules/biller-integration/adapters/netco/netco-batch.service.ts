import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { addMoney } from '../../../../common/utils/money.util.js';
import { CURRENCY_EGP } from '../../constants/biller-integration.constants.js';
import {
  BILLER_RESULT_STATUS,
  billerPaymentInputSchema,
  billerPaymentResultSchema,
  type BillerPaymentInput,
  type BillerPaymentResult,
} from '../../dto/biller-result.dto.js';
import { BillerConfigurationError } from '../../errors/biller-integration.errors.js';
import {
  DEFAULT_NETCO_CONFIG,
  NETCO_CONFIG,
  type NetCoConfig,
} from './netco.config.js';
import {
  generateNetCoBatchCsv,
  parseNetCoResultCsv,
  type NetCoCsvRowError,
} from './netco.csv.js';
import { NETCO_ERROR_MAPPER } from './netco.error-mapper.js';
import {
  NETCO_BATCH_STORE,
  type INetCoBatchStore,
  type NetCoFinalPaymentResult,
  type StagedNetCoPayment,
} from './netco.store.js';

export const NETCO_BATCH_OUTCOME_HANDLER = Symbol(
  'NETCO_BATCH_OUTCOME_HANDLER',
);

export interface NetCoBatchPaymentOutcome {
  readonly batchId: string;
  readonly paymentReference: string;
  readonly billerId: string;
  /**
   * Canonical finalization target for `PaymentsService`:
   * - `Completed`: debit held wallet funds and mark payment Completed
   * - `Failed`: mark payment Failed and release/refund held wallet funds
   */
  readonly targetPaymentOutcome: 'Completed' | 'Failed';
  readonly result: NetCoFinalPaymentResult;
}

/**
 * Port implemented by `PaymentsService` to receive finalized next-morning
 * NetCo batch CSV outcomes without creating a circular dependency between
 * `biller-integration` and `payment-processing`.
 */
export interface INetCoBatchOutcomeHandler {
  handleBatchOutcome(outcome: NetCoBatchPaymentOutcome): Promise<void>;
}

export interface NetCoBatchExportOptions {
  readonly batchDate?: Date;
  readonly writeToDisk?: boolean;
  readonly outputDir?: string;
}

export interface NetCoBatchExportResult {
  readonly batchId: string;
  readonly exportedAt: Date;
  readonly recordCount: number;
  /** Exact DECIMAL(19, 2) EGP total computed via `money.util.ts`. */
  readonly totalAmount: string;
  readonly csvContent: string;
  readonly filePath?: string;
}

export interface NetCoResultIngestionOptions {
  readonly batchId?: string;
  readonly billerId?: string;
  readonly outcomeHandler?: INetCoBatchOutcomeHandler;
}

export interface NetCoResultIngestionSummary {
  readonly batchId: string;
  readonly totalRows: number;
  readonly confirmedCount: number;
  readonly refusedCount: number;
  readonly duplicateSkippedCount: number;
  readonly rowErrors: NetCoCsvRowError[];
  readonly outcomes: NetCoBatchPaymentOutcome[];
}

function formatUtcDateStamp(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}${month}${day}`;
}

/**
 * Coordinates NetCo daily batch CSV staging, once-per-day outbound CSV export,
 * and next-morning result CSV ingestion forwarding finalized outcomes to
 * `PaymentsService` via `INetCoBatchOutcomeHandler`.
 */
@Injectable()
export class NetCoBatchService {
  private readonly config: NetCoConfig;

  constructor(
    @Inject(NETCO_BATCH_STORE) private readonly store: INetCoBatchStore,
    @Optional()
    @Inject(NETCO_CONFIG)
    config?: Partial<NetCoConfig>,
    @Optional()
    @Inject(NETCO_BATCH_OUTCOME_HANDLER)
    private readonly defaultOutcomeHandler?: INetCoBatchOutcomeHandler,
  ) {
    this.config = {
      ...DEFAULT_NETCO_CONFIG,
      ...config,
    };
  }

  async stagePayment(input: BillerPaymentInput): Promise<StagedNetCoPayment> {
    const validated = billerPaymentInputSchema.parse(input);
    return this.store.stagePayment({
      paymentReference: validated.paymentReference,
      idempotencyKey: validated.idempotencyKey,
      billerId: validated.billerId,
      serviceId: validated.serviceId,
      customerIdentifier: validated.customerIdentifier,
      amount: validated.amount,
      currency: CURRENCY_EGP,
      stagedAt: new Date(),
    });
  }

  async getPaymentRecord(
    paymentReference: string,
  ): Promise<StagedNetCoPayment | null> {
    return this.store.findByPaymentReference(paymentReference);
  }

  /**
   * Once-per-day scheduled export of staged NetCo payments (23:00 Africa/Cairo).
   */
  @Cron('0 23 * * *', {
    name: 'netco-daily-batch-export',
    timeZone: 'Africa/Cairo',
  })
  async runScheduledDailyBatchExport(): Promise<NetCoBatchExportResult> {
    return this.exportDailyBatch({
      writeToDisk: Boolean(this.config.outboundDir),
    });
  }

  /**
   * Atomically drains all currently staged NetCo payments into a daily RFC-4180
   * outbound CSV batch file and computes the exact DECIMAL(19, 2) batch total.
   */
  async exportDailyBatch(
    options: NetCoBatchExportOptions = {},
  ): Promise<NetCoBatchExportResult> {
    const exportedAt = options.batchDate ?? new Date();
    const batchId = `NETCO-BATCH-${formatUtcDateStamp(exportedAt)}`;
    const entries = await this.store.drainPendingForExport(batchId, exportedAt);

    let totalAmount = '0.00';
    for (const entry of entries) {
      totalAmount = addMoney(totalAmount, entry.amount);
    }

    const csvContent = generateNetCoBatchCsv(entries);
    let filePath: string | undefined;

    if (options.writeToDisk) {
      const targetDir = options.outputDir ?? this.config.outboundDir;
      if (!targetDir) {
        throw new BillerConfigurationError(
          'Cannot write NetCo daily batch CSV to disk: outboundDir is not configured',
        );
      }
      await mkdir(targetDir, { recursive: true });
      filePath = path.join(targetDir, `${batchId}.csv`);
      await writeFile(filePath, csvContent, 'utf8');
    }

    return {
      batchId,
      exportedAt,
      recordCount: entries.length,
      totalAmount,
      csvContent,
      ...(filePath ? { filePath } : {}),
    };
  }

  /**
   * Parses a next-morning NetCo result CSV file, maps Confirmed vs. Refused
   * outcomes into canonical DTOs, persists finalization idempotently, and
   * forwards each newly finalized outcome to `PaymentsService`.
   */
  async ingestResultCsv(
    csvContent: string,
    options: NetCoResultIngestionOptions = {},
  ): Promise<NetCoResultIngestionSummary> {
    const parsed = parseNetCoResultCsv(csvContent);
    const batchId =
      options.batchId?.trim() ||
      `NETCO-RESULT-${formatUtcDateStamp(new Date())}`;
    const handler = options.outcomeHandler ?? this.defaultOutcomeHandler;
    const fallbackBillerId = options.billerId ?? 'netco';

    let confirmedCount = 0;
    let refusedCount = 0;
    let duplicateSkippedCount = 0;
    const outcomes: NetCoBatchPaymentOutcome[] = [];

    for (const row of parsed.rows) {
      const canonicalResult: NetCoFinalPaymentResult =
        row.outcome === 'Confirmed'
          ? (billerPaymentResultSchema.parse({
              status: BILLER_RESULT_STATUS.Confirmed,
              paymentReference: row.paymentReference,
              billerTransactionId: row.billerTransactionId!,
              amount: row.amount!,
              currency: CURRENCY_EGP,
              confirmedAt: row.processedAt,
              receiptNumber: row.receiptNumber,
            }) as Extract<BillerPaymentResult, { status: 'Confirmed' }>)
          : (() => {
              const mapped = NETCO_ERROR_MAPPER.map(row.rawErrorCode);
              return billerPaymentResultSchema.parse({
                status: BILLER_RESULT_STATUS.Refused,
                paymentReference: row.paymentReference,
                billerTransactionId: row.billerTransactionId,
                canonicalErrorCode: mapped.canonicalCode,
                customerSafeReason: mapped.customerSafeReason,
                rawBillerErrorCode: mapped.rawBillerErrorCode,
              }) as Extract<BillerPaymentResult, { status: 'Refused' }>;
            })();

      const existing = await this.store.findByPaymentReference(
        row.paymentReference,
      );
      if (existing?.state === 'Finalized') {
        duplicateSkippedCount++;
        continue;
      }

      const billerId = existing?.billerId ?? fallbackBillerId;
      const outcome: NetCoBatchPaymentOutcome = {
        batchId,
        paymentReference: row.paymentReference,
        billerId,
        targetPaymentOutcome:
          canonicalResult.status === BILLER_RESULT_STATUS.Confirmed
            ? 'Completed'
            : 'Failed',
        result: canonicalResult,
      };

      // Forward to PaymentsService BEFORE marking Finalized so transient
      // settlement/refund failures remain safely retryable on CSV re-ingestion.
      if (handler) {
        await handler.handleBatchOutcome(outcome);
      }

      await this.store.recordFinalOutcome(
        row.paymentReference,
        canonicalResult,
        batchId,
        billerId,
      );

      if (canonicalResult.status === BILLER_RESULT_STATUS.Confirmed) {
        confirmedCount++;
      } else {
        refusedCount++;
      }
      outcomes.push(outcome);
    }

    return {
      batchId,
      totalRows: parsed.totalRows,
      confirmedCount,
      refusedCount,
      duplicateSkippedCount,
      rowErrors: parsed.rowErrors,
      outcomes,
    };
  }

  async ingestResultFile(
    filePath: string,
    options: NetCoResultIngestionOptions = {},
  ): Promise<NetCoResultIngestionSummary> {
    const csvContent = await readFile(filePath, 'utf8');
    const derivedBatchId =
      options.batchId ?? path.basename(filePath, path.extname(filePath));
    return this.ingestResultCsv(csvContent, {
      ...options,
      batchId: derivedBatchId,
    });
  }
}
