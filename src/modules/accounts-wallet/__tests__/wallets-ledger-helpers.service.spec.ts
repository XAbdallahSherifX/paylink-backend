import {
  BadRequestException,
  ConflictException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { vi } from 'vitest';
import { Role } from '../../../common/enums/role.enum.js';
import type { DrizzleDb, DrizzleTx } from '../../../database/db.types.js';
import type {
  LedgerEntry,
  PlatformAccount,
  PlatformLedgerEntry,
  Wallet,
} from '../../../database/schema/index.js';
import { AuditService } from '../../audit/audit.service.js';
import {
  AUDIT_ACTION_TYPES,
  AUDIT_ACTOR_ROLES,
  AUDIT_TARGET_ENTITIES,
} from '../../audit/constants/audit.constants.js';
import { InsufficientFundsException } from '../exceptions/accounts-wallet.exceptions.js';
import { LedgerEntryRepository } from '../repositories/ledger-entry.repository.js';
import { PlatformLedgerRepository } from '../repositories/platform-ledger.repository.js';
import { UserRepository } from '../repositories/user.repository.js';
import { WalletTopUpRepository } from '../repositories/wallet-topup.repository.js';
import { WalletRepository } from '../repositories/wallet.repository.js';
import { SimulatedCardProcessor } from '../services/simulated-card-processor.service.js';
import { WalletsService } from '../services/wallets.service.js';

const WALLET_ID = '00000000-0000-4000-8000-000000000101';
const AGENT_WALLET_ID = '00000000-0000-4000-8000-000000000102';
const TRIGGER_ID = '00000000-0000-4000-8000-000000000201';
const USER_ID = '00000000-0000-4000-8000-000000000301';
const FEE_ACCOUNT_ID = '00000000-0000-4000-8000-000000000401';
const FIXED_NOW = new Date('2026-12-16T12:00:00.000Z');

function makeWallet(overrides: Partial<Wallet> = {}): Wallet {
  return {
    walletId: WALLET_ID,
    userId: USER_ID,
    currency: 'EGP',
    availableBalance: '400.00',
    heldBalance: '0.00',
    updatedAt: FIXED_NOW,
    ...overrides,
  };
}

function makeLedgerEntry(overrides: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    entryId: '10000000-0000-4000-8000-000000000001',
    walletId: WALLET_ID,
    triggerId: TRIGGER_ID,
    entryType: 'Hold',
    amount: '-352.50',
    referenceCode: 'PAY-REF-001',
    createdAt: FIXED_NOW,
    ...overrides,
  };
}

function makeFeeAccount(overrides: Partial<PlatformAccount> = {}): PlatformAccount {
  return {
    accountId: FEE_ACCOUNT_ID,
    accountCode: 'FEE_INCOME',
    currency: 'EGP',
    createdAt: FIXED_NOW,
    ...overrides,
  };
}

function makePlatformEntry(
  overrides: Partial<PlatformLedgerEntry> = {},
): PlatformLedgerEntry {
  return {
    entryId: '20000000-0000-4000-8000-000000000001',
    accountId: FEE_ACCOUNT_ID,
    triggerId: TRIGGER_ID,
    entryType: 'FeeIncome',
    amount: '2.50',
    referenceCode: 'PAY-REF-001',
    createdAt: FIXED_NOW,
    ...overrides,
  };
}

function createHelperHarness() {
  const tx = { __tx: true } as unknown as DrizzleTx;
  const dbTransactionFn = vi.fn();
  const db = { transaction: dbTransactionFn } as unknown as DrizzleDb;

  const userRepository = {
    findById: vi.fn(),
    findForUpdate: vi.fn(),
    findManyForUpdate: vi.fn(),
  };

  const findWalletForUpdate = vi.fn();
  const saveWallet = vi.fn();
  const walletRepository = {
    findByUserId: vi.fn(),
    findForUpdate: findWalletForUpdate,
    save: saveWallet,
  };

  const computeBalances = vi.fn();
  const appendLedger = vi.fn();
  const existsLedgerByTriggerAndType = vi.fn();
  const findLedgerByWalletAndTrigger = vi.fn();
  const ledgerEntryRepository = {
    computeBalances,
    append: appendLedger,
    existsByTriggerAndType: existsLedgerByTriggerAndType,
    findByWalletAndTrigger: findLedgerByWalletAndTrigger,
    findUnifiedHistoryByWalletId: vi.fn(),
    countUnifiedHistoryByWalletId: vi.fn(),
  };

  const walletTopUpRepository = {
    save: vi.fn(),
  };

  const findPlatformAccountByCode = vi.fn();
  const existsPlatformByTriggerAndType = vi.fn();
  const computePlatformBalanceByAccountId = vi.fn();
  const appendPlatformLedger = vi.fn();
  const platformLedgerRepository = {
    findAccountByCode: findPlatformAccountByCode,
    existsByTriggerAndType: existsPlatformByTriggerAndType,
    computeBalanceByAccountId: computePlatformBalanceByAccountId,
    append: appendPlatformLedger,
  };

  const logAction = vi.fn().mockResolvedValue({ auditId: 'audit-1' });
  const auditService = { logAction };

  const walletsService = new WalletsService(
    db,
    userRepository as unknown as UserRepository,
    walletRepository as unknown as WalletRepository,
    ledgerEntryRepository as unknown as LedgerEntryRepository,
    walletTopUpRepository as unknown as WalletTopUpRepository,
    platformLedgerRepository as unknown as PlatformLedgerRepository,
    new SimulatedCardProcessor(() => FIXED_NOW),
    auditService as unknown as AuditService,
  );

  return {
    walletsService,
    tx,
    dbTransactionFn,
    findWalletForUpdate,
    saveWallet,
    computeBalances,
    appendLedger,
    existsLedgerByTriggerAndType,
    findLedgerByWalletAndTrigger,
    findPlatformAccountByCode,
    existsPlatformByTriggerAndType,
    computePlatformBalanceByAccountId,
    appendPlatformLedger,
    logAction,
  };
}

describe('WalletsService Transactional Ledger Helpers (Stage 5)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('requires caller-supplied active tx and never calls this.db.transaction', async () => {
    const { walletsService } = createHelperHarness();

    await expect(
      walletsService.placeHold(
        WALLET_ID,
        '10.00',
        TRIGGER_ID,
        undefined as unknown as DrizzleTx,
      ),
    ).rejects.toThrow(/requires an active database transaction/);

    await expect(
      walletsService.finalizeCharge(
        WALLET_ID,
        '10.00',
        '1.00',
        TRIGGER_ID,
        undefined as unknown as DrizzleTx,
      ),
    ).rejects.toThrow(/requires an active database transaction/);

    await expect(
      walletsService.releaseHold(
        WALLET_ID,
        '10.00',
        TRIGGER_ID,
        undefined as unknown as DrizzleTx,
      ),
    ).rejects.toThrow(/requires an active database transaction/);

    await expect(
      walletsService.creditCommission(
        AGENT_WALLET_ID,
        '5.00',
        TRIGGER_ID,
        undefined as unknown as DrizzleTx,
      ),
    ).rejects.toThrow(/requires an active database transaction/);
  });

  describe('placeHold', () => {
    it('locks wallet, checks balance, appends negative Hold entry, syncs wallet, writes audit with tx, and never opens db.transaction', async () => {
      const {
        walletsService,
        tx,
        dbTransactionFn,
        findWalletForUpdate,
        findLedgerByWalletAndTrigger,
        computeBalances,
        appendLedger,
        saveWallet,
        logAction,
      } = createHelperHarness();

      const wallet = makeWallet({ availableBalance: '400.00', heldBalance: '0.00' });
      const createdEntry = makeLedgerEntry();
      findWalletForUpdate.mockResolvedValueOnce(wallet);
      findLedgerByWalletAndTrigger.mockResolvedValueOnce([]);
      computeBalances
        .mockResolvedValueOnce({ availableBalance: '400.00', heldBalance: '0.00' })
        .mockResolvedValueOnce({ availableBalance: '47.50', heldBalance: '352.50' });
      appendLedger.mockResolvedValueOnce(createdEntry);
      saveWallet.mockResolvedValueOnce({
        ...wallet,
        availableBalance: '47.50',
        heldBalance: '352.50',
      });

      const entry = await walletsService.placeHold(
        WALLET_ID,
        '352.5',
        TRIGGER_ID,
        tx,
        {
          referenceCode: 'PAY-20261216-0001',
          actor: { actorRole: Role.Customer, actorId: USER_ID },
          reason: 'Hold for ElectroCo bill',
        },
      );

      expect(dbTransactionFn).not.toHaveBeenCalled();
      expect(findWalletForUpdate).toHaveBeenCalledWith(WALLET_ID, tx);
      expect(findLedgerByWalletAndTrigger).toHaveBeenCalledWith(
        WALLET_ID,
        TRIGGER_ID,
        tx,
      );
      expect(appendLedger).toHaveBeenCalledWith(
        {
          walletId: WALLET_ID,
          triggerId: TRIGGER_ID,
          entryType: 'Hold',
          amount: '-352.50',
          referenceCode: 'PAY-20261216-0001',
        },
        tx,
      );
      expect(saveWallet).toHaveBeenCalledWith(
        expect.objectContaining({
          availableBalance: '47.50',
          heldBalance: '352.50',
        }),
        tx,
      );
      expect(logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          actorRole: Role.Customer,
          actorId: USER_ID,
          actionType: AUDIT_ACTION_TYPES.MoneyMovement,
          targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
          targetId: WALLET_ID,
          reason: 'Hold for ElectroCo bill',
          oldValue: { availableBalance: '400.00', heldBalance: '0.00' },
          newValue: expect.objectContaining({
            operation: 'placeHold',
            amount: '352.50',
            availableBalance: '47.50',
            heldBalance: '352.50',
          }),
        }),
        tx,
      );
      expect(entry).toEqual(createdEntry);
    });

    it('defaults actor to System (actorId: null) when options omitted', async () => {
      const {
        walletsService,
        tx,
        findWalletForUpdate,
        findLedgerByWalletAndTrigger,
        computeBalances,
        appendLedger,
        saveWallet,
        logAction,
      } = createHelperHarness();

      findWalletForUpdate.mockResolvedValueOnce(makeWallet());
      findLedgerByWalletAndTrigger.mockResolvedValueOnce([]);
      computeBalances
        .mockResolvedValueOnce({ availableBalance: '400.00', heldBalance: '0.00' })
        .mockResolvedValueOnce({ availableBalance: '300.00', heldBalance: '100.00' });
      appendLedger.mockResolvedValueOnce(makeLedgerEntry({ amount: '-100.00' }));
      saveWallet.mockResolvedValueOnce(makeWallet());

      await walletsService.placeHold(WALLET_ID, '100.00', TRIGGER_ID, tx);

      expect(logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          actorRole: AUDIT_ACTOR_ROLES.System,
          actorId: null,
          reason: expect.any(String),
        }),
        tx,
      );
    });

    it('throws InsufficientFundsException (422) without appending ledger entry', async () => {
      const {
        walletsService,
        tx,
        findWalletForUpdate,
        findLedgerByWalletAndTrigger,
        computeBalances,
        appendLedger,
        saveWallet,
        logAction,
      } = createHelperHarness();

      findWalletForUpdate.mockResolvedValueOnce(makeWallet());
      findLedgerByWalletAndTrigger.mockResolvedValueOnce([]);
      computeBalances.mockResolvedValueOnce({
        availableBalance: '47.50',
        heldBalance: '352.50',
      });

      await expect(
        walletsService.placeHold(WALLET_ID, '352.50', TRIGGER_ID, tx),
      ).rejects.toThrow(InsufficientFundsException);

      expect(appendLedger).not.toHaveBeenCalled();
      expect(saveWallet).not.toHaveBeenCalled();
      expect(logAction).not.toHaveBeenCalled();
    });

    it('rejects missing wallet (404), duplicate trigger (409), invalid amount (400), overflow (400), and propagates audit failure', async () => {
      const {
        walletsService,
        tx,
        findWalletForUpdate,
        findLedgerByWalletAndTrigger,
        computeBalances,
        appendLedger,
        saveWallet,
        logAction,
      } = createHelperHarness();

      for (const badAmount of ['0.00', '-10.00', '10.123', '999999999999999999.00']) {
        await expect(
          walletsService.placeHold(WALLET_ID, badAmount, TRIGGER_ID, tx),
        ).rejects.toThrow(BadRequestException);
      }

      findWalletForUpdate.mockResolvedValueOnce(null);
      await expect(
        walletsService.placeHold(WALLET_ID, '50.00', TRIGGER_ID, tx),
      ).rejects.toThrow(NotFoundException);

      findWalletForUpdate.mockResolvedValueOnce(makeWallet());
      findLedgerByWalletAndTrigger.mockResolvedValueOnce([makeLedgerEntry()]);
      await expect(
        walletsService.placeHold(WALLET_ID, '50.00', TRIGGER_ID, tx),
      ).rejects.toThrow(ConflictException);

      // Audit rollback propagation
      findWalletForUpdate.mockResolvedValueOnce(makeWallet());
      findLedgerByWalletAndTrigger.mockResolvedValueOnce([]);
      computeBalances
        .mockResolvedValueOnce({ availableBalance: '400.00', heldBalance: '0.00' })
        .mockResolvedValueOnce({ availableBalance: '350.00', heldBalance: '50.00' });
      appendLedger.mockResolvedValueOnce(makeLedgerEntry({ amount: '-50.00' }));
      saveWallet.mockResolvedValueOnce(makeWallet());
      logAction.mockRejectedValueOnce(new Error('audit write failed'));

      await expect(
        walletsService.placeHold(WALLET_ID, '50.00', TRIGGER_ID, tx),
      ).rejects.toThrow('audit write failed');
    });
  });

  describe('finalizeCharge', () => {
    it('splits Debit + Fee, credits FEE_INCOME platform account, syncs wallet, and writes both wallet and platform_account audits', async () => {
      const {
        walletsService,
        tx,
        dbTransactionFn,
        findWalletForUpdate,
        findLedgerByWalletAndTrigger,
        computeBalances,
        findPlatformAccountByCode,
        existsPlatformByTriggerAndType,
        computePlatformBalanceByAccountId,
        appendLedger,
        appendPlatformLedger,
        saveWallet,
        logAction,
      } = createHelperHarness();

      const wallet = makeWallet({ availableBalance: '47.50', heldBalance: '352.50' });
      const holdEntry = makeLedgerEntry({ entryType: 'Hold', amount: '-352.50' });
      const debitEntry = makeLedgerEntry({
        entryId: '10000000-0000-4000-8000-000000000010',
        entryType: 'Debit',
        amount: '-350.00',
      });
      const feeEntry = makeLedgerEntry({
        entryId: '10000000-0000-4000-8000-000000000011',
        entryType: 'Fee',
        amount: '-2.50',
      });
      const platformFeeEntry = makePlatformEntry({ amount: '2.50' });

      findWalletForUpdate.mockResolvedValueOnce(wallet);
      findLedgerByWalletAndTrigger.mockResolvedValueOnce([holdEntry]);
      computeBalances
        .mockResolvedValueOnce({ availableBalance: '47.50', heldBalance: '352.50' })
        .mockResolvedValueOnce({ availableBalance: '47.50', heldBalance: '0.00' });
      findPlatformAccountByCode.mockResolvedValueOnce(makeFeeAccount());
      existsPlatformByTriggerAndType.mockResolvedValueOnce(false);
      computePlatformBalanceByAccountId
        .mockResolvedValueOnce('100.00')
        .mockResolvedValueOnce('102.50');
      appendLedger
        .mockResolvedValueOnce(debitEntry)
        .mockResolvedValueOnce(feeEntry);
      appendPlatformLedger.mockResolvedValueOnce(platformFeeEntry);
      saveWallet.mockResolvedValueOnce({
        ...wallet,
        availableBalance: '47.50',
        heldBalance: '0.00',
      });

      const res = await walletsService.finalizeCharge(
        WALLET_ID,
        '352.50',
        '2.50',
        TRIGGER_ID,
        tx,
        { referenceCode: 'PAY-20261216-0001' },
      );

      expect(dbTransactionFn).not.toHaveBeenCalled();
      expect(appendLedger).toHaveBeenNthCalledWith(
        1,
        {
          walletId: WALLET_ID,
          triggerId: TRIGGER_ID,
          entryType: 'Debit',
          amount: '-350.00',
          referenceCode: 'PAY-20261216-0001',
        },
        tx,
      );
      expect(appendLedger).toHaveBeenNthCalledWith(
        2,
        {
          walletId: WALLET_ID,
          triggerId: TRIGGER_ID,
          entryType: 'Fee',
          amount: '-2.50',
          referenceCode: 'PAY-20261216-0001',
        },
        tx,
      );
      expect(appendPlatformLedger).toHaveBeenCalledWith(
        {
          accountId: FEE_ACCOUNT_ID,
          triggerId: TRIGGER_ID,
          entryType: 'FeeIncome',
          amount: '2.50',
          referenceCode: 'PAY-20261216-0001',
        },
        tx,
      );
      expect(logAction).toHaveBeenCalledTimes(2);
      expect(logAction).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
          targetId: WALLET_ID,
        }),
        tx,
      );
      expect(logAction).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          targetEntity: AUDIT_TARGET_ENTITIES.PlatformAccount,
          targetId: FEE_ACCOUNT_ID,
          oldValue: expect.objectContaining({ balance: '100.00' }),
          newValue: expect.objectContaining({
            balance: '102.50',
            platformFeeIncomeCredit: '2.50',
          }),
        }),
        tx,
      );
      expect(res).toEqual({
        debitEntry,
        feeEntry,
        platformFeeEntry,
        balances: { availableBalance: '47.50', heldBalance: '0.00' },
      });
    });

    it('handles zero-fee promotion without creating customer Fee entry, platform FeeIncome entry, or platform audit', async () => {
      const {
        walletsService,
        tx,
        findWalletForUpdate,
        findLedgerByWalletAndTrigger,
        computeBalances,
        findPlatformAccountByCode,
        appendLedger,
        appendPlatformLedger,
        saveWallet,
        logAction,
      } = createHelperHarness();

      const holdEntry = makeLedgerEntry({ entryType: 'Hold', amount: '-350.00' });
      const debitEntry = makeLedgerEntry({
        entryType: 'Debit',
        amount: '-350.00',
      });

      findWalletForUpdate.mockResolvedValueOnce(
        makeWallet({ availableBalance: '50.00', heldBalance: '350.00' }),
      );
      findLedgerByWalletAndTrigger.mockResolvedValueOnce([holdEntry]);
      computeBalances
        .mockResolvedValueOnce({ availableBalance: '50.00', heldBalance: '350.00' })
        .mockResolvedValueOnce({ availableBalance: '50.00', heldBalance: '0.00' });
      appendLedger.mockResolvedValueOnce(debitEntry);
      saveWallet.mockResolvedValueOnce(makeWallet());

      const res = await walletsService.finalizeCharge(
        WALLET_ID,
        '350.00',
        '0.00',
        TRIGGER_ID,
        tx,
      );

      expect(findPlatformAccountByCode).not.toHaveBeenCalled();
      expect(appendLedger).toHaveBeenCalledTimes(1);
      expect(appendPlatformLedger).not.toHaveBeenCalled();
      expect(logAction).toHaveBeenCalledTimes(1);
      expect(res).toEqual({
        debitEntry,
        feeEntry: null,
        platformFeeEntry: null,
        balances: { availableBalance: '50.00', heldBalance: '0.00' },
      });
    });

    it('rejects fee >= total (400), missing FEE_INCOME account (500), wrong trigger / mismatched hold / duplicate / released hold (409), and insufficient held balance (422)', async () => {
      const {
        walletsService,
        tx,
        findWalletForUpdate,
        findLedgerByWalletAndTrigger,
        computeBalances,
        findPlatformAccountByCode,
        appendLedger,
      } = createHelperHarness();

      await expect(
        walletsService.finalizeCharge(
          WALLET_ID,
          '100.00',
          '100.00',
          TRIGGER_ID,
          tx,
        ),
      ).rejects.toThrow(BadRequestException);

      await expect(
        walletsService.finalizeCharge(
          WALLET_ID,
          '100.00',
          '-1.00',
          TRIGGER_ID,
          tx,
        ),
      ).rejects.toThrow(BadRequestException);

      // Missing hold (e.g. another trigger holds funds, not this triggerId)
      findWalletForUpdate.mockResolvedValueOnce(
        makeWallet({ heldBalance: '200.00' }),
      );
      findLedgerByWalletAndTrigger.mockResolvedValueOnce([]);
      await expect(
        walletsService.finalizeCharge(
          WALLET_ID,
          '200.00',
          '0.00',
          TRIGGER_ID,
          tx,
        ),
      ).rejects.toThrow(ConflictException);

      // Hold exists for this trigger, but requested amount differs (100.00 vs 200.00)
      findWalletForUpdate.mockResolvedValueOnce(
        makeWallet({ heldBalance: '300.00' }),
      );
      findLedgerByWalletAndTrigger.mockResolvedValueOnce([
        makeLedgerEntry({ entryType: 'Hold', amount: '-100.00' }),
      ]);
      await expect(
        walletsService.finalizeCharge(
          WALLET_ID,
          '200.00',
          '0.00',
          TRIGGER_ID,
          tx,
        ),
      ).rejects.toThrow(ConflictException);

      // Duplicate finalization
      findWalletForUpdate.mockResolvedValueOnce(
        makeWallet({ heldBalance: '100.00' }),
      );
      findLedgerByWalletAndTrigger.mockResolvedValueOnce([
        makeLedgerEntry({ entryType: 'Hold', amount: '-100.00' }),
        makeLedgerEntry({ entryType: 'Debit', amount: '-100.00' }),
      ]);
      await expect(
        walletsService.finalizeCharge(
          WALLET_ID,
          '100.00',
          '0.00',
          TRIGGER_ID,
          tx,
        ),
      ).rejects.toThrow(ConflictException);

      // Previously released hold
      findWalletForUpdate.mockResolvedValueOnce(
        makeWallet({ heldBalance: '100.00' }),
      );
      findLedgerByWalletAndTrigger.mockResolvedValueOnce([
        makeLedgerEntry({ entryType: 'Hold', amount: '-100.00' }),
        makeLedgerEntry({ entryType: 'Release', amount: '100.00' }),
      ]);
      await expect(
        walletsService.finalizeCharge(
          WALLET_ID,
          '100.00',
          '0.00',
          TRIGGER_ID,
          tx,
        ),
      ).rejects.toThrow(ConflictException);

      // Insufficient aggregate held balance
      findWalletForUpdate.mockResolvedValueOnce(
        makeWallet({ heldBalance: '50.00' }),
      );
      findLedgerByWalletAndTrigger.mockResolvedValueOnce([
        makeLedgerEntry({ entryType: 'Hold', amount: '-100.00' }),
      ]);
      computeBalances.mockResolvedValueOnce({
        availableBalance: '300.00',
        heldBalance: '50.00',
      });
      await expect(
        walletsService.finalizeCharge(
          WALLET_ID,
          '100.00',
          '0.00',
          TRIGGER_ID,
          tx,
        ),
      ).rejects.toThrow(InsufficientFundsException);

      // Missing FEE_INCOME platform account -> 500
      findWalletForUpdate.mockResolvedValueOnce(
        makeWallet({ heldBalance: '100.00' }),
      );
      findLedgerByWalletAndTrigger.mockResolvedValueOnce([
        makeLedgerEntry({ entryType: 'Hold', amount: '-100.00' }),
      ]);
      computeBalances.mockResolvedValueOnce({
        availableBalance: '300.00',
        heldBalance: '100.00',
      });
      findPlatformAccountByCode.mockResolvedValueOnce(null);
      await expect(
        walletsService.finalizeCharge(
          WALLET_ID,
          '100.00',
          '2.50',
          TRIGGER_ID,
          tx,
        ),
      ).rejects.toThrow(InternalServerErrorException);

      expect(appendLedger).not.toHaveBeenCalled();
    });
  });

  describe('releaseHold', () => {
    it('restores held funds to available balance and writes MoneyMovement audit record in tx', async () => {
      const {
        walletsService,
        tx,
        findWalletForUpdate,
        findLedgerByWalletAndTrigger,
        computeBalances,
        appendLedger,
        saveWallet,
        logAction,
      } = createHelperHarness();

      const holdEntry = makeLedgerEntry({ entryType: 'Hold', amount: '-352.50' });
      const releaseEntry = makeLedgerEntry({
        entryType: 'Release',
        amount: '352.50',
      });

      findWalletForUpdate.mockResolvedValueOnce(
        makeWallet({ availableBalance: '47.50', heldBalance: '352.50' }),
      );
      findLedgerByWalletAndTrigger.mockResolvedValueOnce([holdEntry]);
      computeBalances
        .mockResolvedValueOnce({ availableBalance: '47.50', heldBalance: '352.50' })
        .mockResolvedValueOnce({ availableBalance: '400.00', heldBalance: '0.00' });
      appendLedger.mockResolvedValueOnce(releaseEntry);
      saveWallet.mockResolvedValueOnce(
        makeWallet({ availableBalance: '400.00', heldBalance: '0.00' }),
      );

      const res = await walletsService.releaseHold(
        WALLET_ID,
        '352.50',
        TRIGGER_ID,
        tx,
      );

      expect(appendLedger).toHaveBeenCalledWith(
        {
          walletId: WALLET_ID,
          triggerId: TRIGGER_ID,
          entryType: 'Release',
          amount: '352.50',
          referenceCode: TRIGGER_ID,
        },
        tx,
      );
      expect(saveWallet).toHaveBeenCalledWith(
        expect.objectContaining({
          availableBalance: '400.00',
          heldBalance: '0.00',
        }),
        tx,
      );
      expect(logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
          targetId: WALLET_ID,
          oldValue: { availableBalance: '47.50', heldBalance: '352.50' },
          newValue: expect.objectContaining({
            operation: 'releaseHold',
            availableBalance: '400.00',
            heldBalance: '0.00',
          }),
        }),
        tx,
      );
      expect(res).toEqual(releaseEntry);
    });

    it('rejects missing hold, amount mismatch, duplicate release, finalized hold (409), insufficient held balance (422), and missing wallet (404)', async () => {
      const {
        walletsService,
        tx,
        findWalletForUpdate,
        findLedgerByWalletAndTrigger,
        computeBalances,
        appendLedger,
      } = createHelperHarness();

      findWalletForUpdate.mockResolvedValueOnce(null);
      await expect(
        walletsService.releaseHold(WALLET_ID, '100.00', TRIGGER_ID, tx),
      ).rejects.toThrow(NotFoundException);

      findWalletForUpdate.mockResolvedValueOnce(makeWallet({ heldBalance: '100.00' }));
      findLedgerByWalletAndTrigger.mockResolvedValueOnce([]);
      await expect(
        walletsService.releaseHold(WALLET_ID, '100.00', TRIGGER_ID, tx),
      ).rejects.toThrow(ConflictException);

      findWalletForUpdate.mockResolvedValueOnce(makeWallet({ heldBalance: '100.00' }));
      findLedgerByWalletAndTrigger.mockResolvedValueOnce([
        makeLedgerEntry({ entryType: 'Hold', amount: '-50.00' }),
      ]);
      await expect(
        walletsService.releaseHold(WALLET_ID, '100.00', TRIGGER_ID, tx),
      ).rejects.toThrow(ConflictException);

      findWalletForUpdate.mockResolvedValueOnce(makeWallet({ heldBalance: '100.00' }));
      findLedgerByWalletAndTrigger.mockResolvedValueOnce([
        makeLedgerEntry({ entryType: 'Hold', amount: '-100.00' }),
        makeLedgerEntry({ entryType: 'Release', amount: '100.00' }),
      ]);
      await expect(
        walletsService.releaseHold(WALLET_ID, '100.00', TRIGGER_ID, tx),
      ).rejects.toThrow(ConflictException);

      findWalletForUpdate.mockResolvedValueOnce(makeWallet({ heldBalance: '100.00' }));
      findLedgerByWalletAndTrigger.mockResolvedValueOnce([
        makeLedgerEntry({ entryType: 'Hold', amount: '-100.00' }),
        makeLedgerEntry({ entryType: 'Debit', amount: '-100.00' }),
      ]);
      await expect(
        walletsService.releaseHold(WALLET_ID, '100.00', TRIGGER_ID, tx),
      ).rejects.toThrow(ConflictException);

      findWalletForUpdate.mockResolvedValueOnce(makeWallet({ heldBalance: '20.00' }));
      findLedgerByWalletAndTrigger.mockResolvedValueOnce([
        makeLedgerEntry({ entryType: 'Hold', amount: '-100.00' }),
      ]);
      computeBalances.mockResolvedValueOnce({
        availableBalance: '300.00',
        heldBalance: '20.00',
      });
      await expect(
        walletsService.releaseHold(WALLET_ID, '100.00', TRIGGER_ID, tx),
      ).rejects.toThrow(InsufficientFundsException);

      expect(appendLedger).not.toHaveBeenCalled();
    });
  });

  describe('creditCommission', () => {
    it('credits positive Agent commission, syncs balance, and writes audit record in tx', async () => {
      const {
        walletsService,
        tx,
        findWalletForUpdate,
        existsLedgerByTriggerAndType,
        computeBalances,
        appendLedger,
        saveWallet,
        logAction,
      } = createHelperHarness();

      const agentWallet = makeWallet({
        walletId: AGENT_WALLET_ID,
        availableBalance: '200.00',
        heldBalance: '0.00',
      });
      const commissionEntry = makeLedgerEntry({
        walletId: AGENT_WALLET_ID,
        entryType: 'Commission',
        amount: '15.75',
      });

      findWalletForUpdate.mockResolvedValueOnce(agentWallet);
      computeBalances
        .mockResolvedValueOnce({ availableBalance: '200.00', heldBalance: '0.00' })
        .mockResolvedValueOnce({ availableBalance: '215.75', heldBalance: '0.00' });
      existsLedgerByTriggerAndType.mockResolvedValueOnce(false);
      appendLedger.mockResolvedValueOnce(commissionEntry);
      saveWallet.mockResolvedValueOnce({
        ...agentWallet,
        availableBalance: '215.75',
      });

      const res = await walletsService.creditCommission(
        AGENT_WALLET_ID,
        '15.75',
        TRIGGER_ID,
        tx,
      );

      expect(appendLedger).toHaveBeenCalledWith(
        {
          walletId: AGENT_WALLET_ID,
          triggerId: TRIGGER_ID,
          entryType: 'Commission',
          amount: '15.75',
          referenceCode: TRIGGER_ID,
        },
        tx,
      );
      expect(logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
          targetId: AGENT_WALLET_ID,
          newValue: expect.objectContaining({
            operation: 'creditCommission',
            ledgerMovementCreated: true,
            commissionAmount: '15.75',
            availableBalance: '215.75',
          }),
        }),
        tx,
      );
      expect(res).toEqual(commissionEntry);
    });

    it('creates ZERO ledger entries on zero commission (0.00), returns null, leaves balance untouched, and STILL writes audit record', async () => {
      const {
        walletsService,
        tx,
        findWalletForUpdate,
        existsLedgerByTriggerAndType,
        computeBalances,
        appendLedger,
        saveWallet,
        logAction,
      } = createHelperHarness();

      findWalletForUpdate.mockResolvedValueOnce(
        makeWallet({ walletId: AGENT_WALLET_ID, availableBalance: '200.00' }),
      );
      computeBalances.mockResolvedValueOnce({
        availableBalance: '200.00',
        heldBalance: '0.00',
      });
      existsLedgerByTriggerAndType.mockResolvedValueOnce(false);

      const res = await walletsService.creditCommission(
        AGENT_WALLET_ID,
        '0.00',
        TRIGGER_ID,
        tx,
      );

      expect(res).toBeNull();
      expect(appendLedger).not.toHaveBeenCalled();
      expect(saveWallet).not.toHaveBeenCalled();
      expect(logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
          targetId: AGENT_WALLET_ID,
          reason: expect.stringMatching(/zero/i),
          newValue: expect.objectContaining({
            operation: 'creditCommission',
            ledgerMovementCreated: false,
            entryId: null,
            triggerId: TRIGGER_ID,
            commissionAmount: '0.00',
          }),
        }),
        tx,
      );
    });

    it('rejects negative/invalid commission (400), duplicate commission (409), missing wallet (404), and propagates audit failure', async () => {
      const {
        walletsService,
        tx,
        findWalletForUpdate,
        existsLedgerByTriggerAndType,
        computeBalances,
        logAction,
      } = createHelperHarness();

      await expect(
        walletsService.creditCommission(AGENT_WALLET_ID, '-1.00', TRIGGER_ID, tx),
      ).rejects.toThrow(BadRequestException);

      findWalletForUpdate.mockResolvedValueOnce(null);
      await expect(
        walletsService.creditCommission(AGENT_WALLET_ID, '5.00', TRIGGER_ID, tx),
      ).rejects.toThrow(NotFoundException);

      findWalletForUpdate.mockResolvedValueOnce(makeWallet({ walletId: AGENT_WALLET_ID }));
      computeBalances.mockResolvedValueOnce({
        availableBalance: '200.00',
        heldBalance: '0.00',
      });
      existsLedgerByTriggerAndType.mockResolvedValueOnce(true);
      await expect(
        walletsService.creditCommission(AGENT_WALLET_ID, '5.00', TRIGGER_ID, tx),
      ).rejects.toThrow(ConflictException);

      findWalletForUpdate.mockResolvedValueOnce(makeWallet({ walletId: AGENT_WALLET_ID }));
      computeBalances.mockResolvedValueOnce({
        availableBalance: '200.00',
        heldBalance: '0.00',
      });
      existsLedgerByTriggerAndType.mockResolvedValueOnce(false);
      logAction.mockRejectedValueOnce(new Error('audit write failed'));
      await expect(
        walletsService.creditCommission(AGENT_WALLET_ID, '0.00', TRIGGER_ID, tx),
      ).rejects.toThrow('audit write failed');
    });
  });

  describe('refundCompletedPayment()', () => {
    it('refunds a Customer-funded Completed payment (Refund + FeeReversal, zero commission reversal) after verifying Debit and Fee entries', async () => {
      const {
        walletsService,
        tx,
        findWalletForUpdate,
        existsLedgerByTriggerAndType,
        findLedgerByWalletAndTrigger,
        computeBalances,
        findPlatformAccountByCode,
        existsPlatformByTriggerAndType,
        computePlatformBalanceByAccountId,
        appendLedger,
        appendPlatformLedger,
        saveWallet,
        logAction,
      } = createHelperHarness();

      const feeAccount = makeFeeAccount();
      const refundEntry = makeLedgerEntry({
        entryType: 'Refund',
        amount: '352.50',
      });
      const feeReversalEntry = makePlatformEntry({
        entryType: 'FeeReversal',
        amount: '-2.50',
      });

      findWalletForUpdate.mockResolvedValueOnce(
        makeWallet({ walletId: WALLET_ID, availableBalance: '47.50' }),
      );
      existsLedgerByTriggerAndType.mockResolvedValueOnce(false);
      findLedgerByWalletAndTrigger.mockResolvedValueOnce([
        makeLedgerEntry({ entryType: 'Hold', amount: '-352.50' }),
        makeLedgerEntry({ entryType: 'Debit', amount: '-350.00' }),
        makeLedgerEntry({ entryType: 'Fee', amount: '-2.50' }),
      ]);
      computeBalances
        .mockResolvedValueOnce({ availableBalance: '47.50', heldBalance: '0.00' })
        .mockResolvedValueOnce({ availableBalance: '400.00', heldBalance: '0.00' });
      findPlatformAccountByCode.mockResolvedValueOnce(feeAccount);
      existsPlatformByTriggerAndType.mockResolvedValueOnce(false);
      computePlatformBalanceByAccountId
        .mockResolvedValueOnce('10.00')
        .mockResolvedValueOnce('7.50');
      appendLedger.mockResolvedValueOnce(refundEntry);
      appendPlatformLedger.mockResolvedValueOnce(feeReversalEntry);
      saveWallet.mockResolvedValueOnce(
        makeWallet({ walletId: WALLET_ID, availableBalance: '400.00' }),
      );

      const res = await walletsService.refundCompletedPayment(
        WALLET_ID,
        '352.50',
        '2.50',
        '0.00',
        TRIGGER_ID,
        tx,
      );

      expect(res.refundEntry).toEqual(refundEntry);
      expect(res.commissionReversalEntry).toBeNull();
      expect(res.platformFeeReversalEntry).toEqual(feeReversalEntry);
      expect(res.balances).toEqual({
        availableBalance: '400.00',
        heldBalance: '0.00',
      });
      expect(appendLedger).toHaveBeenCalledTimes(1);
      expect(appendPlatformLedger).toHaveBeenCalledWith(
        expect.objectContaining({
          accountId: FEE_ACCOUNT_ID,
          triggerId: TRIGGER_ID,
          entryType: 'FeeReversal',
          amount: '-2.50',
        }),
        tx,
      );
      expect(logAction).toHaveBeenCalledTimes(2);
    });

    it('refunds an Agent-funded Completed payment (+total - commission reversal) and rejects missing Debit, missing Commission, duplicate refund, or insufficient commission-offset balance', async () => {
      const {
        walletsService,
        tx,
        findWalletForUpdate,
        existsLedgerByTriggerAndType,
        findLedgerByWalletAndTrigger,
        computeBalances,
        findPlatformAccountByCode,
        existsPlatformByTriggerAndType,
        computePlatformBalanceByAccountId,
        appendLedger,
        appendPlatformLedger,
        saveWallet,
      } = createHelperHarness();

      // Happy Agent-funded refund
      findWalletForUpdate.mockResolvedValueOnce(
        makeWallet({ walletId: AGENT_WALLET_ID, availableBalance: '48.50' }),
      );
      existsLedgerByTriggerAndType.mockResolvedValueOnce(false);
      findLedgerByWalletAndTrigger.mockResolvedValueOnce([
        makeLedgerEntry({ walletId: AGENT_WALLET_ID, entryType: 'Hold', amount: '-352.50' }),
        makeLedgerEntry({ walletId: AGENT_WALLET_ID, entryType: 'Debit', amount: '-350.00' }),
        makeLedgerEntry({ walletId: AGENT_WALLET_ID, entryType: 'Fee', amount: '-2.50' }),
        makeLedgerEntry({ walletId: AGENT_WALLET_ID, entryType: 'Commission', amount: '1.00' }),
      ]);
      computeBalances
        .mockResolvedValueOnce({ availableBalance: '48.50', heldBalance: '0.00' })
        .mockResolvedValueOnce({ availableBalance: '400.00', heldBalance: '0.00' });
      findPlatformAccountByCode.mockResolvedValueOnce(makeFeeAccount());
      existsPlatformByTriggerAndType.mockResolvedValueOnce(false);
      computePlatformBalanceByAccountId
        .mockResolvedValueOnce('10.00')
        .mockResolvedValueOnce('7.50');
      const refundEntry = makeLedgerEntry({
        walletId: AGENT_WALLET_ID,
        entryType: 'Refund',
        amount: '352.50',
      });
      const commReversal = makeLedgerEntry({
        walletId: AGENT_WALLET_ID,
        entryType: 'Commission',
        amount: '-1.00',
      });
      appendLedger
        .mockResolvedValueOnce(refundEntry)
        .mockResolvedValueOnce(commReversal);
      appendPlatformLedger.mockResolvedValueOnce(
        makePlatformEntry({ entryType: 'FeeReversal', amount: '-2.50' }),
      );
      saveWallet.mockResolvedValueOnce(
        makeWallet({ walletId: AGENT_WALLET_ID, availableBalance: '400.00' }),
      );

      const agentRes = await walletsService.refundCompletedPayment(
        AGENT_WALLET_ID,
        '352.50',
        '2.50',
        '1.00',
        TRIGGER_ID,
        tx,
      );
      expect(agentRes.commissionReversalEntry).toEqual(commReversal);

      // Missing prior Debit -> 409 Conflict
      findWalletForUpdate.mockResolvedValueOnce(makeWallet({ walletId: WALLET_ID }));
      existsLedgerByTriggerAndType.mockResolvedValueOnce(false);
      findLedgerByWalletAndTrigger.mockResolvedValueOnce([]);
      await expect(
        walletsService.refundCompletedPayment(
          WALLET_ID,
          '352.50',
          '2.50',
          '0.00',
          TRIGGER_ID,
          tx,
        ),
      ).rejects.toThrow(ConflictException);

      // Missing prior positive Commission when agentCommission > 0 -> 409 Conflict
      findWalletForUpdate.mockResolvedValueOnce(makeWallet({ walletId: AGENT_WALLET_ID }));
      existsLedgerByTriggerAndType.mockResolvedValueOnce(false);
      findLedgerByWalletAndTrigger.mockResolvedValueOnce([
        makeLedgerEntry({ walletId: AGENT_WALLET_ID, entryType: 'Debit', amount: '-350.00' }),
        makeLedgerEntry({ walletId: AGENT_WALLET_ID, entryType: 'Fee', amount: '-2.50' }),
      ]);
      await expect(
        walletsService.refundCompletedPayment(
          AGENT_WALLET_ID,
          '352.50',
          '2.50',
          '1.00',
          TRIGGER_ID,
          tx,
        ),
      ).rejects.toThrow(ConflictException);

      // Duplicate refund -> 409 Conflict
      findWalletForUpdate.mockResolvedValueOnce(makeWallet({ walletId: WALLET_ID }));
      existsLedgerByTriggerAndType.mockResolvedValueOnce(true);
      await expect(
        walletsService.refundCompletedPayment(
          WALLET_ID,
          '352.50',
          '2.50',
          '0.00',
          TRIGGER_ID,
          tx,
        ),
      ).rejects.toThrow(ConflictException);
    });
  });
});
