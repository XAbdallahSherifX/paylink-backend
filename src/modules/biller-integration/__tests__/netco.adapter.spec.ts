import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test } from '@nestjs/testing';
import { vi } from 'vitest';
import type { DrizzleDb } from '../../../database/db.types.js';
import type { BillerAdapter } from '../../../database/schema/index.js';
import { NetCoAdapter } from '../adapters/netco/netco.adapter.js';
import {
  NetCoBatchService,
  type INetCoBatchOutcomeHandler,
  type NetCoBatchPaymentOutcome,
} from '../adapters/netco/netco-batch.service.js';
import {
  generateNetCoBatchCsv,
  parseNetCoResultCsv,
} from '../adapters/netco/netco.csv.js';
import { InMemoryNetCoBatchStore } from '../adapters/netco/netco.store.js';
import { BillerIntegrationModule } from '../biller-integration.module.js';
import { BILLER_RESULT_STATUS } from '../dto/biller-result.dto.js';
import { CANONICAL_BILLER_ERROR_CODES } from '../errors/biller-error.types.js';
import {
  BillerResponseParseError,
  LiveInquiryNotSupportedError,
} from '../errors/biller-integration.errors.js';
import { BillerAdapterFactory } from '../factory/biller-adapter.factory.js';
import { BillerHttpClientRegistry } from '../http/biller-http-client.registry.js';
import { BillerAdapterRepository } from '../repositories/biller-adapter.repository.js';

describe('NetCoAdapter (Daily Batch CSV File — Internet Bills)', () => {
  describe('inquire, pay staging, and requery PendingBatch semantics', () => {
    it('immediately rejects live inquiry attempts with LiveInquiryNotSupportedError', async () => {
      const store = new InMemoryNetCoBatchStore();
      const batchService = new NetCoBatchService(store);
      const adapter = new NetCoAdapter({
        billerId: 'biller-netco',
        batchService,
      });

      await expect(
        adapter.inquire({
          billerId: 'biller-netco',
          serviceId: 'svc-internet',
          customerIdentifier: '02-23456789',
        }),
      ).rejects.toThrow(LiveInquiryNotSupportedError);
    });

    it('stages payments idempotently for daily CSV upload and returns Accepted / PendingBatch immediately', async () => {
      const store = new InMemoryNetCoBatchStore();
      const batchService = new NetCoBatchService(store);
      const adapter = new NetCoAdapter({
        billerId: 'biller-netco',
        batchService,
      });

      const first = await adapter.pay({
        paymentReference: 'PAY-NET-001',
        idempotencyKey: 'idem-net-001',
        billerId: 'biller-netco',
        serviceId: 'svc-internet',
        customerIdentifier: '02-23456789',
        amount: '250.50',
        currency: 'EGP',
      });

      expect(first).toMatchObject({
        status: BILLER_RESULT_STATUS.Accepted,
        subStatus: 'PendingBatch',
        paymentReference: 'PAY-NET-001',
        billerTransactionId: null,
        amount: '250.50',
        currency: 'EGP',
      });

      // Re-submitting the same paymentReference is idempotent and does not duplicate staged entries
      const duplicate = await adapter.pay({
        paymentReference: 'PAY-NET-001',
        idempotencyKey: 'idem-net-001',
        billerId: 'biller-netco',
        serviceId: 'svc-internet',
        customerIdentifier: '02-23456789',
        amount: '250.50',
        currency: 'EGP',
      });
      expect(duplicate).toMatchObject({
        status: BILLER_RESULT_STATUS.Accepted,
        subStatus: 'PendingBatch',
        paymentReference: 'PAY-NET-001',
      });

      const exported = await batchService.exportDailyBatch();
      expect(exported.recordCount).toBe(1);

      // Invalid amount ('0.00') is rejected before staging
      await expect(
        adapter.pay({
          paymentReference: 'PAY-NET-ZERO',
          idempotencyKey: 'idem-net-zero',
          billerId: 'biller-netco',
          serviceId: 'svc-internet',
          customerIdentifier: '02-23456789',
          amount: '0.00',
          currency: 'EGP',
        }),
      ).rejects.toThrow();
    });

    it('returns inconclusive Accepted / PendingBatch on requery while awaiting next-morning result CSV, then reflects final outcome after ingestion', async () => {
      const store = new InMemoryNetCoBatchStore();
      const batchService = new NetCoBatchService(store);
      const adapter = new NetCoAdapter({
        billerId: 'biller-netco',
        batchService,
      });

      await adapter.pay({
        paymentReference: 'PAY-NET-STAGED',
        idempotencyKey: 'idem-net-staged',
        billerId: 'biller-netco',
        serviceId: 'svc-internet',
        customerIdentifier: '02-23456789',
        amount: '180.00',
        currency: 'EGP',
      });

      // 1. Requery while staged (before daily CSV upload) -> inconclusive PendingBatch
      const whileStaged = await adapter.requery('PAY-NET-STAGED');
      expect(whileStaged).toMatchObject({
        status: BILLER_RESULT_STATUS.Accepted,
        subStatus: 'PendingBatch',
        paymentReference: 'PAY-NET-STAGED',
        billerTransactionId: null,
        amount: '180.00',
        currency: 'EGP',
      });

      // 2. Export daily CSV batch -> still awaiting next morning's result file -> PendingBatch
      await batchService.exportDailyBatch();
      const afterExport = await adapter.requery('PAY-NET-STAGED');
      expect(afterExport).toMatchObject({
        status: BILLER_RESULT_STATUS.Accepted,
        subStatus: 'PendingBatch',
        paymentReference: 'PAY-NET-STAGED',
        amount: '180.00',
      });

      // 3. Requery for an unknown reference not yet in result file -> still inconclusive PendingBatch (never prematurely fails!)
      const unknownPending = await adapter.requery('PAY-NET-UNKNOWN-YET');
      expect(unknownPending).toMatchObject({
        status: BILLER_RESULT_STATUS.Accepted,
        subStatus: 'PendingBatch',
        paymentReference: 'PAY-NET-UNKNOWN-YET',
        billerTransactionId: null,
        amount: null,
        currency: 'EGP',
      });

      // 4. Next morning result CSV confirms PAY-NET-STAGED -> requery now reflects Confirmed
      await batchService.ingestResultCsv(
        [
          'payment_reference,status,biller_transaction_id,amount_egp,error_code,processed_at,receipt_number',
          'PAY-NET-STAGED,CONFIRMED,NET-TXN-881,180.00,,2026-12-14T07:00:00.000Z,NET-RCP-881',
        ].join('\n'),
      );

      const afterIngestion = await adapter.requery('PAY-NET-STAGED');
      expect(afterIngestion).toEqual({
        status: BILLER_RESULT_STATUS.Confirmed,
        paymentReference: 'PAY-NET-STAGED',
        billerTransactionId: 'NET-TXN-881',
        amount: '180.00',
        currency: 'EGP',
        confirmedAt: new Date('2026-12-14T07:00:00.000Z'),
        receiptNumber: 'NET-RCP-881',
      });
    });
  });

  describe('Daily batch CSV generation & next-morning result CSV ingestion', () => {
    it('exports staged NetCo payments once per day with exact DECIMAL(19, 2) totals and atomic drain', async () => {
      const store = new InMemoryNetCoBatchStore();
      const batchService = new NetCoBatchService(store);
      const adapter = new NetCoAdapter({
        billerId: 'biller-netco',
        batchService,
      });

      // IEEE-754 addition trap: 100.10 + 200.20 = 300.30 (not 300.29999999999995)
      await adapter.pay({
        paymentReference: 'PAY-NET-A',
        idempotencyKey: 'idem-a',
        billerId: 'biller-netco',
        serviceId: 'svc-internet',
        customerIdentifier: '02-11111111',
        amount: '100.10',
        currency: 'EGP',
      });
      await adapter.pay({
        paymentReference: 'PAY-NET-B',
        idempotencyKey: 'idem-b',
        billerId: 'biller-netco',
        serviceId: 'svc-internet',
        customerIdentifier: '02-22222222',
        amount: '200.20',
        currency: 'EGP',
      });

      const batchDate = new Date('2026-12-13T23:00:00.000Z');
      const exportResult = await batchService.exportDailyBatch({ batchDate });

      expect(exportResult.batchId).toBe('NETCO-BATCH-20261213');
      expect(exportResult.recordCount).toBe(2);
      expect(exportResult.totalAmount).toBe('300.30');

      const lines = exportResult.csvContent.trim().split('\n');
      expect(lines).toHaveLength(3);
      expect(lines[0]).toBe(
        'payment_reference,idempotency_key,subscriber_account,amount_egp,currency,staged_at',
      );
      expect(lines[1]).toContain('PAY-NET-A,idem-a,02-11111111,100.10,EGP,');
      expect(lines[2]).toContain('PAY-NET-B,idem-b,02-22222222,200.20,EGP,');

      // Calling exportDailyBatch again does NOT re-export already-drained entries
      const secondExport = await batchService.exportDailyBatch({ batchDate });
      expect(secondExport.recordCount).toBe(0);
      expect(secondExport.totalAmount).toBe('0.00');
    });

    it('escapes RFC-4180 CSV special characters cleanly when generating outbound batch CSV', () => {
      const csv = generateNetCoBatchCsv([
        {
          paymentReference: 'PAY-CSV-1',
          idempotencyKey: 'idem-1',
          billerId: 'biller-netco',
          serviceId: 'svc-internet',
          customerIdentifier: 'ACC,"Cairo,EG"',
          amount: '99.95',
          currency: 'EGP',
          stagedAt: new Date('2026-12-13T20:00:00.000Z'),
          state: 'PendingExport',
        },
      ]);

      expect(csv).toContain('"ACC,""Cairo,EG"""');
    });

    it('ingests next-morning result CSV, maps confirmed vs refused rows, forwards outcomes to PaymentsService handler, and skips duplicate re-ingestion', async () => {
      const store = new InMemoryNetCoBatchStore();
      const forwardedOutcomes: NetCoBatchPaymentOutcome[] = [];
      const handleBatchOutcome = vi.fn(
        async (outcome: NetCoBatchPaymentOutcome) => {
          forwardedOutcomes.push(outcome);
        },
      );
      const outcomeHandler: INetCoBatchOutcomeHandler = { handleBatchOutcome };

      const batchService = new NetCoBatchService(store, undefined, outcomeHandler);
      const adapter = new NetCoAdapter({
        billerId: 'biller-netco',
        batchService,
      });

      await adapter.pay({
        paymentReference: 'PAY-NET-OK',
        idempotencyKey: 'idem-ok',
        billerId: 'biller-netco',
        serviceId: 'svc-internet',
        customerIdentifier: '02-33333333',
        amount: '300.00',
        currency: 'EGP',
      });
      await adapter.pay({
        paymentReference: 'PAY-NET-FAIL',
        idempotencyKey: 'idem-fail',
        billerId: 'biller-netco',
        serviceId: 'svc-internet',
        customerIdentifier: '02-44444444',
        amount: '150.00',
        currency: 'EGP',
      });
      await batchService.exportDailyBatch();

      // Next-morning CSV with UTF-8 BOM, CRLF line endings, quoted message with comma, and 1 malformed row
      const nextMorningCsv = [
        '\uFEFFpayment_reference,status,biller_transaction_id,amount_egp,error_code,error_message,processed_at,receipt_number',
        'PAY-NET-OK,CONFIRMED,NET-TXN-500,300.00,,"Paid, settled",2026-12-14T07:30:00.000Z,NET-RCP-500',
        'PAY-NET-FAIL,REFUSED,,150.00,NET_LINE_TERMINATED,"Line terminated in NetCo core, internal #99",2026-12-14T07:31:00.000Z,',
        'PAY-NET-BROKEN,CONFIRMED,,bad-amount,,,2026-12-14T07:32:00.000Z,',
      ].join('\r\n');

      const summary = await batchService.ingestResultCsv(nextMorningCsv, {
        batchId: 'NETCO-RESULT-20261214',
      });

      expect(summary.batchId).toBe('NETCO-RESULT-20261214');
      expect(summary.totalRows).toBe(3);
      expect(summary.confirmedCount).toBe(1);
      expect(summary.refusedCount).toBe(1);
      expect(summary.duplicateSkippedCount).toBe(0);
      expect(summary.rowErrors).toHaveLength(1);
      expect(summary.rowErrors[0]?.paymentReference).toBe('PAY-NET-BROKEN');

      expect(handleBatchOutcome).toHaveBeenCalledTimes(2);

      // 1. Confirmed row forwarded to finalize Completed
      expect(forwardedOutcomes[0]).toEqual({
        batchId: 'NETCO-RESULT-20261214',
        paymentReference: 'PAY-NET-OK',
        billerId: 'biller-netco',
        targetPaymentOutcome: 'Completed',
        result: {
          status: BILLER_RESULT_STATUS.Confirmed,
          paymentReference: 'PAY-NET-OK',
          billerTransactionId: 'NET-TXN-500',
          amount: '300.00',
          currency: 'EGP',
          confirmedAt: new Date('2026-12-14T07:30:00.000Z'),
          receiptNumber: 'NET-RCP-500',
        },
      });

      // 2. Refused row forwarded to finalize Failed -> Refunded with customer-safe reason and preserved rawBillerErrorCode
      expect(forwardedOutcomes[1]).toMatchObject({
        batchId: 'NETCO-RESULT-20261214',
        paymentReference: 'PAY-NET-FAIL',
        billerId: 'biller-netco',
        targetPaymentOutcome: 'Failed',
        result: {
          status: BILLER_RESULT_STATUS.Refused,
          paymentReference: 'PAY-NET-FAIL',
          billerTransactionId: null,
          canonicalErrorCode:
            CANONICAL_BILLER_ERROR_CODES.ACCOUNT_INACTIVE_OR_SUSPENDED,
          rawBillerErrorCode: 'NET_LINE_TERMINATED',
        },
      });
      if (forwardedOutcomes[1]?.result.status === BILLER_RESULT_STATUS.Refused) {
        expect(
          forwardedOutcomes[1].result.customerSafeReason,
        ).not.toContain('NET_LINE_TERMINATED');
        expect(
          forwardedOutcomes[1].result.customerSafeReason,
        ).not.toContain('internal #99');
      }

      // Re-ingesting the same result file is idempotent and does NOT double-forward to PaymentsService
      const replaySummary = await batchService.ingestResultCsv(nextMorningCsv, {
        batchId: 'NETCO-RESULT-20261214',
      });
      expect(replaySummary.duplicateSkippedCount).toBe(2);
      expect(handleBatchOutcome).toHaveBeenCalledTimes(2);
    });

    it('does not mark a row Finalized if PaymentsService handler throws transiently, allowing safe CSV re-ingestion without double-settling earlier rows', async () => {
      const store = new InMemoryNetCoBatchStore();
      let failOnceOnSecondRow = true;
      const settledRefs: string[] = [];

      const handleBatchOutcome = vi.fn(
        async (outcome: NetCoBatchPaymentOutcome) => {
          if (
            outcome.paymentReference === 'PAY-RETRY-2' &&
            failOnceOnSecondRow
          ) {
            failOnceOnSecondRow = false;
            throw new Error('Transient DB deadlock');
          }
          settledRefs.push(outcome.paymentReference);
        },
      );

      const batchService = new NetCoBatchService(store, undefined, {
        handleBatchOutcome,
      });
      const adapter = new NetCoAdapter({
        billerId: 'biller-netco',
        batchService,
      });

      await adapter.pay({
        paymentReference: 'PAY-RETRY-1',
        idempotencyKey: 'idem-retry-1',
        billerId: 'biller-netco',
        serviceId: 'svc-internet',
        customerIdentifier: '02-66666661',
        amount: '100.00',
        currency: 'EGP',
      });
      await adapter.pay({
        paymentReference: 'PAY-RETRY-2',
        idempotencyKey: 'idem-retry-2',
        billerId: 'biller-netco',
        serviceId: 'svc-internet',
        customerIdentifier: '02-66666662',
        amount: '200.00',
        currency: 'EGP',
      });
      await batchService.exportDailyBatch();

      const csv = [
        'payment_reference,status,biller_transaction_id,amount_egp',
        'PAY-RETRY-1,CONFIRMED,NET-TXN-R1,100.00',
        'PAY-RETRY-2,CONFIRMED,NET-TXN-R2,200.00',
      ].join('\n');

      // First ingestion succeeds on row 1 and throws transiently on row 2
      await expect(
        batchService.ingestResultCsv(csv, { batchId: 'NETCO-RESULT-RETRY' }),
      ).rejects.toThrow('Transient DB deadlock');
      expect(settledRefs).toEqual(['PAY-RETRY-1']);

      // Row 2 is still PendingBatch (not prematurely finalized)
      const row2Status = await adapter.requery('PAY-RETRY-2');
      expect(row2Status).toMatchObject({
        status: BILLER_RESULT_STATUS.Accepted,
        subStatus: 'PendingBatch',
      });

      // Re-ingesting the same CSV skips row 1 and cleanly settles row 2
      const retrySummary = await batchService.ingestResultCsv(csv, {
        batchId: 'NETCO-RESULT-RETRY',
      });
      expect(retrySummary.duplicateSkippedCount).toBe(1);
      expect(retrySummary.confirmedCount).toBe(1);
      expect(settledRefs).toEqual(['PAY-RETRY-1', 'PAY-RETRY-2']);

      const row2Final = await adapter.requery('PAY-RETRY-2');
      expect(row2Final).toMatchObject({
        status: BILLER_RESULT_STATUS.Confirmed,
        paymentReference: 'PAY-RETRY-2',
        billerTransactionId: 'NET-TXN-R2',
      });
    });

    it('writes outbound CSV to disk and ingests result CSV from disk cleanly', async () => {
      const tempDir = await mkdtemp(path.join(os.tmpdir(), 'paylink-netco-'));
      try {
        const store = new InMemoryNetCoBatchStore();
        const batchService = new NetCoBatchService(store, {
          outboundDir: tempDir,
        });
        const adapter = new NetCoAdapter({
          billerId: 'biller-netco',
          batchService,
        });

        await adapter.pay({
          paymentReference: 'PAY-DISK-1',
          idempotencyKey: 'idem-disk-1',
          billerId: 'biller-netco',
          serviceId: 'svc-internet',
          customerIdentifier: '02-55555555',
          amount: '410.00',
          currency: 'EGP',
        });

        const exported = await batchService.exportDailyBatch({
          batchDate: new Date('2026-12-13T23:00:00.000Z'),
          writeToDisk: true,
        });

        expect(exported.filePath).toBeDefined();
        const diskContent = await readFile(exported.filePath!, 'utf8');
        expect(diskContent).toBe(exported.csvContent);

        const resultFilePath = path.join(tempDir, 'netco-result-20261214.csv');
        await writeFile(
          resultFilePath,
          [
            'payment_reference,status,biller_transaction_id,amount_egp',
            'PAY-DISK-1,CONFIRMED,NET-DISK-TXN-1,410.00',
          ].join('\n'),
          'utf8',
        );

        const handleBatchOutcome = vi.fn(async () => {});
        const ingested = await batchService.ingestResultFile(resultFilePath, {
          outcomeHandler: { handleBatchOutcome },
        });
        expect(ingested.confirmedCount).toBe(1);
        expect(handleBatchOutcome).toHaveBeenCalledTimes(1);
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    it('rejects result CSV files missing required header columns', () => {
      expect(() =>
        parseNetCoResultCsv('foo,bar\n1,2'),
      ).toThrow(BillerResponseParseError);
    });
  });

  describe('NestJS DI & BillerAdapterFactory integration', () => {
    it('resolves NetCoAdapter via BillerAdapterFactory inside BillerIntegrationModule without allocating an HTTP client', async () => {
      const mockDb = {} as unknown as DrizzleDb;
      const adapterRow: BillerAdapter = {
        adapterId: 'adapter-netco-1',
        billerId: 'biller-netco-uuid',
        adapterType: 'BATCH_CSV',
        endpointUrl: '/var/paylink/batches/netco',
        isActive: true,
        updatedAt: new Date(),
      };

      const moduleRef = await Test.createTestingModule({
        imports: [BillerIntegrationModule],
      })
        .useMocker((token) => {
          if (token === getDrizzleToken()) {
            return mockDb;
          }
          return undefined;
        })
        .compile();

      const repo = moduleRef.get(BillerAdapterRepository);
      vi.spyOn(repo, 'findByBillerIdWithCode').mockResolvedValueOnce({
        ...adapterRow,
        billerCode: 'NetCo',
        billerName: 'NetCo',
        billerIsActive: true,
      });
      vi.spyOn(repo, 'findByBillerCode').mockResolvedValueOnce({
        ...adapterRow,
        billerCode: 'NetCo',
        billerName: 'NetCo',
        billerIsActive: true,
      });

      const factory = moduleRef.get(BillerAdapterFactory);
      const httpClientRegistry = moduleRef.get(BillerHttpClientRegistry);

      const resolvedById = await factory.resolve('biller-netco-uuid');
      const resolvedByCode = await factory.resolveByBillerCode('NetCo');

      expect(resolvedById).toBeInstanceOf(NetCoAdapter);
      expect(resolvedByCode).toBeInstanceOf(NetCoAdapter);
      expect(resolvedByCode.adapterType).toBe('BATCH_CSV');
      expect(httpClientRegistry.hasClient('biller-netco-uuid')).toBe(false);

      await moduleRef.close();
    });
  });
});
