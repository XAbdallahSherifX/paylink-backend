import { BadRequestException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RECONCILIATION_EVENTS,
  type ReconciliationDiscrepancyDetectedEvent,
  type ReconciliationPaymentConfirmedEvent,
  type ReconciliationPaymentMissingEvent,
} from '../../../common/constants/events.js';
import { Role } from '../../../common/enums/role.enum.js';
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';
import type {
  Biller,
  NewReconciliationItem,
  NewSettlementFile,
  Payment,
  ReconciliationItem,
  SettlementFile,
} from '../../../database/schema/index.js';
import type { AuditService } from '../../audit/audit.service.js';
import type { BillerRepository } from '../../biller-catalog/repositories/biller.repository.js';
import type { PaymentRepository } from '../../payment-processing/repositories/payment.repository.js';
import type {
  ISettlementFileProvider,
  SettlementFilePayload,
} from '../interfaces/settlement-file-provider.interface.js';
import { NightlyReconciliationJob } from '../jobs/nightly-reconciliation.job.js';
import { SettlementFileParser } from '../parsers/settlement-file.parser.js';
import type { ReconciliationItemRepository } from '../repositories/reconciliation-item.repository.js';
import type { SettlementFileRepository } from '../repositories/settlement-file.repository.js';
import { ReconciliationService } from '../services/reconciliation.service.js';

const SETTLEMENT_DATE = '2026-11-23';

const ELECTROCO_BILLER_ID = '00000000-0000-4000-8000-000000001101';
const AQUACO_BILLER_ID = '00000000-0000-4000-8000-000000001102';
const TOPUPNET_BILLER_ID = '00000000-0000-4000-8000-000000001103';

const ELECTROCO_SERVICE_ID = '00000000-0000-4000-8000-000000002101';
const AQUACO_SERVICE_ID = '00000000-0000-4000-8000-000000002102';
const TOPUPNET_SERVICE_ID = '00000000-0000-4000-8000-000000002103';

const CUSTOMER_ID = '00000000-0000-4000-8000-000000003101';
const SUPPORT_USER: AuthenticatedUser = {
  userId: '00000000-0000-4000-8000-000000003501',
  role: Role.Support,
};

const BASE_TIME = new Date('2026-11-23T12:00:00.000Z');

const BILLERS: readonly Biller[] = [
  {
    billerId: ELECTROCO_BILLER_ID,
    name: 'ElectroCo',
    category: 'Electricity',
    isActive: true,
    createdAt: BASE_TIME,
  },
  {
    billerId: AQUACO_BILLER_ID,
    name: 'AquaCo',
    category: 'Water',
    isActive: true,
    createdAt: BASE_TIME,
  },
  {
    billerId: TOPUPNET_BILLER_ID,
    name: 'TopUpNet',
    category: 'Mobile',
    isActive: true,
    createdAt: BASE_TIME,
  },
];

const SERVICE_TO_BILLER = new Map<string, string>([
  [ELECTROCO_SERVICE_ID, ELECTROCO_BILLER_ID],
  [AQUACO_SERVICE_ID, AQUACO_BILLER_ID],
  [TOPUPNET_SERVICE_ID, TOPUPNET_BILLER_ID],
]);

function createPayment(overrides: Partial<Payment> = {}): Payment {
  return {
    paymentId: randomUUID(),
    idempotencyKey: `idem-${randomUUID()}`,
    paymentReference: `PAY-20261123-${Math.floor(1000 + Math.random() * 9000)}`,
    customerId: CUSTOMER_ID,
    agentId: null,
    serviceId: ELECTROCO_SERVICE_ID,
    customerIdentifier: 'MTR-1001',
    billAmount: '350.00',
    serviceFee: '2.50',
    totalAmount: '352.50',
    agentCommission: '0.00',
    status: 'Completed',
    failureReason: null,
    retryCount: 0,
    nextRetryAt: null,
    version: 1,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    ...overrides,
  };
}

function buildCsvSettlementFile(
  rows: ReadonlyArray<{
    readonly paymentReference: string;
    readonly billerReference: string;
    readonly billAmount: string;
    readonly settlementDate?: string;
    readonly billerStatus?: string;
  }>,
): string {
  const header =
    'payment_reference,biller_reference,bill_amount,settlement_date,biller_status';
  const lines = rows.map(
    (r) =>
      `${r.paymentReference},${r.billerReference},${r.billAmount},${r.settlementDate ?? SETTLEMENT_DATE},${r.billerStatus ?? 'SETTLED'}`,
  );
  return [header, ...lines].join('\n');
}

interface ReconUnitHarness {
  readonly service: ReconciliationService;
  readonly cronJob: NightlyReconciliationJob;
  readonly eventEmitter: EventEmitter2;
  readonly paymentsByBiller: Map<string, Payment[]>;
  readonly filesStore: Map<string, SettlementFile>;
  readonly itemsStore: Map<string, ReconciliationItem[]>;
  readonly providerFiles: Map<string, SettlementFilePayload | null>;
  readonly confirmedEvents: ReconciliationPaymentConfirmedEvent[];
  readonly missingEvents: ReconciliationPaymentMissingEvent[];
  readonly discrepancyEvents: ReconciliationDiscrepancyDetectedEvent[];
  readonly settlementFileRepo: {
    findByBillerAndDate: ReturnType<typeof vi.fn>;
    findById: ReturnType<typeof vi.fn>;
    findByDate: ReturnType<typeof vi.fn>;
    save: ReturnType<typeof vi.fn>;
  };
  readonly reconciliationItemRepo: {
    saveMany: ReturnType<typeof vi.fn>;
    findByFileId: ReturnType<typeof vi.fn>;
  };
  readonly paymentRepo: {
    findByBillerAndCairoDate: ReturnType<typeof vi.fn>;
    findByReference: ReturnType<typeof vi.fn>;
    findById: ReturnType<typeof vi.fn>;
  };
  readonly auditService: {
    logAction: ReturnType<typeof vi.fn>;
  };
}

function createReconUnitHarness(): ReconUnitHarness {
  const paymentsByBiller = new Map<string, Payment[]>([
    [ELECTROCO_BILLER_ID, []],
    [AQUACO_BILLER_ID, []],
    [TOPUPNET_BILLER_ID, []],
  ]);
  const filesStore = new Map<string, SettlementFile>();
  const itemsStore = new Map<string, ReconciliationItem[]>();
  const providerFiles = new Map<string, SettlementFilePayload | null>();

  const confirmedEvents: ReconciliationPaymentConfirmedEvent[] = [];
  const missingEvents: ReconciliationPaymentMissingEvent[] = [];
  const discrepancyEvents: ReconciliationDiscrepancyDetectedEvent[] = [];

  const eventEmitter = new EventEmitter2();
  eventEmitter.on(
    RECONCILIATION_EVENTS.PAYMENT_CONFIRMED,
    (payload: ReconciliationPaymentConfirmedEvent) => {
      confirmedEvents.push(payload);
    },
  );
  eventEmitter.on(
    RECONCILIATION_EVENTS.PAYMENT_MISSING,
    (payload: ReconciliationPaymentMissingEvent) => {
      missingEvents.push(payload);
    },
  );
  eventEmitter.on(
    RECONCILIATION_EVENTS.DISCREPANCY_DETECTED,
    (payload: ReconciliationDiscrepancyDetectedEvent) => {
      discrepancyEvents.push(payload);
    },
  );

  const settlementFileRepo = {
    findByBillerAndDate: vi.fn(
      async (billerId: string, settlementDate: string | Date) => {
        const dateStr =
          settlementDate instanceof Date
            ? settlementDate.toISOString().slice(0, 10)
            : settlementDate;
        for (const file of filesStore.values()) {
          if (file.billerId === billerId && file.settlementDate === dateStr) {
            return { ...file };
          }
        }
        return null;
      },
    ),
    findById: vi.fn(async (fileId: string) => {
      const found = filesStore.get(fileId);
      return found ? { ...found } : null;
    }),
    findByDate: vi.fn(async (settlementDate: string) => {
      return [...filesStore.values()]
        .filter((f) => f.settlementDate === settlementDate)
        .map((f) => ({ ...f }));
    }),
    save: vi.fn(async (file: NewSettlementFile) => {
      const fileId = file.fileId ?? randomUUID();
      const saved: SettlementFile = {
        fileId,
        billerId: file.billerId,
        settlementDate: file.settlementDate,
        fileName: file.fileName,
        status: file.status ?? 'Uploaded',
        errorMessage: file.errorMessage ?? null,
        processedAt: file.processedAt ?? null,
      };
      filesStore.set(fileId, saved);
      return { ...saved };
    }),
  };

  const reconciliationItemRepo = {
    saveMany: vi.fn(async (items: NewReconciliationItem[]) => {
      if (items.length === 0) {
        return [];
      }
      const saved: ReconciliationItem[] = items.map((item) => ({
        reconItemId: item.reconItemId ?? randomUUID(),
        fileId: item.fileId,
        paymentId: item.paymentId ?? null,
        paymentReference: item.paymentReference ?? null,
        billerReference: item.billerReference,
        billerAmount: item.billerAmount ?? null,
        paylinkAmount: item.paylinkAmount ?? null,
        paylinkStatus: item.paylinkStatus ?? null,
        billerStatus: item.billerStatus ?? null,
        discrepancyType: item.discrepancyType,
        category: item.category ?? null,
        description: item.description ?? null,
        isResolved: item.isResolved ?? false,
      }));
      const fileId = saved[0].fileId;
      const existing = itemsStore.get(fileId) ?? [];
      itemsStore.set(fileId, [...existing, ...saved]);
      return saved.map((s) => ({ ...s }));
    }),
    findByFileId: vi.fn(async (fileId: string) => {
      return (itemsStore.get(fileId) ?? []).map((item) => ({ ...item }));
    }),
  };

  const getAllPayments = (): Payment[] => [
    ...(paymentsByBiller.get(ELECTROCO_BILLER_ID) ?? []),
    ...(paymentsByBiller.get(AQUACO_BILLER_ID) ?? []),
    ...(paymentsByBiller.get(TOPUPNET_BILLER_ID) ?? []),
  ];

  const paymentRepo = {
    findByBillerAndCairoDate: vi.fn(
      async (billerId: string, _cairoDate: string) => {
        return (paymentsByBiller.get(billerId) ?? []).map((p) => ({ ...p }));
      },
    ),
    findByReference: vi.fn(async (paymentReference: string) => {
      const normalized = paymentReference.trim().toLowerCase();
      const found = getAllPayments().find(
        (p) => p.paymentReference.trim().toLowerCase() === normalized,
      );
      return found ? { ...found } : null;
    }),
    findById: vi.fn(async (paymentId: string) => {
      const found = getAllPayments().find((p) => p.paymentId === paymentId);
      return found ? { ...found } : null;
    }),
  };

  const billerRepo = {
    findById: vi.fn(async (billerId: string) => {
      return BILLERS.find((b) => b.billerId === billerId) ?? null;
    }),
    findActiveWithServices: vi.fn(async () =>
      BILLERS.map((b) => ({
        ...b,
        services: [
          {
            serviceId: [...SERVICE_TO_BILLER.entries()].find(
              ([, bId]) => bId === b.billerId,
            )![0],
            billerId: b.billerId,
            serviceName: `${b.name} Service`,
            requiredFieldsSchema: {},
            isActive: true,
          },
        ],
      })),
    ),
  };

  const auditService = {
    logAction: vi.fn(async () => ({})),
  };

  const settlementFileProvider: ISettlementFileProvider = {
    getSettlementFile: vi.fn(async (billerId: string, date: string) => {
      return providerFiles.get(`${billerId}:${date}`) ?? null;
    }),
  };

  const parser = new SettlementFileParser();

  const service = new ReconciliationService(
    settlementFileRepo as unknown as SettlementFileRepository,
    reconciliationItemRepo as unknown as ReconciliationItemRepository,
    paymentRepo as unknown as PaymentRepository,
    billerRepo as unknown as BillerRepository,
    parser,
    auditService as unknown as AuditService,
    eventEmitter,
    settlementFileProvider,
  );

  const cronJob = new NightlyReconciliationJob(service);

  return {
    service,
    cronJob,
    eventEmitter,
    paymentsByBiller,
    filesStore,
    itemsStore,
    providerFiles,
    confirmedEvents,
    missingEvents,
    discrepancyEvents,
    settlementFileRepo,
    reconciliationItemRepo,
    paymentRepo,
    auditService,
  };
}

describe('ReconciliationService & NightlyReconciliationJob (Unit Tests — FR-26)', () => {
  let harness: ReconUnitHarness;

  beforeEach(() => {
    harness = createReconUnitHarness();
  });

  describe('Scenario 1: Clean match', () => {
    it('matches 3 Completed ElectroCo payments totaling 550.00 EGP with 0 discrepancies and 0 domain events', async () => {
      const p1 = createPayment({
        paymentReference: 'PAY-20261123-0001',
        billAmount: '350.00',
        serviceFee: '2.50',
        totalAmount: '352.50',
        status: 'Completed',
      });
      const p2 = createPayment({
        paymentReference: 'PAY-20261123-0002',
        billAmount: '120.00',
        serviceFee: '2.50',
        totalAmount: '122.50',
        status: 'Completed',
      });
      const p3 = createPayment({
        paymentReference: 'PAY-20261123-0003',
        billAmount: '80.00',
        serviceFee: '2.50',
        totalAmount: '82.50',
        status: 'Completed',
      });
      harness.paymentsByBiller.set(ELECTROCO_BILLER_ID, [p1, p2, p3]);

      const content = buildCsvSettlementFile([
        {
          paymentReference: 'PAY-20261123-0001',
          billerReference: 'ELC-101',
          billAmount: '350.00',
        },
        {
          paymentReference: 'PAY-20261123-0002',
          billerReference: 'ELC-102',
          billAmount: '120.00',
        },
        {
          paymentReference: 'PAY-20261123-0003',
          billerReference: 'ELC-103',
          billAmount: '80.00',
        },
      ]);

      const report = await harness.service.processSettlementFile({
        billerId: ELECTROCO_BILLER_ID,
        settlementDate: SETTLEMENT_DATE,
        fileName: 'electroco-2026-11-23.csv',
        content,
      });

      expect(report.status).toBe('Reconciled');
      expect(report.summary.matchedCount).toBe(3);
      expect(report.summary.matchedTotalAmount).toBe('550.00');
      expect(report.summary.discrepancyCount).toBe(0);
      expect(report.summary.resolvedConfirmedCount).toBe(0);
      expect(report.summary.resolvedNotReceivedCount).toBe(0);
      expect(report.discrepancies).toHaveLength(0);
      expect(report.matchedItems).toHaveLength(3);
      expect(harness.confirmedEvents).toHaveLength(0);
      expect(harness.missingEvents).toHaveLength(0);
      expect(harness.discrepancyEvents).toHaveLength(0);
    });
  });

  describe('Scenario 2: Hard Case 7 (SettledButFailedInPayLink)', () => {
    it.each(['Failed', 'Refunded'] as const)(
      'flags a %s payment present in AquaCo settlement as StatusMismatch / SettledButFailedInPayLink without mutating state',
      async (paylinkStatus) => {
        const payment = createPayment({
          serviceId: AQUACO_SERVICE_ID,
          paymentReference: 'PAY-20261123-0002',
          billAmount: '200.00',
          serviceFee: '2.50',
          totalAmount: '202.50',
          status: paylinkStatus,
        });
        harness.paymentsByBiller.set(AQUACO_BILLER_ID, [payment]);

        const content = buildCsvSettlementFile([
          {
            paymentReference: 'PAY-20261123-0002',
            billerReference: 'AQUA-SET-2002',
            billAmount: '200.00',
            billerStatus: 'SETTLED',
          },
        ]);

        const report = await harness.service.processSettlementFile({
          billerId: AQUACO_BILLER_ID,
          settlementDate: SETTLEMENT_DATE,
          fileName: 'aquaco-2026-11-23.csv',
          content,
        });

        expect(report.summary.matchedCount).toBe(0);
        expect(report.summary.discrepancyCount).toBe(1);
        expect(report.discrepancies).toHaveLength(1);
        expect(report.discrepancies[0]).toMatchObject({
          paymentId: payment.paymentId,
          paymentReference: 'PAY-20261123-0002',
          billerReference: 'AQUA-SET-2002',
          billerId: AQUACO_BILLER_ID,
          billerName: 'AquaCo',
          billerAmount: '200.00',
          paylinkAmount: '200.00',
          paylinkStatus,
          billerStatus: 'SETTLED',
          discrepancyType: 'StatusMismatch',
          category: 'SettledButFailedInPayLink',
          isResolved: false,
        });

        // Must emit DISCREPANCY_DETECTED only — never auto-confirm or auto-refund
        expect(harness.confirmedEvents).toHaveLength(0);
        expect(harness.missingEvents).toHaveLength(0);
        expect(harness.discrepancyEvents).toHaveLength(1);
        expect(harness.discrepancyEvents[0]).toMatchObject({
          fileId: report.fileId,
          paymentId: payment.paymentId,
          billerReference: 'AQUA-SET-2002',
          discrepancyType: 'StatusMismatch',
        });
      },
    );
  });

  describe('Scenario 3: Unknown payment confirmed by settlement file', () => {
    it('emits RECONCILIATION_EVENTS.PAYMENT_CONFIRMED and reports resolved: confirmed when Unknown payment matches settlement amount', async () => {
      const unknownPayment = createPayment({
        paymentReference: 'PAY-20261123-0003',
        billAmount: '350.00',
        serviceFee: '2.50',
        totalAmount: '352.50',
        status: 'Unknown',
        retryCount: 3,
      });
      harness.paymentsByBiller.set(ELECTROCO_BILLER_ID, [unknownPayment]);

      const content = buildCsvSettlementFile([
        {
          paymentReference: 'PAY-20261123-0003',
          billerReference: 'ELC-CONF-3003',
          billAmount: '350.00',
        },
      ]);

      const report = await harness.service.processSettlementFile({
        billerId: ELECTROCO_BILLER_ID,
        settlementDate: SETTLEMENT_DATE,
        fileName: 'electroco-2026-11-23.csv',
        content,
      });

      expect(report.summary.resolvedConfirmedCount).toBe(1);
      expect(report.summary.matchedCount).toBe(1);
      expect(report.summary.matchedTotalAmount).toBe('350.00');
      expect(report.summary.discrepancyCount).toBe(0);
      expect(report.resolvedUnknowns).toHaveLength(1);
      expect(report.resolvedUnknowns[0]).toMatchObject({
        paymentId: unknownPayment.paymentId,
        paymentReference: 'PAY-20261123-0003',
        billerReference: 'ELC-CONF-3003',
        category: 'ResolvedConfirmed',
        discrepancyType: 'Matched',
        isResolved: true,
      });
      expect(report.resolvedUnknowns[0].description.toLowerCase()).toContain(
        'resolved: confirmed',
      );

      expect(harness.confirmedEvents).toHaveLength(1);
      expect(harness.confirmedEvents[0]).toEqual({
        fileId: report.fileId,
        paymentId: unknownPayment.paymentId,
        paymentReference: 'PAY-20261123-0003',
        billerReference: 'ELC-CONF-3003',
        billerAmount: '350.00',
      });
      expect(harness.missingEvents).toHaveLength(0);
      expect(harness.discrepancyEvents).toHaveLength(0);
    });
  });

  describe('Scenario 4: Unknown payment missing in complete settlement file', () => {
    it('emits RECONCILIATION_EVENTS.PAYMENT_MISSING and reports resolved: not received by biller', async () => {
      const matchedPayment = createPayment({
        serviceId: AQUACO_SERVICE_ID,
        paymentReference: 'PAY-20261123-0010',
        billAmount: '100.00',
        serviceFee: '2.50',
        totalAmount: '102.50',
        status: 'Completed',
      });
      const unknownPayment = createPayment({
        serviceId: AQUACO_SERVICE_ID,
        paymentReference: 'PAY-20261123-0004',
        billAmount: '200.00',
        serviceFee: '2.50',
        totalAmount: '202.50',
        status: 'Unknown',
        retryCount: 3,
      });
      harness.paymentsByBiller.set(AQUACO_BILLER_ID, [
        matchedPayment,
        unknownPayment,
      ]);

      const content = buildCsvSettlementFile([
        {
          paymentReference: 'PAY-20261123-0010',
          billerReference: 'AQUA-1010',
          billAmount: '100.00',
        },
      ]);

      const report = await harness.service.processSettlementFile({
        billerId: AQUACO_BILLER_ID,
        settlementDate: SETTLEMENT_DATE,
        fileName: 'aquaco-2026-11-23.csv',
        content,
      });

      expect(report.summary.matchedCount).toBe(1);
      expect(report.summary.resolvedNotReceivedCount).toBe(1);
      expect(report.summary.discrepancyCount).toBe(0);
      expect(report.resolvedUnknowns).toHaveLength(1);
      expect(report.resolvedUnknowns[0]).toMatchObject({
        paymentId: unknownPayment.paymentId,
        paymentReference: 'PAY-20261123-0004',
        category: 'ResolvedNotReceived',
        discrepancyType: 'MissingInBiller',
        isResolved: true,
      });
      expect(report.resolvedUnknowns[0].description.toLowerCase()).toContain(
        'resolved: not received by biller',
      );

      expect(harness.missingEvents).toHaveLength(1);
      expect(harness.missingEvents[0]).toEqual({
        fileId: report.fileId,
        paymentId: unknownPayment.paymentId,
        paymentReference: 'PAY-20261123-0004',
      });
      expect(harness.confirmedEvents).toHaveLength(0);
      expect(harness.discrepancyEvents).toHaveLength(0);
    });
  });

  describe('Scenario 5: Completed payment missing from settlement file', () => {
    it('flags MissingInBiller / CompletedMissingInSettlement without emitting PAYMENT_MISSING', async () => {
      const completedMissing = createPayment({
        paymentReference: 'PAY-20261123-0005',
        billAmount: '150.00',
        serviceFee: '2.50',
        totalAmount: '152.50',
        status: 'Completed',
      });
      const completedMatched = createPayment({
        paymentReference: 'PAY-20261123-0011',
        billAmount: '90.00',
        serviceFee: '2.50',
        totalAmount: '92.50',
        status: 'Completed',
      });
      harness.paymentsByBiller.set(ELECTROCO_BILLER_ID, [
        completedMissing,
        completedMatched,
      ]);

      const content = buildCsvSettlementFile([
        {
          paymentReference: 'PAY-20261123-0011',
          billerReference: 'ELC-1011',
          billAmount: '90.00',
        },
      ]);

      const report = await harness.service.processSettlementFile({
        billerId: ELECTROCO_BILLER_ID,
        settlementDate: SETTLEMENT_DATE,
        fileName: 'electroco-2026-11-23.csv',
        content,
      });

      expect(report.summary.matchedCount).toBe(1);
      expect(report.summary.discrepancyCount).toBe(1);
      expect(report.discrepancies[0]).toMatchObject({
        paymentId: completedMissing.paymentId,
        paymentReference: 'PAY-20261123-0005',
        paylinkAmount: '150.00',
        billerAmount: null,
        discrepancyType: 'MissingInBiller',
        category: 'CompletedMissingInSettlement',
        isResolved: false,
      });

      expect(harness.missingEvents).toHaveLength(0);
      expect(harness.confirmedEvents).toHaveLength(0);
      expect(harness.discrepancyEvents).toHaveLength(1);
      expect(harness.discrepancyEvents[0]).toMatchObject({
        paymentId: completedMissing.paymentId,
        discrepancyType: 'MissingInBiller',
      });
    });
  });

  describe('Scenario 6: Settlement lists a payment PayLink does not have (unknown reference)', () => {
    it('flags MissingInPayLink / UnknownToPayLink with paymentId null and emits DISCREPANCY_DETECTED', async () => {
      harness.paymentsByBiller.set(ELECTROCO_BILLER_ID, []);

      const content = buildCsvSettlementFile([
        {
          paymentReference: 'PAY-20261123-9999',
          billerReference: 'ELC-GHOST-9999',
          billAmount: '175.50',
        },
      ]);

      const report = await harness.service.processSettlementFile({
        billerId: ELECTROCO_BILLER_ID,
        settlementDate: SETTLEMENT_DATE,
        fileName: 'electroco-2026-11-23.csv',
        content,
      });

      expect(report.summary.matchedCount).toBe(0);
      expect(report.summary.discrepancyCount).toBe(1);
      expect(report.discrepancies[0]).toMatchObject({
        paymentId: null,
        paymentReference: 'PAY-20261123-9999',
        billerReference: 'ELC-GHOST-9999',
        paylinkAmount: null,
        billerAmount: '175.50',
        discrepancyType: 'MissingInPayLink',
        category: 'UnknownToPayLink',
        isResolved: false,
      });

      expect(harness.confirmedEvents).toHaveLength(0);
      expect(harness.missingEvents).toHaveLength(0);
      expect(harness.discrepancyEvents).toHaveLength(1);
      expect(harness.discrepancyEvents[0]).toMatchObject({
        paymentId: null,
        billerReference: 'ELC-GHOST-9999',
        discrepancyType: 'MissingInPayLink',
      });
    });
  });

  describe('Scenario 7: Amount variance between PayLink and settlement file', () => {
    it('flags AmountMismatch with exact 45.00 EGP variance for Completed payment without mutating state', async () => {
      const payment = createPayment({
        paymentReference: 'PAY-20261123-0006',
        billAmount: '350.00',
        serviceFee: '2.50',
        totalAmount: '352.50',
        status: 'Completed',
      });
      harness.paymentsByBiller.set(ELECTROCO_BILLER_ID, [payment]);

      const content = buildCsvSettlementFile([
        {
          paymentReference: 'PAY-20261123-0006',
          billerReference: 'ELC-VAR-0006',
          billAmount: '305.00',
        },
      ]);

      const report = await harness.service.processSettlementFile({
        billerId: ELECTROCO_BILLER_ID,
        settlementDate: SETTLEMENT_DATE,
        fileName: 'electroco-2026-11-23.csv',
        content,
      });

      expect(report.summary.matchedCount).toBe(0);
      expect(report.summary.discrepancyCount).toBe(1);
      expect(report.discrepancies[0]).toMatchObject({
        paymentId: payment.paymentId,
        paymentReference: 'PAY-20261123-0006',
        billerReference: 'ELC-VAR-0006',
        paylinkAmount: '350.00',
        billerAmount: '305.00',
        varianceAmount: '45.00',
        discrepancyType: 'AmountMismatch',
        category: 'AmountMismatch',
        isResolved: false,
      });

      expect(harness.confirmedEvents).toHaveLength(0);
      expect(harness.missingEvents).toHaveLength(0);
      expect(harness.discrepancyEvents).toHaveLength(1);
    });

    it('does NOT auto-confirm an Unknown payment when the settlement billAmount differs from PayLink', async () => {
      const unknownPayment = createPayment({
        paymentReference: 'PAY-20261123-0066',
        billAmount: '350.00',
        serviceFee: '2.50',
        totalAmount: '352.50',
        status: 'Unknown',
      });
      harness.paymentsByBiller.set(ELECTROCO_BILLER_ID, [unknownPayment]);

      const content = buildCsvSettlementFile([
        {
          paymentReference: 'PAY-20261123-0066',
          billerReference: 'ELC-VAR-0066',
          billAmount: '349.99',
        },
      ]);

      const report = await harness.service.processSettlementFile({
        billerId: ELECTROCO_BILLER_ID,
        settlementDate: SETTLEMENT_DATE,
        fileName: 'electroco-2026-11-23.csv',
        content,
      });

      expect(report.summary.resolvedConfirmedCount).toBe(0);
      expect(report.summary.discrepancyCount).toBe(1);
      expect(report.discrepancies[0]).toMatchObject({
        paymentId: unknownPayment.paymentId,
        paylinkAmount: '350.00',
        billerAmount: '349.99',
        varianceAmount: '0.01',
        discrepancyType: 'AmountMismatch',
      });
      expect(harness.confirmedEvents).toHaveLength(0);
      expect(harness.missingEvents).toHaveLength(0);
      expect(harness.discrepancyEvents).toHaveLength(1);
    });
  });

  describe('Scenario 8: Duplicate lines in settlement file', () => {
    it('flags the duplicate line, counts the payment exactly once in matched totals, and emits zero duplicate confirmations', async () => {
      const payment = createPayment({
        paymentReference: 'PAY-20261123-0001',
        billAmount: '350.00',
        serviceFee: '2.50',
        totalAmount: '352.50',
        status: 'Unknown',
      });
      harness.paymentsByBiller.set(ELECTROCO_BILLER_ID, [payment]);

      const content = buildCsvSettlementFile([
        {
          paymentReference: 'PAY-20261123-0001',
          billerReference: 'ELC-DUP-1',
          billAmount: '350.00',
        },
        {
          paymentReference: 'PAY-20261123-0001',
          billerReference: 'ELC-DUP-2',
          billAmount: '350.00',
        },
      ]);

      const report = await harness.service.processSettlementFile({
        billerId: ELECTROCO_BILLER_ID,
        settlementDate: SETTLEMENT_DATE,
        fileName: 'electroco-2026-11-23.csv',
        content,
      });

      expect(report.summary.matchedCount).toBe(1);
      expect(report.summary.matchedTotalAmount).toBe('350.00');
      expect(report.summary.resolvedConfirmedCount).toBe(1);
      expect(report.summary.discrepancyCount).toBe(1);
      expect(report.discrepancies).toHaveLength(1);
      expect(report.discrepancies[0]).toMatchObject({
        paymentReference: 'PAY-20261123-0001',
        category: 'DuplicateInSettlement',
        isResolved: false,
      });

      // Exactly ONE confirmation event, never two
      expect(harness.confirmedEvents).toHaveLength(1);
      expect(harness.discrepancyEvents).toHaveLength(1);
    });
  });

  describe('Scenario 9: Idempotent re-run of same settlement file', () => {
    it('returns the identical report on second run with zero duplicate events, zero duplicate item writes, and logs repeat run', async () => {
      const unknownPayment = createPayment({
        paymentReference: 'PAY-20261123-0003',
        billAmount: '350.00',
        serviceFee: '2.50',
        totalAmount: '352.50',
        status: 'Unknown',
      });
      harness.paymentsByBiller.set(ELECTROCO_BILLER_ID, [unknownPayment]);

      const dto = {
        billerId: ELECTROCO_BILLER_ID,
        settlementDate: SETTLEMENT_DATE,
        fileName: 'electroco-2026-11-23.csv',
        content: buildCsvSettlementFile([
          {
            paymentReference: 'PAY-20261123-0003',
            billerReference: 'ELC-3003',
            billAmount: '350.00',
          },
        ]),
      };

      const firstReport = await harness.service.processSettlementFile(dto);
      expect(firstReport.idempotentReplay).toBe(false);
      expect(harness.confirmedEvents).toHaveLength(1);
      const saveManyCallsAfterFirst =
        harness.reconciliationItemRepo.saveMany.mock.calls.length;

      // Clear event trackers and re-run identical file
      harness.confirmedEvents.length = 0;
      harness.missingEvents.length = 0;
      harness.discrepancyEvents.length = 0;

      const secondReport = await harness.service.processSettlementFile(dto);

      expect(secondReport.idempotentReplay).toBe(true);
      expect(secondReport.fileId).toBe(firstReport.fileId);
      expect(secondReport.summary).toEqual(firstReport.summary);
      expect(harness.confirmedEvents).toHaveLength(0);
      expect(harness.missingEvents).toHaveLength(0);
      expect(harness.discrepancyEvents).toHaveLength(0);
      expect(harness.reconciliationItemRepo.saveMany).toHaveBeenCalledTimes(
        saveManyCallsAfterFirst,
      );
      expect(harness.auditService.logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: expect.stringMatching(/idempotent|repeat|already reconciled/i),
        }),
      );
    });
  });

  describe('Scenario 10: Settlement file not received for a biller (nightly run)', () => {
    it('reconciles ElectroCo and TopUpNet, flags AquaCo as missing, and leaves AquaCo Unknown payments untouched', async () => {
      const electroPayment = createPayment({
        serviceId: ELECTROCO_SERVICE_ID,
        paymentReference: 'PAY-20261123-E001',
        billAmount: '100.00',
        status: 'Completed',
      });
      const topupPayment = createPayment({
        serviceId: TOPUPNET_SERVICE_ID,
        paymentReference: 'PAY-20261123-T001',
        billAmount: '50.00',
        status: 'Completed',
      });
      const aquaUnknown = createPayment({
        serviceId: AQUACO_SERVICE_ID,
        paymentReference: 'PAY-20261123-A001',
        billAmount: '200.00',
        status: 'Unknown',
      });

      harness.paymentsByBiller.set(ELECTROCO_BILLER_ID, [electroPayment]);
      harness.paymentsByBiller.set(TOPUPNET_BILLER_ID, [topupPayment]);
      harness.paymentsByBiller.set(AQUACO_BILLER_ID, [aquaUnknown]);

      harness.providerFiles.set(`${ELECTROCO_BILLER_ID}:${SETTLEMENT_DATE}`, {
        billerId: ELECTROCO_BILLER_ID,
        settlementDate: SETTLEMENT_DATE,
        fileName: 'electroco-2026-11-23.csv',
        content: buildCsvSettlementFile([
          {
            paymentReference: 'PAY-20261123-E001',
            billerReference: 'ELC-E001',
            billAmount: '100.00',
          },
        ]),
      });
      harness.providerFiles.set(`${TOPUPNET_BILLER_ID}:${SETTLEMENT_DATE}`, {
        billerId: TOPUPNET_BILLER_ID,
        settlementDate: SETTLEMENT_DATE,
        fileName: 'topupnet-2026-11-23.csv',
        content: buildCsvSettlementFile([
          {
            paymentReference: 'PAY-20261123-T001',
            billerReference: 'TOP-T001',
            billAmount: '50.00',
          },
        ]),
      });
      // AquaCo file explicitly missing (null)
      harness.providerFiles.set(`${AQUACO_BILLER_ID}:${SETTLEMENT_DATE}`, null);

      const dailyReport =
        await harness.service.runNightlyReconciliation(SETTLEMENT_DATE);

      expect(dailyReport.settlementDate).toBe(SETTLEMENT_DATE);
      expect(dailyReport.summary.reconciledBillers).toBe(2);
      expect(dailyReport.summary.missingBillers).toBe(1);
      expect(dailyReport.summary.matchedCount).toBe(2);
      expect(dailyReport.summary.matchedTotalAmount).toBe('150.00');

      const aquaReport = dailyReport.billerReports.find(
        (r) => r.billerId === AQUACO_BILLER_ID,
      );
      expect(aquaReport).toBeDefined();
      expect(aquaReport!.status).toBe('Missing');
      expect(aquaReport!.errorMessage?.toLowerCase()).toContain(
        'settlement file not received',
      );

      // Zero AquaCo Unknown payments resolved or refunded
      expect(harness.missingEvents).toHaveLength(0);
      expect(harness.confirmedEvents).toHaveLength(0);
    });
  });

  describe('Scenario 11: Malformed or incomplete settlement file rejection', () => {
    it.each([
      {
        label: 'missing required columns',
        content: 'payment_reference,bill_amount\nPAY-20261123-0001,100.00',
      },
      {
        label: 'invalid decimal amount (non-numeric)',
        content: buildCsvSettlementFile([
          {
            paymentReference: 'PAY-20261123-0001',
            billerReference: 'ELC-1',
            billAmount: 'NOT_A_NUMBER',
          },
        ]),
      },
      {
        label: 'invalid decimal amount (more than 2 decimal places)',
        content: buildCsvSettlementFile([
          {
            paymentReference: 'PAY-20261123-0001',
            billerReference: 'ELC-1',
            billAmount: '100.555',
          },
        ]),
      },
      {
        label: 'negative bill amount',
        content: buildCsvSettlementFile([
          {
            paymentReference: 'PAY-20261123-0001',
            billerReference: 'ELC-1',
            billAmount: '-50.00',
          },
        ]),
      },
      {
        label: 'settlement date mismatching target date',
        content: buildCsvSettlementFile([
          {
            paymentReference: 'PAY-20261123-0001',
            billerReference: 'ELC-1',
            billAmount: '100.00',
            settlementDate: '2026-11-22',
          },
        ]),
      },
      {
        label: 'unparseable JSON syntax',
        content: '{ invalid-json :::',
        format: 'json' as const,
      },
    ])(
      'rejects entire file on $label with clear schema error, zero events, and audit log entry',
      async ({ content, format }) => {
        const unknownPayment = createPayment({
          paymentReference: 'PAY-20261123-0001',
          billAmount: '100.00',
          status: 'Unknown',
        });
        harness.paymentsByBiller.set(ELECTROCO_BILLER_ID, [unknownPayment]);

        await expect(
          harness.service.processSettlementFile({
            billerId: ELECTROCO_BILLER_ID,
            settlementDate: SETTLEMENT_DATE,
            fileName: 'bad-file.csv',
            content,
            format,
          }),
        ).rejects.toThrow(BadRequestException);

        expect(harness.confirmedEvents).toHaveLength(0);
        expect(harness.missingEvents).toHaveLength(0);
        expect(harness.discrepancyEvents).toHaveLength(0);
        expect(harness.reconciliationItemRepo.saveMany).not.toHaveBeenCalled();
        expect(harness.auditService.logAction).toHaveBeenCalled();
      },
    );
  });

  describe('Scenario 12: Support report retrieval & NightlyReconciliationJob', () => {
    it('returns matched totals, resolved Unknowns, and all discrepancies for a date via getReportByDate', async () => {
      const pMatched = createPayment({
        paymentReference: 'PAY-20261123-0001',
        billAmount: '100.00',
        status: 'Completed',
      });
      const pFailed = createPayment({
        paymentReference: 'PAY-20261123-0002',
        billAmount: '200.00',
        status: 'Failed',
      });
      const pUnknown = createPayment({
        paymentReference: 'PAY-20261123-0003',
        billAmount: '350.00',
        status: 'Unknown',
      });
      const pMissing = createPayment({
        paymentReference: 'PAY-20261123-0005',
        billAmount: '75.00',
        status: 'Completed',
      });
      const pAmountVar = createPayment({
        paymentReference: 'PAY-20261123-0006',
        billAmount: '350.00',
        status: 'Completed',
      });
      harness.paymentsByBiller.set(ELECTROCO_BILLER_ID, [
        pMatched,
        pFailed,
        pUnknown,
        pMissing,
        pAmountVar,
      ]);

      const content = buildCsvSettlementFile([
        {
          paymentReference: 'PAY-20261123-0001',
          billerReference: 'ELC-1',
          billAmount: '100.00',
        },
        {
          paymentReference: 'PAY-20261123-0002',
          billerReference: 'ELC-2',
          billAmount: '200.00',
        },
        {
          paymentReference: 'PAY-20261123-0003',
          billerReference: 'ELC-3',
          billAmount: '350.00',
        },
        {
          paymentReference: 'PAY-20261123-0006',
          billerReference: 'ELC-6',
          billAmount: '305.00',
        },
        {
          paymentReference: 'PAY-20261123-9999',
          billerReference: 'ELC-9999',
          billAmount: '99.00',
        },
      ]);

      const fileReport = await harness.service.processSettlementFile(
        {
          billerId: ELECTROCO_BILLER_ID,
          settlementDate: SETTLEMENT_DATE,
          fileName: 'electroco-2026-11-23.csv',
          content,
        },
        SUPPORT_USER,
      );

      const dailyReport = await harness.service.getReportByDate(
        SETTLEMENT_DATE,
        SUPPORT_USER,
      );

      expect(dailyReport.settlementDate).toBe(SETTLEMENT_DATE);
      expect(dailyReport.summary.matchedCount).toBe(2); // pMatched + pUnknown confirmed
      expect(dailyReport.summary.matchedTotalAmount).toBe('450.00');
      expect(dailyReport.summary.resolvedConfirmedCount).toBe(1);
      expect(dailyReport.summary.discrepancyCount).toBe(4); // pFailed, pMissing, pAmountVar, PAY-9999
      expect(dailyReport.discrepancies).toHaveLength(4);

      const discrepancies = await harness.service.getDiscrepancies(
        fileReport.fileId!,
        SUPPORT_USER,
      );
      expect(discrepancies).toHaveLength(4);
    });

    it('NightlyReconciliationJob delegates to ReconciliationService.runNightlyReconciliation', async () => {
      const spy = vi.spyOn(harness.service, 'runNightlyReconciliation');
      await harness.cronJob.handleNightlyReconciliation(SETTLEMENT_DATE);
      expect(spy).toHaveBeenCalledWith(SETTLEMENT_DATE);
    });

    it('wraps Uploaded -> saveMany -> Reconciled -> audit inside db.transaction and emits events strictly post-commit', async () => {
      const timeline: string[] = [];
      const mockTx = { __tx: true };
      const mockDb = {
        transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => {
          timeline.push('tx:begin');
          const out = await cb(mockTx);
          timeline.push('tx:commit');
          return out;
        }),
      };

      const unknownPayment = createPayment({
        paymentReference: 'PAY-20261123-7777',
        billAmount: '150.00',
        status: 'Unknown',
      });
      const filesRepo = {
        findByBillerAndDate: vi.fn().mockResolvedValue(null),
        save: vi.fn(async (file: NewSettlementFile, tx?: unknown) => {
          timeline.push(`file:${file.status}:tx=${tx === mockTx}`);
          return {
            fileId: '00000000-0000-4000-8000-000000009901',
            billerId: file.billerId,
            settlementDate: file.settlementDate,
            fileName: file.fileName,
            status: file.status ?? 'Uploaded',
            errorMessage: file.errorMessage ?? null,
            processedAt: file.processedAt ?? null,
          } satisfies SettlementFile;
        }),
      };
      const itemsRepo = {
        saveMany: vi.fn(async (items: NewReconciliationItem[], tx?: unknown) => {
          timeline.push(`items:${items.length}:tx=${tx === mockTx}`);
          return items.map((item) => ({
            reconItemId: randomUUID(),
            fileId: item.fileId,
            paymentId: item.paymentId ?? null,
            paymentReference: item.paymentReference ?? null,
            billerReference: item.billerReference,
            billerAmount: item.billerAmount ?? null,
            paylinkAmount: item.paylinkAmount ?? null,
            paylinkStatus: item.paylinkStatus ?? null,
            billerStatus: item.billerStatus ?? null,
            discrepancyType: item.discrepancyType,
            category: item.category ?? null,
            description: item.description ?? null,
            isResolved: item.isResolved ?? false,
          }));
        }),
        findByFileId: vi.fn().mockResolvedValue([]),
      };
      const paymentsRepo = {
        findByBillerAndCairoDate: vi.fn().mockResolvedValue([unknownPayment]),
        findByReference: vi.fn().mockResolvedValue(unknownPayment),
      };
      const billerRepo = {
        findById: vi.fn().mockResolvedValue(BILLERS[0]),
      };
      const auditSvc = {
        logAction: vi.fn(async (_input: unknown, tx?: unknown) => {
          timeline.push(`audit:tx=${tx === mockTx}`);
          return {};
        }),
      };
      const emitter = new EventEmitter2();
      emitter.on(RECONCILIATION_EVENTS.PAYMENT_CONFIRMED, () => {
        timeline.push('event:payment_confirmed');
      });

      const txService = new ReconciliationService(
        filesRepo as unknown as SettlementFileRepository,
        itemsRepo as unknown as ReconciliationItemRepository,
        paymentsRepo as unknown as PaymentRepository,
        billerRepo as unknown as BillerRepository,
        new SettlementFileParser(),
        auditSvc as unknown as AuditService,
        emitter,
        undefined,
        mockDb as unknown as import('../../../database/db.types.js').DrizzleDb,
      );

      await txService.processSettlementFile(
        {
          billerId: ELECTROCO_BILLER_ID,
          settlementDate: SETTLEMENT_DATE,
          fileName: 'electroco-tx.csv',
          content: buildCsvSettlementFile([
            {
              paymentReference: 'PAY-20261123-7777',
              billerReference: 'ELC-7777',
              billAmount: '150.00',
            },
          ]),
        },
        SUPPORT_USER,
      );

      expect(timeline).toEqual([
        'tx:begin',
        'file:Uploaded:tx=true',
        'items:1:tx=true',
        'file:Reconciled:tx=true',
        'audit:tx=true',
        'tx:commit',
        'event:payment_confirmed',
      ]);
    });
  });
});
