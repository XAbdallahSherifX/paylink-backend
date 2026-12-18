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
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { createAquaCoMockServer } from '../../mock-billers/aquaco.mock.js';
import { createElectroCoMockServer } from '../../mock-billers/electroco.mock.js';
import { DEFAULT_TOPUPNET_WEBHOOK_SECRET } from '../../mock-billers/fixtures.js';
import type { MockBillerServerHandle } from '../../mock-billers/http-server.util.js';
import { AppModule } from '../../src/app.module.js';
import type {
  PaymentCompletedEvent,
  PaymentFailedEvent,
} from '../../src/common/constants/events.js';
import { Role } from '../../src/common/enums/role.enum.js';
import { setupSwagger } from '../../src/common/swagger/setup-swagger.js';
import {
  addMoney,
  compareMoney,
  subtractMoney,
  toMoney,
} from '../../src/common/utils/money.util.js';
import type { DrizzleTx } from '../../src/database/db.types.js';
import type {
  Biller,
  BillerAdapter,
  BillerFeeRule,
  BillerService,
  NewPayment,
  NewPaymentAttempt,
  NewReconciliationItem,
  NewSettlementFile,
  Payment,
  PaymentAttempt,
  ReconciliationItem,
  SettlementFile,
  User,
  Wallet,
} from '../../src/database/schema/index.js';
import { InsufficientFundsException } from '../../src/modules/accounts-wallet/exceptions/accounts-wallet.exceptions.js';
import { UserRepository } from '../../src/modules/accounts-wallet/repositories/user.repository.js';
import { WalletRepository } from '../../src/modules/accounts-wallet/repositories/wallet.repository.js';
import { WalletsService } from '../../src/modules/accounts-wallet/services/wallets.service.js';
import { AuditService } from '../../src/modules/audit/audit.service.js';
import { BillerServiceRepository } from '../../src/modules/biller-catalog/repositories/biller-service.repository.js';
import { BillerRepository } from '../../src/modules/biller-catalog/repositories/biller.repository.js';
import {
  CatalogMetaRepository,
  type ServiceLimits,
} from '../../src/modules/biller-catalog/repositories/catalog-meta.repository.js';
import { AquaCoAdapter } from '../../src/modules/biller-integration/adapters/aquaco/aquaco.adapter.js';
import { ElectroCoAdapter } from '../../src/modules/biller-integration/adapters/electroco/electroco.adapter.js';
import {
  DEFAULT_DEV_ELECTROCO_V2_SIGNING_SECRET,
  DEFAULT_ELECTROCO_V2_CONFIG,
} from '../../src/modules/biller-integration/adapters/electroco/electroco.config.js';
import { BillerAdapterFactory } from '../../src/modules/biller-integration/factory/biller-adapter.factory.js';
import { BillerAdapterRepository } from '../../src/modules/biller-integration/repositories/biller-adapter.repository.js';
import { FeeRuleRepository } from '../../src/modules/fees-commissions/repositories/fee-rule.repository.js';
import { PromotionRepository } from '../../src/modules/fees-commissions/repositories/promotion.repository.js';
import {
  PAYMENT_EVENT_PUBLISHER,
  type PaymentEventPublisher,
} from '../../src/modules/payment-processing/ports/payment-event-publisher.port.js';
import { PaymentAttemptRepository } from '../../src/modules/payment-processing/repositories/payment-attempt.repository.js';
import { PaymentRepository } from '../../src/modules/payment-processing/repositories/payment.repository.js';
import { ReconciliationItemRepository } from '../../src/modules/reconciliation/repositories/reconciliation-item.repository.js';
import { SettlementFileRepository } from '../../src/modules/reconciliation/repositories/settlement-file.repository.js';

export const HARD_CASE_IDS = {
  electroCoBillerId: '00000000-0000-4000-8000-000000001901',
  electroCoServiceId: '00000000-0000-4000-8000-000000002901',
  aquaCoBillerId: '00000000-0000-4000-8000-000000001902',
  aquaCoServiceId: '00000000-0000-4000-8000-000000002902',
  topUpNetBillerId: '00000000-0000-4000-8000-000000001903',
  topUpNetServiceId: '00000000-0000-4000-8000-000000002903',
  customerId: '00000000-0000-4000-8000-000000003901',
  customerWalletId: '00000000-0000-4000-8000-000000004901',
  agentId: '00000000-0000-4000-8000-000000003902',
  agentWalletId: '00000000-0000-4000-8000-000000004902',
  supportId: '00000000-0000-4000-8000-000000003903',
  adminId: '00000000-0000-4000-8000-000000003904',
} as const;

export interface HardCaseHarness {
  readonly app: INestApplication;
  readonly adapterFactory: BillerAdapterFactory;
  readonly tokens: {
    readonly customer: string;
    readonly agent: string;
    readonly support: string;
    readonly admin: string;
  };
  readonly stores: {
    readonly billers: Map<string, Biller>;
    readonly services: Map<string, BillerService>;
    readonly adapters: Map<string, BillerAdapter>;
    readonly feeRules: Map<string, BillerFeeRule>;
    readonly wallets: Map<string, Wallet>;
    readonly payments: Map<string, Payment>;
    readonly attempts: Map<string, PaymentAttempt[]>;
    readonly settlementFiles: Map<string, SettlementFile>;
    readonly reconItems: Map<string, ReconciliationItem[]>;
  };
  readonly events: {
    readonly completed: PaymentCompletedEvent[];
    readonly failed: PaymentFailedEvent[];
  };
  readonly spies: {
    readonly placeHold: ReturnType<typeof vi.fn>;
    readonly finalizeCharge: ReturnType<typeof vi.fn>;
    readonly releaseHold: ReturnType<typeof vi.fn>;
    readonly creditCommission: ReturnType<typeof vi.fn>;
  };
  readonly mockElectroCo: MockBillerServerHandle;
  readonly mockAquaCo: MockBillerServerHandle;
  readonly webhookSecret: string;
  setWalletBalance(walletId: string, available: string, held?: string): void;
  setHoldDelayMs(ms: number): void;
  reset(): void;
  close(): Promise<void>;
}

export async function createHardCaseHarness(options?: {
  readonly billerTimeoutMs?: number;
  readonly mockTimeoutDelayMs?: number;
}): Promise<HardCaseHarness> {
  process.env.TOPUPNET_WEBHOOK_SECRET = DEFAULT_TOPUPNET_WEBHOOK_SECRET;
  const billerTimeoutMs = options?.billerTimeoutMs ?? 300;
  const mockTimeoutDelayMs = options?.mockTimeoutDelayMs ?? 1_500;

  const mockElectroCo = await createElectroCoMockServer({
    port: 0,
    timeoutDelayMs: mockTimeoutDelayMs,
    signingSecret: DEFAULT_DEV_ELECTROCO_V2_SIGNING_SECRET,
  });
  const mockAquaCo = await createAquaCoMockServer({
    port: 0,
    latencyMs: 10,
    timeoutDelayMs: mockTimeoutDelayMs,
  });

  const billers = new Map<string, Biller>();
  const services = new Map<string, BillerService>();
  const limits = new Map<string, ServiceLimits>();
  const feeRules = new Map<string, BillerFeeRule>();
  const adapters = new Map<string, BillerAdapter>();
  const users = new Map<string, User>();
  const wallets = new Map<string, Wallet>();
  const payments = new Map<string, Payment>();
  const attempts = new Map<string, PaymentAttempt[]>();
  const settlementFiles = new Map<string, SettlementFile>();
  const reconItems = new Map<string, ReconciliationItem[]>();

  const completed: PaymentCompletedEvent[] = [];
  const failed: PaymentFailedEvent[] = [];

  let holdDelayMs = 0;
  let txLockTail: Promise<void> = Promise.resolve();

  const mockDrizzle = {
    execute: vi.fn(async () => ({ rows: [{ '?column?': 1 }] })),
    transaction: vi.fn(async <T>(work: (tx: DrizzleTx) => Promise<T>) => {
      // Serialize transactions in-memory just like Postgres SELECT ... FOR UPDATE row locks
      const previous = txLockTail;
      let releaseLock!: () => void;
      txLockTail = new Promise<void>((res) => {
        releaseLock = res;
      });
      await previous;
      try {
        const fakeTx = {} as unknown as DrizzleTx;
        return await work(fakeTx);
      } finally {
        releaseLock();
      }
    }),
  };

  const placeHold = vi.fn(async (walletId: string, amount: string) => {
    if (holdDelayMs > 0) {
      await new Promise((r) => setTimeout(r, holdDelayMs));
    }
    const wallet = wallets.get(walletId)!;
    if (compareMoney(wallet.availableBalance, amount) < 0) {
      throw new InsufficientFundsException(
        walletId,
        wallet.availableBalance,
        amount,
      );
    }
    wallets.set(walletId, {
      ...wallet,
      availableBalance: subtractMoney(wallet.availableBalance, amount),
      heldBalance: addMoney(wallet.heldBalance, amount),
    });
    return {};
  });

  const finalizeCharge = vi.fn(async (walletId: string, totalAmount: string) => {
    const wallet = wallets.get(walletId)!;
    wallets.set(walletId, {
      ...wallet,
      heldBalance: subtractMoney(wallet.heldBalance, totalAmount),
    });
    return {};
  });

  const releaseHold = vi.fn(async (walletId: string, amount: string) => {
    const wallet = wallets.get(walletId)!;
    wallets.set(walletId, {
      ...wallet,
      heldBalance: subtractMoney(wallet.heldBalance, amount),
      availableBalance: addMoney(wallet.availableBalance, amount),
    });
    return {};
  });

  const creditCommission = vi.fn(
    async (walletId: string, commissionAmount: string) => {
      const wallet = wallets.get(walletId)!;
      wallets.set(walletId, {
        ...wallet,
        availableBalance: addMoney(wallet.availableBalance, commissionAmount),
      });
      return {};
    },
  );

  const paymentEventPublisher: PaymentEventPublisher = {
    publishCompleted: vi.fn((payload: PaymentCompletedEvent) => {
      completed.push(payload);
    }),
    publishFailed: vi.fn((payload: PaymentFailedEvent) => {
      failed.push(payload);
    }),
  };

  const serviceToBiller = (): Map<string, string> =>
    new Map([...services.values()].map((s) => [s.serviceId, s.billerId]));

  const seedStaticCatalog = () => {
    const now = new Date();
    billers.clear();
    services.clear();
    feeRules.clear();
    adapters.clear();
    limits.clear();

    billers.set(HARD_CASE_IDS.electroCoBillerId, {
      billerId: HARD_CASE_IDS.electroCoBillerId,
      name: 'ElectroCo',
      category: 'Electricity',
      isActive: true,
      createdAt: now,
    });
    services.set(HARD_CASE_IDS.electroCoServiceId, {
      serviceId: HARD_CASE_IDS.electroCoServiceId,
      billerId: HARD_CASE_IDS.electroCoBillerId,
      serviceName: 'Electricity Bills',
      requiredFieldsSchema: { meterNumber: 'string' },
      isActive: true,
    });
    feeRules.set(HARD_CASE_IDS.electroCoBillerId, {
      ruleId: randomUUID(),
      billerId: HARD_CASE_IDS.electroCoBillerId,
      strategyType: 'FIXED',
      config: { fee: '2.50' },
      updatedAt: now,
    });
    adapters.set(HARD_CASE_IDS.electroCoBillerId, {
      adapterId: randomUUID(),
      billerId: HARD_CASE_IDS.electroCoBillerId,
      adapterType: 'REST_JSON',
      endpointUrl: mockElectroCo.baseUrl,
      isActive: true,
      updatedAt: now,
    });

    billers.set(HARD_CASE_IDS.aquaCoBillerId, {
      billerId: HARD_CASE_IDS.aquaCoBillerId,
      name: 'AquaCo',
      category: 'Water',
      isActive: true,
      createdAt: now,
    });
    services.set(HARD_CASE_IDS.aquaCoServiceId, {
      serviceId: HARD_CASE_IDS.aquaCoServiceId,
      billerId: HARD_CASE_IDS.aquaCoBillerId,
      serviceName: 'Water Bills',
      requiredFieldsSchema: { accountNumber: 'string' },
      isActive: true,
    });
    feeRules.set(HARD_CASE_IDS.aquaCoBillerId, {
      ruleId: randomUUID(),
      billerId: HARD_CASE_IDS.aquaCoBillerId,
      strategyType: 'FIXED',
      config: { fee: '2.50' },
      updatedAt: now,
    });
    adapters.set(HARD_CASE_IDS.aquaCoBillerId, {
      adapterId: randomUUID(),
      billerId: HARD_CASE_IDS.aquaCoBillerId,
      adapterType: 'SOAP_XML',
      endpointUrl: mockAquaCo.baseUrl,
      isActive: true,
      updatedAt: now,
    });

    billers.set(HARD_CASE_IDS.topUpNetBillerId, {
      billerId: HARD_CASE_IDS.topUpNetBillerId,
      name: 'TopUpNet',
      category: 'Mobile',
      isActive: true,
      createdAt: now,
    });
    services.set(HARD_CASE_IDS.topUpNetServiceId, {
      serviceId: HARD_CASE_IDS.topUpNetServiceId,
      billerId: HARD_CASE_IDS.topUpNetBillerId,
      serviceName: 'Mobile Top-Up',
      requiredFieldsSchema: { msisdn: 'string' },
      isActive: true,
    });
    feeRules.set(HARD_CASE_IDS.topUpNetBillerId, {
      ruleId: randomUUID(),
      billerId: HARD_CASE_IDS.topUpNetBillerId,
      strategyType: 'PERCENTAGE',
      config: { rate: '0.015', minFee: '1.00' },
      updatedAt: now,
    });
    adapters.set(HARD_CASE_IDS.topUpNetBillerId, {
      adapterId: randomUUID(),
      billerId: HARD_CASE_IDS.topUpNetBillerId,
      adapterType: 'ASYNC_REST',
      endpointUrl: 'http://localhost:19999',
      isActive: true,
      updatedAt: now,
    });
  };

  const reset = () => {
    seedStaticCatalog();
    payments.clear();
    attempts.clear();
    settlementFiles.clear();
    reconItems.clear();
    completed.length = 0;
    failed.length = 0;
    holdDelayMs = 0;
    placeHold.mockClear();
    finalizeCharge.mockClear();
    releaseHold.mockClear();
    creditCommission.mockClear();

    const now = new Date();
    users.set(HARD_CASE_IDS.customerId, {
      userId: HARD_CASE_IDS.customerId,
      email: 'customer@paylink.eg',
      passwordHash: 'hashed',
      fullName: 'Hard Case Customer',
      phoneNumber: '+201001112233',
      role: 'Customer',
      verificationLevel: 'Verified',
      isBlocked: false,
      blockedUntil: null,
      createdAt: now,
    });
    users.set(HARD_CASE_IDS.agentId, {
      userId: HARD_CASE_IDS.agentId,
      email: 'agent@paylink.eg',
      passwordHash: 'hashed',
      fullName: 'Hard Case Agent',
      phoneNumber: '+201004445566',
      role: 'Agent',
      verificationLevel: 'Verified',
      isBlocked: false,
      blockedUntil: null,
      createdAt: now,
    });
    users.set(HARD_CASE_IDS.supportId, {
      userId: HARD_CASE_IDS.supportId,
      email: 'support@paylink.eg',
      passwordHash: 'hashed',
      fullName: 'Hard Case Support',
      phoneNumber: '+201007778899',
      role: 'Support',
      verificationLevel: 'Verified',
      isBlocked: false,
      blockedUntil: null,
      createdAt: now,
    });
    users.set(HARD_CASE_IDS.adminId, {
      userId: HARD_CASE_IDS.adminId,
      email: 'admin@paylink.eg',
      passwordHash: 'hashed',
      fullName: 'Hard Case Admin',
      phoneNumber: '+201009990011',
      role: 'Admin',
      verificationLevel: 'Verified',
      isBlocked: false,
      blockedUntil: null,
      createdAt: now,
    });

    wallets.set(HARD_CASE_IDS.customerWalletId, {
      walletId: HARD_CASE_IDS.customerWalletId,
      userId: HARD_CASE_IDS.customerId,
      currency: 'EGP',
      availableBalance: '1000.00',
      heldBalance: '0.00',
      updatedAt: now,
    });
    wallets.set(HARD_CASE_IDS.agentWalletId, {
      walletId: HARD_CASE_IDS.agentWalletId,
      userId: HARD_CASE_IDS.agentId,
      currency: 'EGP',
      availableBalance: '2000.00',
      heldBalance: '0.00',
      updatedAt: now,
    });
  };

  reset();

  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  })
    .overrideProvider(getDrizzleToken())
    .useValue(mockDrizzle)
    .overrideProvider(BillerRepository)
    .useValue({
      findById: async (id: string) => billers.get(id) ?? null,
      findByName: async (name: string) =>
        [...billers.values()].find((b) => b.name === name) ?? null,
      findActiveWithServices: async () =>
        [...billers.values()]
          .filter((b) => b.isActive)
          .map((b) => ({
            ...b,
            services: [...services.values()].filter(
              (s) => s.billerId === b.billerId && s.isActive,
            ),
          })),
    })
    .overrideProvider(BillerServiceRepository)
    .useValue({
      findById: async (id: string) => services.get(id) ?? null,
      findByBillerId: async (billerId: string) =>
        [...services.values()].filter((s) => s.billerId === billerId),
    })
    .overrideProvider(CatalogMetaRepository)
    .useValue({
      findCodes: async () => new Map<string, string>(),
      findBillerIdByCode: async () => null,
      findLimits: async (ids: string[]) =>
        new Map(
          ids.map((id) => [
            id,
            limits.get(id) ?? {
              minAmount: '5.00',
              maxAmount: '10000.00',
              supportsLiveInquiry: true,
            },
          ]),
        ),
    })
    .overrideProvider(FeeRuleRepository)
    .useValue({
      findByBillerId: async (billerId: string) =>
        feeRules.get(billerId) ?? null,
    })
    .overrideProvider(PromotionRepository)
    .useValue({
      findActiveForBiller: async () => null,
    })
    .overrideProvider(BillerAdapterRepository)
    .useValue({
      findByBillerId: async (billerId: string) =>
        adapters.get(billerId) ?? null,
      findByBillerIdOrName: async (billerId: string) =>
        adapters.get(billerId) ?? null,
      findByBillerIdWithCode: async (billerId: string) => {
        const adapter = adapters.get(billerId);
        if (!adapter) return null;
        const biller = billers.get(billerId);
        return {
          ...adapter,
          billerIsActive: biller?.isActive ?? true,
          billerCode: biller?.name.toUpperCase() ?? null,
        };
      },
    })
    .overrideProvider(UserRepository)
    .useValue({
      findById: async (id: string) => users.get(id) ?? null,
      updateBlockStatus: async (
        id: string,
        isBlocked: boolean,
        blockedUntil: Date | null,
      ) => {
        const user = users.get(id);
        if (!user) return null;
        const updated = { ...user, isBlocked, blockedUntil };
        users.set(id, updated);
        return updated;
      },
    })
    .overrideProvider(WalletRepository)
    .useValue({
      findByUserId: async (userId: string) =>
        [...wallets.values()].find((w) => w.userId === userId) ?? null,
    })
    .overrideProvider(WalletsService)
    .useValue({
      placeHold,
      finalizeCharge,
      releaseHold,
      creditCommission,
    })
    .overrideProvider(AuditService)
    .useValue({ logAction: vi.fn(async () => undefined) })
    .overrideProvider(PaymentRepository)
    .useValue({
      findById: async (id: string) => {
        const p = payments.get(id);
        return p ? { ...p } : null;
      },
      findForUpdate: async (id: string) => {
        const p = payments.get(id);
        return p ? { ...p } : null;
      },
      findByIdempotencyKey: async (key: string) => {
        for (const p of payments.values()) {
          if (p.idempotencyKey === key) return { ...p };
        }
        return null;
      },
      findByReference: async (ref: string) => {
        const norm = ref.trim().toLowerCase();
        for (const p of payments.values()) {
          if (p.paymentReference.trim().toLowerCase() === norm) return { ...p };
        }
        return null;
      },
      findByBillerAndCairoDate: async (billerId: string) => {
        const map = serviceToBiller();
        return [...payments.values()]
          .filter((p) => map.get(p.serviceId) === billerId)
          .map((p) => ({ ...p }));
      },
      sumDailyAmount: async (customerId: string) => {
        let sum = '0.00';
        for (const p of payments.values()) {
          if (
            p.customerId === customerId &&
            ['FundsHeld', 'SentToBiller', 'Unknown', 'Completed'].includes(
              p.status,
            )
          ) {
            sum = addMoney(sum, p.billAmount);
          }
        }
        return sum;
      },
      countRecentAttempts: async (customerId: string, since: Date) =>
        [...payments.values()].filter(
          (p) =>
            p.customerId === customerId &&
            p.createdAt.getTime() >= since.getTime(),
        ).length,
      save: async (input: NewPayment): Promise<Payment> => {
        const paymentId = input.paymentId ?? randomUUID();
        const now = new Date();
        const saved: Payment = {
          paymentId,
          idempotencyKey: input.idempotencyKey,
          paymentReference: input.paymentReference,
          customerId: input.customerId,
          agentId: input.agentId ?? null,
          serviceId: input.serviceId,
          customerIdentifier: input.customerIdentifier,
          billAmount: toMoney(input.billAmount),
          serviceFee: toMoney(input.serviceFee ?? '0.00'),
          totalAmount: toMoney(input.totalAmount),
          agentCommission: toMoney(input.agentCommission ?? '0.00'),
          status: input.status ?? 'Initiated',
          failureReason: input.failureReason ?? null,
          retryCount: input.retryCount ?? 0,
          nextRetryAt: input.nextRetryAt ?? null,
          version: input.version ?? 1,
          createdAt: input.createdAt ?? now,
          updatedAt: input.updatedAt ?? now,
        };
        payments.set(paymentId, saved);
        return { ...saved };
      },
      updateWithVersion: async (
        paymentId: string,
        expectedVersion: number,
        patch: Partial<Payment>,
      ): Promise<Payment | null> => {
        const existing = payments.get(paymentId);
        if (!existing || existing.version !== expectedVersion) return null;
        const updated: Payment = {
          ...existing,
          ...patch,
          version: expectedVersion + 1,
          updatedAt: new Date(),
        };
        payments.set(paymentId, updated);
        return { ...updated };
      },
    })
    .overrideProvider(PaymentAttemptRepository)
    .useValue({
      save: async (attempt: NewPaymentAttempt): Promise<PaymentAttempt> => {
        const saved: PaymentAttempt = {
          attemptId: attempt.attemptId ?? randomUUID(),
          paymentId: attempt.paymentId,
          attemptNumber: attempt.attemptNumber,
          requestPayloadHash: attempt.requestPayloadHash,
          billerTransactionId: attempt.billerTransactionId ?? null,
          outcome: attempt.outcome,
          errorCode: attempt.errorCode ?? null,
          attemptedAt: attempt.attemptedAt ?? new Date(),
        };
        const list = attempts.get(attempt.paymentId) ?? [];
        attempts.set(attempt.paymentId, [...list, saved]);
        return { ...saved };
      },
      findByPaymentId: async (paymentId: string) =>
        (attempts.get(paymentId) ?? []).map((a) => ({ ...a })),
    })
    .overrideProvider(SettlementFileRepository)
    .useValue({
      findByBillerAndDate: async (
        billerId: string,
        settlementDate: string | Date,
      ) => {
        const dateStr =
          settlementDate instanceof Date
            ? settlementDate.toISOString().slice(0, 10)
            : settlementDate;
        for (const f of settlementFiles.values()) {
          if (f.billerId === billerId && f.settlementDate === dateStr) {
            return { ...f };
          }
        }
        return null;
      },
      findById: async (fileId: string) => {
        const f = settlementFiles.get(fileId);
        return f ? { ...f } : null;
      },
      findByDate: async (date: string) =>
        [...settlementFiles.values()]
          .filter((f) => f.settlementDate === date)
          .map((f) => ({ ...f })),
      save: async (file: NewSettlementFile): Promise<SettlementFile> => {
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
        settlementFiles.set(fileId, saved);
        return { ...saved };
      },
    })
    .overrideProvider(ReconciliationItemRepository)
    .useValue({
      saveMany: async (items: NewReconciliationItem[]) => {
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
        const prev = reconItems.get(fileId) ?? [];
        reconItems.set(fileId, [...prev, ...saved]);
        return saved.map((s) => ({ ...s }));
      },
      findByFileId: async (fileId: string) =>
        (reconItems.get(fileId) ?? []).map((i) => ({ ...i })),
    })
    .overrideProvider(PAYMENT_EVENT_PUBLISHER)
    .useValue(paymentEventPublisher)
    .compile();

  const adapterFactory = moduleRef.get(BillerAdapterFactory);
  const electroCoCreator = ({ config, getHttpClient }: Parameters<Parameters<BillerAdapterFactory['registerCreator']>[1]>[0]) =>
    new ElectroCoAdapter({
      billerId: config.billerId,
      httpClient: getHttpClient({ timeoutMs: billerTimeoutMs }),
      config: DEFAULT_ELECTROCO_V2_CONFIG,
    });
  const aquaCoCreator = ({ config, getHttpClient }: Parameters<Parameters<BillerAdapterFactory['registerCreator']>[1]>[0]) =>
    new AquaCoAdapter({
      billerId: config.billerId,
      httpClient: getHttpClient({ timeoutMs: billerTimeoutMs }),
    });
  adapterFactory.registerCreator('REST_JSON', electroCoCreator);
  adapterFactory.registerBillerCodeCreator('ELECTROCO', electroCoCreator);
  adapterFactory.registerCreator('SOAP_XML', aquaCoCreator);
  adapterFactory.registerBillerCodeCreator('AQUACO', aquaCoCreator);

  const app = moduleRef.createNestApplication({ rawBody: true });
  app.useGlobalPipes(new StandardSchemaValidationPipe());
  setupSwagger(app);
  await app.init();

  const accessToken = moduleRef.get<AuthenticationModuleOptions>(
    AUTHENTICATION_MODULE_OPTIONS,
  ).accessToken!;
  const signer = new JwtSigner({
    key: accessToken.key,
    issuer: accessToken.issuer,
    audience: accessToken.audience,
    ttl: '15m',
  });

  return {
    app,
    adapterFactory,
    tokens: {
      customer: signer.sign({
        sub: HARD_CASE_IDS.customerId,
        role: Role.Customer,
      }),
      agent: signer.sign({ sub: HARD_CASE_IDS.agentId, role: Role.Agent }),
      support: signer.sign({
        sub: HARD_CASE_IDS.supportId,
        role: Role.Support,
      }),
      admin: signer.sign({ sub: HARD_CASE_IDS.adminId, role: Role.Admin }),
    },
    stores: {
      billers,
      services,
      adapters,
      feeRules,
      wallets,
      payments,
      attempts,
      settlementFiles,
      reconItems,
    },
    events: { completed, failed },
    spies: { placeHold, finalizeCharge, releaseHold, creditCommission },
    mockElectroCo,
    mockAquaCo,
    webhookSecret: DEFAULT_TOPUPNET_WEBHOOK_SECRET,
    setWalletBalance(walletId: string, available: string, held = '0.00') {
      const w = wallets.get(walletId)!;
      wallets.set(walletId, {
        ...w,
        availableBalance: toMoney(available),
        heldBalance: toMoney(held),
      });
    },
    setHoldDelayMs(ms: number) {
      holdDelayMs = ms;
    },
    reset,
    async close() {
      await app.close();
      await Promise.all([mockElectroCo.close(), mockAquaCo.close()]);
    },
  };
}
