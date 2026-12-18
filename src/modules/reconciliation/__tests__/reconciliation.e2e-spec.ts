import {
  AUTHENTICATION_MODULE_OPTIONS,
  JwtSigner,
  type AuthenticationModuleOptions,
} from '@nestjs/authentication';
import {
  StandardSchemaValidationPipe,
  type INestApplication,
} from '@nestjs/common';
import { getDrizzleToken } from '@nestjs/drizzle';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { AppModule } from '../../../app.module.js';
import {
  PAYMENT_EVENTS,
  type PaymentCompletedEvent,
  type PaymentFailedEvent,
} from '../../../common/constants/events.js';
import { Role } from '../../../common/enums/role.enum.js';
import { addMoney, subtractMoney } from '../../../common/utils/money.util.js';
import type { DrizzleTx } from '../../../database/db.types.js';
import type {
  AuditLog,
  NewReconciliationItem,
  NewSettlementFile,
  Payment,
  ReconciliationItem,
  SettlementFile,
  User,
  Wallet,
} from '../../../database/schema/index.js';
import { UserRepository } from '../../accounts-wallet/repositories/user.repository.js';
import { WalletRepository } from '../../accounts-wallet/repositories/wallet.repository.js';
import { WalletsService } from '../../accounts-wallet/services/wallets.service.js';
import { AuditLogRepository } from '../../audit/repositories/audit-log.repository.js';
import {
  BillerRepository,
  type BillerWithServices,
} from '../../biller-catalog/repositories/biller.repository.js';
import { PaymentRepository } from '../../payment-processing/repositories/payment.repository.js';
import {
  SETTLEMENT_FILE_PROVIDER,
  type ISettlementFileProvider,
  type SettlementFilePayload,
} from '../interfaces/settlement-file-provider.interface.js';
import { ReconciliationItemRepository } from '../repositories/reconciliation-item.repository.js';
import { SettlementFileRepository } from '../repositories/settlement-file.repository.js';
import { ReconciliationService } from '../services/reconciliation.service.js';

const SETTLEMENT_DATE = '2026-11-23';

const ELECTROCO_BILLER_ID = '00000000-0000-4000-8000-000000001701';
const AQUACO_BILLER_ID = '00000000-0000-4000-8000-000000001702';
const TOPUPNET_BILLER_ID = '00000000-0000-4000-8000-000000001703';

const ELECTROCO_SERVICE_ID = '00000000-0000-4000-8000-000000002701';
const AQUACO_SERVICE_ID = '00000000-0000-4000-8000-000000002702';
const TOPUPNET_SERVICE_ID = '00000000-0000-4000-8000-000000002703';

const CUSTOMER_ID = '00000000-0000-4000-8000-000000003701';
const AGENT_ID = '00000000-0000-4000-8000-000000003702';
const SUPPORT_ID = '00000000-0000-4000-8000-000000003703';
const ADMIN_ID = '00000000-0000-4000-8000-000000003704';

const CUSTOMER_WALLET_ID = '00000000-0000-4000-8000-000000004701';
const BASE_TIME = new Date('2026-11-23T12:00:00.000Z');

const SERVICE_TO_BILLER = new Map<string, string>([
  [ELECTROCO_SERVICE_ID, ELECTROCO_BILLER_ID],
  [AQUACO_SERVICE_ID, AQUACO_BILLER_ID],
  [TOPUPNET_SERVICE_ID, TOPUPNET_BILLER_ID],
]);

function createActiveBillers(): BillerWithServices[] {
  return [
    {
      billerId: ELECTROCO_BILLER_ID,
      name: 'ElectroCo',
      category: 'Electricity',
      isActive: true,
      createdAt: BASE_TIME,
      services: [
        {
          serviceId: ELECTROCO_SERVICE_ID,
          billerId: ELECTROCO_BILLER_ID,
          serviceName: 'Electricity Bills',
          requiredFieldsSchema: { meterNumber: 'string' },
          isActive: true,
        },
      ],
    },
    {
      billerId: AQUACO_BILLER_ID,
      name: 'AquaCo',
      category: 'Water',
      isActive: true,
      createdAt: BASE_TIME,
      services: [
        {
          serviceId: AQUACO_SERVICE_ID,
          billerId: AQUACO_BILLER_ID,
          serviceName: 'Water Bills',
          requiredFieldsSchema: { accountNumber: 'string' },
          isActive: true,
        },
      ],
    },
    {
      billerId: TOPUPNET_BILLER_ID,
      name: 'TopUpNet',
      category: 'Mobile',
      isActive: true,
      createdAt: BASE_TIME,
      services: [
        {
          serviceId: TOPUPNET_SERVICE_ID,
          billerId: TOPUPNET_BILLER_ID,
          serviceName: 'Mobile Top-Up',
          requiredFieldsSchema: { msisdn: 'string' },
          isActive: true,
        },
      ],
    },
  ];
}

function buildCsv(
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

describe('ReconciliationController & Full Pipeline (E2E — FR-26)', () => {
  let app: INestApplication;
  let jwtSigner: JwtSigner;
  let reconciliationService: ReconciliationService;
  let eventEmitter: EventEmitter2;

  let supportToken: string;
  let customerToken: string;
  let agentToken: string;
  let adminToken: string;

  const paymentsStore = new Map<string, Payment>();
  const walletsStore = new Map<string, Wallet>();
  const filesStore = new Map<string, SettlementFile>();
  const itemsStore = new Map<string, ReconciliationItem[]>();
  const auditLogs: AuditLog[] = [];
  const providerFiles = new Map<string, SettlementFilePayload | null>();
  const completedEvents: PaymentCompletedEvent[] = [];
  const failedEvents: PaymentFailedEvent[] = [];
  const testUsers = new Map<string, User>();

  function makeActiveUser(userId: string, role: Role): User {
    return {
      userId,
      fullName: `${role} User`,
      phoneNumber: '+201000000001',
      email: `${role.toLowerCase()}@paylink.eg`,
      passwordHash: 'hashed',
      role,
      verificationLevel: 'Verified',
      isBlocked: false,
      blockedUntil: null,
      createdAt: BASE_TIME,
    };
  }

  function seedPayment(overrides: Partial<Payment>): Payment {
    const payment: Payment = {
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
    paymentsStore.set(payment.paymentId, payment);
    return payment;
  }

  beforeAll(async () => {
    const mockDrizzle = {
      transaction: vi.fn(async <T>(work: (tx: DrizzleTx) => Promise<T>) => {
        const fakeTx = {} as unknown as DrizzleTx;
        return work(fakeTx);
      }),
    };

    const paymentRepoMock = {
      findById: vi.fn(async (paymentId: string) => {
        const found = paymentsStore.get(paymentId);
        return found ? { ...found } : null;
      }),
      findForUpdate: vi.fn(async (paymentId: string) => {
        const found = paymentsStore.get(paymentId);
        return found ? { ...found } : null;
      }),
      findByReference: vi.fn(async (reference: string) => {
        const norm = reference.trim().toLowerCase();
        for (const p of paymentsStore.values()) {
          if (p.paymentReference.trim().toLowerCase() === norm) {
            return { ...p };
          }
        }
        return null;
      }),
      findByBillerAndCairoDate: vi.fn(
        async (billerId: string, _cairoDate: string) => {
          return [...paymentsStore.values()]
            .filter((p) => SERVICE_TO_BILLER.get(p.serviceId) === billerId)
            .map((p) => ({ ...p }));
        },
      ),
      updateWithVersion: vi.fn(
        async (
          paymentId: string,
          expectedVersion: number,
          patch: Partial<Payment>,
        ) => {
          const existing = paymentsStore.get(paymentId);
          if (!existing || existing.version !== expectedVersion) {
            return null;
          }
          const updated: Payment = {
            ...existing,
            ...patch,
            version: expectedVersion + 1,
            updatedAt: new Date(),
          };
          paymentsStore.set(paymentId, updated);
          return { ...updated };
        },
      ),
    };

    const walletRepoMock = {
      findByUserId: vi.fn(async (userId: string) => {
        for (const w of walletsStore.values()) {
          if (w.userId === userId) {
            return { ...w };
          }
        }
        return null;
      }),
    };

    const walletsServiceMock = {
      finalizeCharge: vi.fn(
        async (walletId: string, totalAmount: string) => {
          const w = walletsStore.get(walletId)!;
          walletsStore.set(walletId, {
            ...w,
            heldBalance: subtractMoney(w.heldBalance, totalAmount),
          });
          return {};
        },
      ),
      creditCommission: vi.fn(
        async (walletId: string, commissionAmount: string) => {
          const w = walletsStore.get(walletId)!;
          walletsStore.set(walletId, {
            ...w,
            availableBalance: addMoney(w.availableBalance, commissionAmount),
          });
          return {};
        },
      ),
      releaseHold: vi.fn(async (walletId: string, amount: string) => {
        const w = walletsStore.get(walletId)!;
        walletsStore.set(walletId, {
          ...w,
          heldBalance: subtractMoney(w.heldBalance, amount),
          availableBalance: addMoney(w.availableBalance, amount),
        });
        return {};
      }),
    };

    const settlementFileRepoMock = {
      findByBillerAndDate: vi.fn(
        async (billerId: string, settlementDate: string | Date) => {
          const dateStr =
            settlementDate instanceof Date
              ? settlementDate.toISOString().slice(0, 10)
              : settlementDate;
          for (const f of filesStore.values()) {
            if (f.billerId === billerId && f.settlementDate === dateStr) {
              return { ...f };
            }
          }
          return null;
        },
      ),
      findById: vi.fn(async (fileId: string) => {
        const f = filesStore.get(fileId);
        return f ? { ...f } : null;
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

    const reconciliationItemRepoMock = {
      saveMany: vi.fn(async (items: NewReconciliationItem[]) => {
        if (items.length === 0) return [];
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
        const prev = itemsStore.get(fileId) ?? [];
        itemsStore.set(fileId, [...prev, ...saved]);
        return saved.map((s) => ({ ...s }));
      }),
      findByFileId: vi.fn(async (fileId: string) => {
        return (itemsStore.get(fileId) ?? []).map((i) => ({ ...i }));
      }),
    };

    const activeBillers = createActiveBillers();
    const billerRepoMock = {
      findActiveWithServices: vi.fn(async () => activeBillers),
      findById: vi.fn(
        async (billerId: string) =>
          activeBillers.find((b) => b.billerId === billerId) ?? null,
      ),
    };

    const auditLogRepoMock = {
      append: vi.fn(async (entry: AuditLog) => {
        const saved: AuditLog = {
          ...entry,
          auditId: entry.auditId ?? randomUUID(),
          createdAt: entry.createdAt ?? new Date(),
        };
        auditLogs.push(saved);
        return saved;
      }),
    };

    const settlementFileProviderMock: ISettlementFileProvider = {
      getSettlementFile: vi.fn(async (billerId: string, date: string) => {
        return providerFiles.get(`${billerId}:${date}`) ?? null;
      }),
    };

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(getDrizzleToken())
      .useValue(mockDrizzle)
      .overrideProvider(PaymentRepository)
      .useValue(paymentRepoMock)
      .overrideProvider(WalletRepository)
      .useValue(walletRepoMock)
      .overrideProvider(UserRepository)
      .useValue({
        findById: vi.fn(async (id: string) => testUsers.get(id) ?? null),
      })
      .overrideProvider(WalletsService)
      .useValue(walletsServiceMock)
      .overrideProvider(SettlementFileRepository)
      .useValue(settlementFileRepoMock)
      .overrideProvider(ReconciliationItemRepository)
      .useValue(reconciliationItemRepoMock)
      .overrideProvider(BillerRepository)
      .useValue(billerRepoMock)
      .overrideProvider(AuditLogRepository)
      .useValue(auditLogRepoMock)
      .overrideProvider(SETTLEMENT_FILE_PROVIDER)
      .useValue(settlementFileProviderMock)
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new StandardSchemaValidationPipe());
    await app.init();

    reconciliationService = moduleRef.get(ReconciliationService);
    eventEmitter = moduleRef.get(EventEmitter2);
    eventEmitter.on(PAYMENT_EVENTS.COMPLETED, (e: PaymentCompletedEvent) =>
      completedEvents.push(e),
    );
    eventEmitter.on(PAYMENT_EVENTS.FAILED, (e: PaymentFailedEvent) =>
      failedEvents.push(e),
    );

    const accessToken = moduleRef.get<AuthenticationModuleOptions>(
      AUTHENTICATION_MODULE_OPTIONS,
    ).accessToken!;
    jwtSigner = new JwtSigner({
      key: accessToken.key,
      issuer: accessToken.issuer,
      audience: accessToken.audience,
      ttl: '15m',
    });
    testUsers.set(SUPPORT_ID, makeActiveUser(SUPPORT_ID, Role.Support));
    testUsers.set(CUSTOMER_ID, makeActiveUser(CUSTOMER_ID, Role.Customer));
    testUsers.set(AGENT_ID, makeActiveUser(AGENT_ID, Role.Agent));
    testUsers.set(ADMIN_ID, makeActiveUser(ADMIN_ID, Role.Admin));

    supportToken = jwtSigner.sign({
      sub: SUPPORT_ID,
      role: Role.Support,
    });
    customerToken = jwtSigner.sign({
      sub: CUSTOMER_ID,
      role: Role.Customer,
    });
    agentToken = jwtSigner.sign({
      sub: AGENT_ID,
      role: Role.Agent,
    });
    adminToken = jwtSigner.sign({
      sub: ADMIN_ID,
      role: Role.Admin,
    });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    paymentsStore.clear();
    walletsStore.clear();
    filesStore.clear();
    itemsStore.clear();
    auditLogs.length = 0;
    providerFiles.clear();
    completedEvents.length = 0;
    failedEvents.length = 0;

    walletsStore.set(CUSTOMER_WALLET_ID, {
      walletId: CUSTOMER_WALLET_ID,
      userId: CUSTOMER_ID,
      currency: 'EGP',
      availableBalance: '647.50',
      heldBalance: '352.50',
      updatedAt: BASE_TIME,
    });
  });

  it('Scenario 1 (Clean match): POST /reconciliation/upload matches 3 ElectroCo payments totaling 550.00 EGP with 0 discrepancies', async () => {
    seedPayment({
      paymentReference: 'PAY-20261123-0001',
      billAmount: '350.00',
      totalAmount: '352.50',
      status: 'Completed',
    });
    seedPayment({
      paymentReference: 'PAY-20261123-0002',
      billAmount: '120.00',
      totalAmount: '122.50',
      status: 'Completed',
    });
    seedPayment({
      paymentReference: 'PAY-20261123-0003',
      billAmount: '80.00',
      totalAmount: '82.50',
      status: 'Completed',
    });

    const response = await request(app.getHttpServer())
      .post('/reconciliation/upload')
      .set('Authorization', `Bearer ${supportToken}`)
      .send({
        billerId: ELECTROCO_BILLER_ID,
        settlementDate: SETTLEMENT_DATE,
        fileName: 'electroco-2026-11-23.csv',
        content: buildCsv([
          {
            paymentReference: 'PAY-20261123-0001',
            billerReference: 'ELC-1',
            billAmount: '350.00',
          },
          {
            paymentReference: 'PAY-20261123-0002',
            billerReference: 'ELC-2',
            billAmount: '120.00',
          },
          {
            paymentReference: 'PAY-20261123-0003',
            billerReference: 'ELC-3',
            billAmount: '80.00',
          },
        ]),
      })
      .expect(200);

    expect(response.body.summary).toMatchObject({
      matchedCount: 3,
      matchedTotalAmount: '550.00',
      discrepancyCount: 0,
    });
    expect(completedEvents).toHaveLength(0);
    expect(failedEvents).toHaveLength(0);
  });

  it('Scenario 2 (Hard Case 7): flags Failed/Refunded payment settled by AquaCo without mutating payment or wallet', async () => {
    const failedPayment = seedPayment({
      serviceId: AQUACO_SERVICE_ID,
      paymentReference: 'PAY-20261123-0002',
      billAmount: '200.00',
      totalAmount: '202.50',
      status: 'Failed',
    });

    const response = await request(app.getHttpServer())
      .post('/reconciliation/upload')
      .set('Authorization', `Bearer ${supportToken}`)
      .send({
        billerId: AQUACO_BILLER_ID,
        settlementDate: SETTLEMENT_DATE,
        fileName: 'aquaco-2026-11-23.csv',
        content: buildCsv([
          {
            paymentReference: 'PAY-20261123-0002',
            billerReference: 'AQUA-HC7',
            billAmount: '200.00',
          },
        ]),
      })
      .expect(200);

    expect(response.body.discrepancies).toHaveLength(1);
    expect(response.body.discrepancies[0]).toMatchObject({
      paymentId: failedPayment.paymentId,
      discrepancyType: 'StatusMismatch',
      category: 'SettledButFailedInPayLink',
      paylinkStatus: 'Failed',
      billerStatus: 'SETTLED',
    });
    expect(paymentsStore.get(failedPayment.paymentId)!.status).toBe('Failed');
    expect(walletsStore.get(CUSTOMER_WALLET_ID)!.heldBalance).toBe('352.50');
  });

  it('Scenario 3 (Unknown confirmed): resolves Unknown -> Completed, finalizes 352.50 hold, and emits PAYMENT_EVENTS.COMPLETED', async () => {
    const unknownPayment = seedPayment({
      paymentReference: 'PAY-20261123-0003',
      billAmount: '350.00',
      serviceFee: '2.50',
      totalAmount: '352.50',
      status: 'Unknown',
      retryCount: 3,
    });

    const response = await request(app.getHttpServer())
      .post('/reconciliation/upload')
      .set('Authorization', `Bearer ${supportToken}`)
      .send({
        billerId: ELECTROCO_BILLER_ID,
        settlementDate: SETTLEMENT_DATE,
        fileName: 'electroco-2026-11-23.csv',
        content: buildCsv([
          {
            paymentReference: 'PAY-20261123-0003',
            billerReference: 'ELC-CONF-003',
            billAmount: '350.00',
          },
        ]),
      })
      .expect(200);

    expect(response.body.summary.resolvedConfirmedCount).toBe(1);
    expect(paymentsStore.get(unknownPayment.paymentId)!.status).toBe(
      'Completed',
    );
    expect(walletsStore.get(CUSTOMER_WALLET_ID)!.heldBalance).toBe('0.00');
    expect(walletsStore.get(CUSTOMER_WALLET_ID)!.availableBalance).toBe(
      '647.50',
    );
    expect(completedEvents).toHaveLength(1);
    expect(completedEvents[0].paymentId).toBe(unknownPayment.paymentId);
  });

  it('Scenario 4 (Unknown missing in complete file): resolves Unknown -> Failed -> Refunded, releases 202.50 hold, and emits PAYMENT_EVENTS.FAILED', async () => {
    walletsStore.set(CUSTOMER_WALLET_ID, {
      walletId: CUSTOMER_WALLET_ID,
      userId: CUSTOMER_ID,
      currency: 'EGP',
      availableBalance: '797.50',
      heldBalance: '202.50',
      updatedAt: BASE_TIME,
    });

    const matched = seedPayment({
      serviceId: AQUACO_SERVICE_ID,
      paymentReference: 'PAY-20261123-0099',
      billAmount: '100.00',
      totalAmount: '102.50',
      status: 'Completed',
    });
    const unknownMissing = seedPayment({
      serviceId: AQUACO_SERVICE_ID,
      paymentReference: 'PAY-20261123-0004',
      billAmount: '200.00',
      serviceFee: '2.50',
      totalAmount: '202.50',
      status: 'Unknown',
      retryCount: 3,
    });

    const response = await request(app.getHttpServer())
      .post('/reconciliation/upload')
      .set('Authorization', `Bearer ${supportToken}`)
      .send({
        billerId: AQUACO_BILLER_ID,
        settlementDate: SETTLEMENT_DATE,
        fileName: 'aquaco-2026-11-23.csv',
        content: buildCsv([
          {
            paymentReference: matched.paymentReference,
            billerReference: 'AQUA-99',
            billAmount: '100.00',
          },
        ]),
      })
      .expect(200);

    expect(response.body.summary.resolvedNotReceivedCount).toBe(1);
    expect(paymentsStore.get(unknownMissing.paymentId)!.status).toBe(
      'Refunded',
    );
    expect(walletsStore.get(CUSTOMER_WALLET_ID)!.heldBalance).toBe('0.00');
    expect(walletsStore.get(CUSTOMER_WALLET_ID)!.availableBalance).toBe(
      '1000.00',
    );
    expect(failedEvents).toHaveLength(1);
    expect(failedEvents[0].paymentId).toBe(unknownMissing.paymentId);
  });

  it('Scenarios 5, 6, 7 & 8 (Completed missing, unknown ref, amount variance, duplicate lines): flags all discrepancies accurately', async () => {
    const completedMatched = seedPayment({
      paymentReference: 'PAY-20261123-0001',
      billAmount: '100.00',
      status: 'Completed',
    });
    const completedMissing = seedPayment({
      paymentReference: 'PAY-20261123-0005',
      billAmount: '150.00',
      status: 'Completed',
    });
    const amountVariance = seedPayment({
      paymentReference: 'PAY-20261123-0006',
      billAmount: '350.00',
      status: 'Completed',
    });

    const response = await request(app.getHttpServer())
      .post('/reconciliation/upload')
      .set('Authorization', `Bearer ${supportToken}`)
      .send({
        billerId: ELECTROCO_BILLER_ID,
        settlementDate: SETTLEMENT_DATE,
        fileName: 'electroco-mixed-2026-11-23.csv',
        content: buildCsv([
          // Duplicate lines for PAY-20261123-0001 (Scenario 8)
          {
            paymentReference: completedMatched.paymentReference,
            billerReference: 'ELC-1A',
            billAmount: '100.00',
          },
          {
            paymentReference: completedMatched.paymentReference,
            billerReference: 'ELC-1B',
            billAmount: '100.00',
          },
          // Amount variance: 350.00 vs 305.00 = 45.00 (Scenario 7)
          {
            paymentReference: amountVariance.paymentReference,
            billerReference: 'ELC-6',
            billAmount: '305.00',
          },
          // Unknown reference in file (Scenario 6)
          {
            paymentReference: 'PAY-20261123-9999',
            billerReference: 'ELC-GHOST',
            billAmount: '175.00',
          },
          // PAY-20261123-0005 intentionally omitted (Scenario 5)
        ]),
      })
      .expect(200);

    expect(response.body.summary.matchedCount).toBe(1);
    expect(response.body.summary.matchedTotalAmount).toBe('100.00');
    expect(response.body.summary.discrepancyCount).toBe(4);

    const categories = response.body.discrepancies.map(
      (d: { category: string }) => d.category,
    );
    expect(categories).toEqual(
      expect.arrayContaining([
        'CompletedMissingInSettlement',
        'UnknownToPayLink',
        'AmountMismatch',
        'DuplicateInSettlement',
      ]),
    );

    const varianceItem = response.body.discrepancies.find(
      (d: { category: string }) => d.category === 'AmountMismatch',
    );
    expect(varianceItem.varianceAmount).toBe('45.00');
    expect(paymentsStore.get(completedMissing.paymentId)!.status).toBe(
      'Completed',
    );
    expect(paymentsStore.get(amountVariance.paymentId)!.status).toBe(
      'Completed',
    );
  });

  it('Scenario 9 (Idempotent re-run): reprocessing identical settlement file returns identical report with zero duplicate resolutions', async () => {
    const unknownPayment = seedPayment({
      paymentReference: 'PAY-20261123-0003',
      billAmount: '350.00',
      serviceFee: '2.50',
      totalAmount: '352.50',
      status: 'Unknown',
    });

    const payload = {
      billerId: ELECTROCO_BILLER_ID,
      settlementDate: SETTLEMENT_DATE,
      fileName: 'electroco-2026-11-23.csv',
      content: buildCsv([
        {
          paymentReference: unknownPayment.paymentReference,
          billerReference: 'ELC-IDEM-003',
          billAmount: '350.00',
        },
      ]),
    };

    const first = await request(app.getHttpServer())
      .post('/reconciliation/upload')
      .set('Authorization', `Bearer ${supportToken}`)
      .send(payload)
      .expect(200);

    expect(first.body.idempotentReplay).toBe(false);
    expect(completedEvents).toHaveLength(1);

    const second = await request(app.getHttpServer())
      .post('/reconciliation/upload')
      .set('Authorization', `Bearer ${supportToken}`)
      .send(payload)
      .expect(200);

    expect(second.body.idempotentReplay).toBe(true);
    expect(second.body.fileId).toBe(first.body.fileId);
    expect(second.body.summary).toEqual(first.body.summary);
    // Still only 1 PAYMENT_EVENTS.COMPLETED emitted total
    expect(completedEvents).toHaveLength(1);
  });

  it('Scenario 10 (Missing biller file): nightly run reconciles ElectroCo & TopUpNet, flags AquaCo missing, and preserves AquaCo Unknown', async () => {
    seedPayment({
      serviceId: ELECTROCO_SERVICE_ID,
      paymentReference: 'PAY-20261123-E1',
      billAmount: '100.00',
      status: 'Completed',
    });
    seedPayment({
      serviceId: TOPUPNET_SERVICE_ID,
      paymentReference: 'PAY-20261123-T1',
      billAmount: '50.00',
      status: 'Completed',
    });
    const aquaUnknown = seedPayment({
      serviceId: AQUACO_SERVICE_ID,
      paymentReference: 'PAY-20261123-A1',
      billAmount: '200.00',
      totalAmount: '202.50',
      status: 'Unknown',
    });

    providerFiles.set(`${ELECTROCO_BILLER_ID}:${SETTLEMENT_DATE}`, {
      billerId: ELECTROCO_BILLER_ID,
      settlementDate: SETTLEMENT_DATE,
      fileName: 'electroco-2026-11-23.csv',
      content: buildCsv([
        {
          paymentReference: 'PAY-20261123-E1',
          billerReference: 'ELC-E1',
          billAmount: '100.00',
        },
      ]),
    });
    providerFiles.set(`${TOPUPNET_BILLER_ID}:${SETTLEMENT_DATE}`, {
      billerId: TOPUPNET_BILLER_ID,
      settlementDate: SETTLEMENT_DATE,
      fileName: 'topupnet-2026-11-23.csv',
      content: buildCsv([
        {
          paymentReference: 'PAY-20261123-T1',
          billerReference: 'TOP-T1',
          billAmount: '50.00',
        },
      ]),
    });
    providerFiles.set(`${AQUACO_BILLER_ID}:${SETTLEMENT_DATE}`, null);

    const dailyReport =
      await reconciliationService.runNightlyReconciliation(SETTLEMENT_DATE);

    expect(dailyReport.summary.reconciledBillers).toBe(2);
    expect(dailyReport.summary.missingBillers).toBe(1);
    expect(paymentsStore.get(aquaUnknown.paymentId)!.status).toBe('Unknown');
    expect(failedEvents).toHaveLength(0);
  });

  it('Scenario 11 (Malformed file rejection): returns 400 Bad Request with clear schema error and zero mutations', async () => {
    const unknownPayment = seedPayment({
      paymentReference: 'PAY-20261123-0001',
      billAmount: '100.00',
      status: 'Unknown',
    });

    const response = await request(app.getHttpServer())
      .post('/reconciliation/upload')
      .set('Authorization', `Bearer ${supportToken}`)
      .send({
        billerId: ELECTROCO_BILLER_ID,
        settlementDate: SETTLEMENT_DATE,
        fileName: 'corrupt.csv',
        content: 'payment_reference,bill_amount\nPAY-20261123-0001,INVALID',
      })
      .expect(400);

    expect(response.body.message).toBeDefined();
    expect(paymentsStore.get(unknownPayment.paymentId)!.status).toBe('Unknown');
    expect(completedEvents).toHaveLength(0);
    expect(failedEvents).toHaveLength(0);
  });

  it('Scenario 12 (Support vs unauthorized role access): Support gets 200 OK; Customer & Agent get 403; unauthenticated gets 401', async () => {
    const p1 = seedPayment({
      paymentReference: 'PAY-20261123-0001',
      billAmount: '100.00',
      status: 'Completed',
    });
    const pFailed = seedPayment({
      paymentReference: 'PAY-20261123-0002',
      billAmount: '200.00',
      status: 'Failed',
    });

    const runRes = await request(app.getHttpServer())
      .post('/reconciliation/upload')
      .set('Authorization', `Bearer ${supportToken}`)
      .send({
        billerId: ELECTROCO_BILLER_ID,
        settlementDate: SETTLEMENT_DATE,
        fileName: 'electroco-2026-11-23.csv',
        content: buildCsv([
          {
            paymentReference: p1.paymentReference,
            billerReference: 'ELC-1',
            billAmount: '100.00',
          },
          {
            paymentReference: pFailed.paymentReference,
            billerReference: 'ELC-2',
            billAmount: '200.00',
          },
        ]),
      })
      .expect(200);

    const fileId: string = runRes.body.fileId;

    // Support Employee -> 200 OK on daily report & file discrepancies
    const reportRes = await request(app.getHttpServer())
      .get(`/reconciliation/reports/${SETTLEMENT_DATE}`)
      .set('Authorization', `Bearer ${supportToken}`)
      .expect(200);

    expect(reportRes.body.settlementDate).toBe(SETTLEMENT_DATE);
    expect(reportRes.body.summary.matchedCount).toBe(1);
    expect(reportRes.body.summary.discrepancyCount).toBe(1);
    expect(reportRes.body.discrepancies).toHaveLength(1);

    const discRes = await request(app.getHttpServer())
      .get(`/reconciliation/files/${fileId}/discrepancies`)
      .set('Authorization', `Bearer ${supportToken}`)
      .expect(200);

    expect(discRes.body).toHaveLength(1);

    // Customer -> 403 Forbidden
    await request(app.getHttpServer())
      .get(`/reconciliation/reports/${SETTLEMENT_DATE}`)
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .get(`/reconciliation/files/${fileId}/discrepancies`)
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .post('/reconciliation/upload')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        billerId: ELECTROCO_BILLER_ID,
        settlementDate: SETTLEMENT_DATE,
        fileName: 'x.csv',
        content: 'a',
      })
      .expect(403);

    // Agent -> 403 Forbidden on reports, discrepancies, and upload
    await request(app.getHttpServer())
      .get(`/reconciliation/reports/${SETTLEMENT_DATE}`)
      .set('Authorization', `Bearer ${agentToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .get(`/reconciliation/files/${fileId}/discrepancies`)
      .set('Authorization', `Bearer ${agentToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .post('/reconciliation/upload')
      .set('Authorization', `Bearer ${agentToken}`)
      .send({
        billerId: ELECTROCO_BILLER_ID,
        settlementDate: SETTLEMENT_DATE,
        fileName: 'x.csv',
        content: 'a',
      })
      .expect(403);

    // Admin -> 403 Forbidden on POST /reconciliation/upload and GET /reconciliation/reports/:date (Support-only, Decision C)
    await request(app.getHttpServer())
      .post('/reconciliation/upload')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        billerId: ELECTROCO_BILLER_ID,
        settlementDate: SETTLEMENT_DATE,
        fileName: 'electroco-2026-11-23.csv',
        content: buildCsv([
          {
            paymentReference: p1.paymentReference,
            billerReference: 'ELC-1',
            billAmount: '100.00',
          },
          {
            paymentReference: pFailed.paymentReference,
            billerReference: 'ELC-2',
            billAmount: '200.00',
          },
        ]),
      })
      .expect(403);

    await request(app.getHttpServer())
      .get(`/reconciliation/reports/${SETTLEMENT_DATE}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(403);

    // Unauthenticated -> 401 Unauthorized
    await request(app.getHttpServer())
      .get(`/reconciliation/reports/${SETTLEMENT_DATE}`)
      .expect(401);
  });

  it('HTTP validation & 404 edge cases: rejects invalid date/UUID params (400) and unknown fileId (404)', async () => {
    // Invalid calendar date on GET /reconciliation/reports/:date -> 400
    await request(app.getHttpServer())
      .get('/reconciliation/reports/2026-02-29')
      .set('Authorization', `Bearer ${supportToken}`)
      .expect(400);

    // Invalid UUID on GET /reconciliation/files/:fileId/discrepancies -> 400
    await request(app.getHttpServer())
      .get('/reconciliation/files/not-a-uuid/discrepancies')
      .set('Authorization', `Bearer ${supportToken}`)
      .expect(400);

    // Non-existent UUID on GET /reconciliation/files/:fileId/discrepancies -> 404
    await request(app.getHttpServer())
      .get(
        '/reconciliation/files/00000000-0000-4000-8000-000000009999/discrepancies',
      )
      .set('Authorization', `Bearer ${supportToken}`)
      .expect(404);

    // Invalid DTO body on POST /reconciliation/upload -> 400
    await request(app.getHttpServer())
      .post('/reconciliation/upload')
      .set('Authorization', `Bearer ${supportToken}`)
      .send({
        billerId: 'not-a-uuid',
        settlementDate: 'bad-date',
        fileName: '',
        content: '',
      })
      .expect(400);
  });
});
