import { getDrizzleToken } from '@nestjs/drizzle';
import { Test } from '@nestjs/testing';
import { vi } from 'vitest';
import type { DrizzleDb, DrizzleTx } from './db.types.js';
import type { Payment } from './schema/index.js';
import { AccountsWalletModule } from '../modules/accounts-wallet/accounts-wallet.module.js';
import { LedgerEntryRepository } from '../modules/accounts-wallet/repositories/ledger-entry.repository.js';
import { PlatformLedgerRepository } from '../modules/accounts-wallet/repositories/platform-ledger.repository.js';
import { UserRepository } from '../modules/accounts-wallet/repositories/user.repository.js';
import { WalletTopUpRepository } from '../modules/accounts-wallet/repositories/wallet-topup.repository.js';
import { WalletRepository } from '../modules/accounts-wallet/repositories/wallet.repository.js';
import { AuditModule } from '../modules/audit/audit.module.js';
import { AuditLogRepository } from '../modules/audit/repositories/audit-log.repository.js';
import { BillerCatalogModule } from '../modules/biller-catalog/biller-catalog.module.js';
import { BillerServiceRepository } from '../modules/biller-catalog/repositories/biller-service.repository.js';
import { BillerRepository } from '../modules/biller-catalog/repositories/biller.repository.js';
import { BillerIntegrationModule } from '../modules/biller-integration/biller-integration.module.js';
import { BillerAdapterRepository } from '../modules/biller-integration/repositories/biller-adapter.repository.js';
import { FeesCommissionsModule } from '../modules/fees-commissions/fees-commissions.module.js';
import { PromotionRepository } from '../modules/fees-commissions/repositories/promotion.repository.js';
import { NotificationsModule } from '../modules/notifications/notifications.module.js';
import { NotificationRepository } from '../modules/notifications/repositories/notification.repository.js';
import { PaymentProcessingModule } from '../modules/payment-processing/payment-processing.module.js';
import { PaymentAttemptRepository } from '../modules/payment-processing/repositories/payment-attempt.repository.js';
import { PaymentRepository } from '../modules/payment-processing/repositories/payment.repository.js';
import { RefundRequestRepository } from '../modules/payment-processing/repositories/refund-request.repository.js';
import { ReconciliationModule } from '../modules/reconciliation/reconciliation.module.js';
import { ReconciliationItemRepository } from '../modules/reconciliation/repositories/reconciliation-item.repository.js';
import { SettlementFileRepository } from '../modules/reconciliation/repositories/settlement-file.repository.js';

describe('Drizzle Repositories', () => {
  it('resolves all 16 repositories via Nest DI with getDrizzleToken()', async () => {
    const mockDb = {} as unknown as DrizzleDb;

    const moduleRef = await Test.createTestingModule({
      imports: [
        AccountsWalletModule,
        BillerCatalogModule,
        FeesCommissionsModule,
        BillerIntegrationModule,
        PaymentProcessingModule,
        NotificationsModule,
        ReconciliationModule,
        AuditModule,
      ],
    })
      .useMocker((token) => {
        if (token === getDrizzleToken()) {
          return mockDb;
        }
        return undefined;
      })
      .compile();

    const repositories = [
      moduleRef.get(UserRepository),
      moduleRef.get(WalletRepository),
      moduleRef.get(LedgerEntryRepository),
      moduleRef.get(WalletTopUpRepository),
      moduleRef.get(PlatformLedgerRepository),
      moduleRef.get(BillerRepository),
      moduleRef.get(BillerServiceRepository),
      moduleRef.get(PromotionRepository),
      moduleRef.get(BillerAdapterRepository),
      moduleRef.get(PaymentRepository),
      moduleRef.get(PaymentAttemptRepository),
      moduleRef.get(RefundRequestRepository),
      moduleRef.get(NotificationRepository),
      moduleRef.get(SettlementFileRepository),
      moduleRef.get(ReconciliationItemRepository),
      moduleRef.get(AuditLogRepository),
    ];

    expect(repositories).toHaveLength(16);
    for (const repo of repositories) {
      expect(repo).toBeDefined();
    }
  });

  it('WalletRepository.findForUpdate acquires a row lock via .for("update") on tx', async () => {
    const walletRow = {
      walletId: 'w-1',
      userId: 'u-1',
      currency: 'EGP',
      availableBalance: '100.00',
      heldBalance: '0.00',
      updatedAt: new Date(),
    };
    const forFn = vi.fn().mockResolvedValue([walletRow]);
    const whereFn = vi.fn().mockReturnValue({ for: forFn });
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });
    const mockTx = { select: selectFn } as unknown as DrizzleTx;

    const repo = new WalletRepository({} as unknown as DrizzleDb);
    const result = await repo.findForUpdate('w-1', mockTx);

    expect(result).toEqual(walletRow);
    expect(forFn).toHaveBeenCalledWith('update');
  });

  it('PaymentRepository.findForUpdate acquires a row lock via .for("update") on tx', async () => {
    const paymentRow: Payment = {
      paymentId: 'p-1',
      idempotencyKey: 'idem-1',
      paymentReference: 'PAY-20261208-0001',
      customerId: 'u-1',
      agentId: null,
      serviceId: 's-1',
      customerIdentifier: 'MTR-1',
      billAmount: '100.00',
      serviceFee: '2.50',
      totalAmount: '102.50',
      agentCommission: '0.00',
      status: 'SentToBiller',
      failureReason: null,
      retryCount: 0,
      nextRetryAt: null,
      version: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const forFn = vi.fn().mockResolvedValue([paymentRow]);
    const whereFn = vi.fn().mockReturnValue({ for: forFn });
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });
    const mockTx = { select: selectFn } as unknown as DrizzleTx;

    const repo = new PaymentRepository({} as unknown as DrizzleDb);
    const result = await repo.findForUpdate('p-1', mockTx);

    expect(result).toEqual(paymentRow);
    expect(forFn).toHaveBeenCalledWith('update');
  });

  it('LedgerEntryRepository, PlatformLedgerRepository, and AuditLogRepository are append-only (no update/delete methods)', () => {
    const ledgerProto = LedgerEntryRepository.prototype as unknown as Record<
      string,
      unknown
    >;
    const platformProto =
      PlatformLedgerRepository.prototype as unknown as Record<string, unknown>;
    const auditProto = AuditLogRepository.prototype as unknown as Record<
      string,
      unknown
    >;

    expect(typeof ledgerProto.append).toBe('function');
    expect(ledgerProto.update).toBeUndefined();
    expect(ledgerProto.delete).toBeUndefined();

    expect(typeof platformProto.append).toBe('function');
    expect(platformProto.update).toBeUndefined();
    expect(platformProto.delete).toBeUndefined();
    expect(platformProto.save).toBeUndefined();

    expect(typeof auditProto.append).toBe('function');
    expect(auditProto.update).toBeUndefined();
    expect(auditProto.delete).toBeUndefined();
  });

  it('PaymentRepository.updateWithVersion returns null on version mismatch and updated row on match', async () => {
    const updatedRow: Payment = {
      paymentId: 'p-1',
      idempotencyKey: 'idem-1',
      paymentReference: 'PAY-20261207-0001',
      customerId: 'u-1',
      agentId: null,
      serviceId: 's-1',
      customerIdentifier: 'MTR-1',
      billAmount: '100.00',
      serviceFee: '2.50',
      totalAmount: '102.50',
      agentCommission: '0.00',
      status: 'FundsHeld',
      failureReason: null,
      retryCount: 0,
      nextRetryAt: null,
      version: 2,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const returningFn = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([updatedRow]);
    const whereFn = vi.fn().mockReturnValue({ returning: returningFn });
    const setFn = vi.fn().mockReturnValue({ where: whereFn });
    const updateFn = vi.fn().mockReturnValue({ set: setFn });
    const mockDb = { update: updateFn } as unknown as DrizzleDb;

    const repo = new PaymentRepository(mockDb);

    const mismatch = await repo.updateWithVersion('p-1', 1, {
      status: 'FundsHeld',
    });
    expect(mismatch).toBeNull();

    const matched = await repo.updateWithVersion('p-1', 1, {
      status: 'FundsHeld',
    });
    expect(matched).toEqual(updatedRow);
    expect(setFn).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'FundsHeld', version: 2 }),
    );
  });

  it('BillerRepository.findActiveWithServices excludes active billers with zero active services', async () => {
    const findManyFn = vi.fn().mockResolvedValue([
      {
        billerId: 'b-1',
        name: 'ElectroCo',
        category: 'Electricity',
        isActive: true,
        createdAt: new Date(),
        services: [
          {
            serviceId: 's-1',
            billerId: 'b-1',
            serviceName: 'Electricity bills',
            requiredFieldsSchema: { meter_number: 'string' },
            isActive: true,
          },
        ],
      },
      {
        billerId: 'b-2',
        name: 'NetCo',
        category: 'Internet',
        isActive: true,
        createdAt: new Date(),
        services: [],
      },
    ]);

    const mockDb = {
      query: { billers: { findMany: findManyFn } },
    } as unknown as DrizzleDb;

    const repo = new BillerRepository(mockDb);
    const result = await repo.findActiveWithServices();

    expect(result).toHaveLength(1);
    expect(result[0]?.name).toBe('ElectroCo');
  });

  it('ReconciliationItemRepository.saveMany([]) short-circuits without hitting the DB', async () => {
    const insertFn = vi.fn();
    const mockDb = { insert: insertFn } as unknown as DrizzleDb;

    const repo = new ReconciliationItemRepository(mockDb);
    const result = await repo.saveMany([]);

    expect(result).toEqual([]);
    expect(insertFn).not.toHaveBeenCalled();
  });
});
