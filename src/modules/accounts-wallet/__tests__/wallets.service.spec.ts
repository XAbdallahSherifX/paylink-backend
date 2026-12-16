import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { vi } from 'vitest';
import { Role } from '../../../common/enums/role.enum.js';
import type { DrizzleDb, DrizzleTx } from '../../../database/db.types.js';
import type {
  User,
  Wallet,
  WalletTopUp,
} from '../../../database/schema/index.js';
import { AuditService } from '../../audit/audit.service.js';
import {
  AUDIT_ACTION_TYPES,
  AUDIT_ACTOR_ROLES,
  AUDIT_TARGET_ENTITIES,
} from '../../audit/constants/audit.constants.js';
import {
  AccountBlockedException,
  CardDeclinedException,
} from '../exceptions/accounts-wallet.exceptions.js';
import { LedgerEntryRepository } from '../repositories/ledger-entry.repository.js';
import { PlatformLedgerRepository } from '../repositories/platform-ledger.repository.js';
import { UserRepository } from '../repositories/user.repository.js';
import { WalletTopUpRepository } from '../repositories/wallet-topup.repository.js';
import { WalletRepository } from '../repositories/wallet.repository.js';
import { SimulatedCardProcessor } from '../services/simulated-card-processor.service.js';
import { WalletsService } from '../services/wallets.service.js';

const CUSTOMER_ID = '00000000-0000-4000-8000-000000000001';
const AGENT_ID = '00000000-0000-4000-8000-000000000002';
const ADMIN_ID = '00000000-0000-4000-8000-000000000003';
const WALLET_ID = '10000000-0000-4000-8000-000000000001';
const TOPUP_ID = '20000000-0000-4000-8000-000000000001';
const FIXED_NOW = new Date('2026-12-16T12:00:00.000Z');

function makeUser(overrides: Partial<User> = {}): User {
  return {
    userId: CUSTOMER_ID,
    fullName: 'Nadia Hassan',
    phoneNumber: '+201001234567',
    email: 'nadia.hassan@paylink.eg',
    passwordHash: 'argon2id-hash',
    role: Role.Customer,
    verificationLevel: 'Basic',
    isBlocked: false,
    blockedUntil: null,
    createdAt: new Date('2026-12-01T10:00:00.000Z'),
    ...overrides,
  };
}

function makeWallet(overrides: Partial<Wallet> = {}): Wallet {
  return {
    walletId: WALLET_ID,
    userId: CUSTOMER_ID,
    currency: 'EGP',
    availableBalance: '0.00',
    heldBalance: '0.00',
    updatedAt: new Date('2026-12-01T10:00:00.000Z'),
    ...overrides,
  };
}

function createHarness() {
  const tx = { __tx: true } as unknown as DrizzleTx;
  const transaction = vi.fn(
    async <T>(callback: (txArg: DrizzleTx) => Promise<T>): Promise<T> =>
      callback(tx),
  );
  const db = { transaction } as unknown as DrizzleDb;

  const findUserById = vi.fn();
  const findUserForUpdate = vi.fn();
  const findManyUsersForUpdate = vi.fn();
  const userRepository = {
    findById: findUserById,
    findForUpdate: findUserForUpdate,
    findManyForUpdate: findManyUsersForUpdate,
  };

  const findWalletByUserId = vi.fn();
  const findWalletForUpdate = vi.fn();
  const saveWallet = vi.fn();
  const walletRepository = {
    findByUserId: findWalletByUserId,
    findForUpdate: findWalletForUpdate,
    save: saveWallet,
  };

  const computeBalances = vi.fn();
  const appendLedger = vi.fn();
  const findUnifiedHistoryByWalletId = vi.fn();
  const countUnifiedHistoryByWalletId = vi.fn();
  const ledgerEntryRepository = {
    computeBalances,
    append: appendLedger,
    findUnifiedHistoryByWalletId,
    countUnifiedHistoryByWalletId,
  };

  const saveTopUp = vi.fn();
  const walletTopUpRepository = {
    save: saveTopUp,
  };

  const platformLedgerRepository = {
    findAccountByCode: vi.fn(),
    existsByTriggerAndType: vi.fn(),
    computeBalanceByAccountId: vi.fn(),
    append: vi.fn(),
  };

  const logAction = vi.fn().mockResolvedValue({ auditId: 'audit-1' });
  const auditService = { logAction };

  const simulatedCardProcessor = new SimulatedCardProcessor(() => FIXED_NOW);

  const walletsService = new WalletsService(
    db,
    userRepository as unknown as UserRepository,
    walletRepository as unknown as WalletRepository,
    ledgerEntryRepository as unknown as LedgerEntryRepository,
    walletTopUpRepository as unknown as WalletTopUpRepository,
    platformLedgerRepository as unknown as PlatformLedgerRepository,
    simulatedCardProcessor,
    auditService as unknown as AuditService,
  );

  return {
    walletsService,
    tx,
    transaction,
    findUserById,
    findUserForUpdate,
    findManyUsersForUpdate,
    findWalletByUserId,
    findWalletForUpdate,
    saveWallet,
    computeBalances,
    appendLedger,
    findUnifiedHistoryByWalletId,
    countUnifiedHistoryByWalletId,
    saveTopUp,
    logAction,
    simulatedCardProcessor,
  };
}

describe('WalletsService', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('getMyBalance', () => {
    it('computes authoritative balance from ledger entries regardless of stale wallet columns', async () => {
      const { walletsService, findWalletByUserId, computeBalances } =
        createHarness();
      findWalletByUserId.mockResolvedValueOnce(
        makeWallet({ availableBalance: '999.00', heldBalance: '999.00' }),
      );
      computeBalances.mockResolvedValueOnce({
        availableBalance: '1250.5',
        heldBalance: '350.25',
      });

      const res = await walletsService.getMyBalance(CUSTOMER_ID);

      expect(res).toEqual({
        walletId: WALLET_ID,
        currency: 'EGP',
        availableBalance: '1250.50',
        heldBalance: '350.25',
      });
      expect(computeBalances).toHaveBeenCalledWith(WALLET_ID);
    });

    it('throws NotFoundException when wallet does not exist', async () => {
      const { walletsService, findWalletByUserId, computeBalances } =
        createHarness();
      findWalletByUserId.mockResolvedValueOnce(null);

      await expect(walletsService.getMyBalance(CUSTOMER_ID)).rejects.toThrow(
        NotFoundException,
      );
      expect(computeBalances).not.toHaveBeenCalled();
    });
  });

  describe('getMyTransactions', () => {
    it('returns empty items array and zero pagination metadata when wallet has no history', async () => {
      const {
        walletsService,
        findWalletByUserId,
        findUnifiedHistoryByWalletId,
        countUnifiedHistoryByWalletId,
      } = createHarness();
      findWalletByUserId.mockResolvedValueOnce(makeWallet());
      findUnifiedHistoryByWalletId.mockResolvedValueOnce([]);
      countUnifiedHistoryByWalletId.mockResolvedValueOnce(0);

      const res = await walletsService.getMyTransactions(CUSTOMER_ID, {
        page: 1,
        pageSize: 20,
      });

      expect(res).toEqual({
        walletId: WALLET_ID,
        currency: 'EGP',
        items: [],
        pagination: {
          page: 1,
          pageSize: 20,
          totalItems: 0,
          totalPages: 0,
          hasNextPage: false,
          hasPreviousPage: false,
        },
      });
    });

    it('maps ledger entries and zero-ledger rejected payments with ISO-8601 UTC dates and pagination metadata', async () => {
      const {
        walletsService,
        findWalletByUserId,
        findUnifiedHistoryByWalletId,
        countUnifiedHistoryByWalletId,
      } = createHarness();
      findWalletByUserId.mockResolvedValueOnce(makeWallet());
      findUnifiedHistoryByWalletId.mockResolvedValueOnce([
        {
          recordType: 'RejectedPayment',
          entryId: null,
          triggerId: '30000000-0000-4000-8000-000000000002',
          referenceCode: 'PAY-REJ-1',
          transactionType: 'Payment',
          ledgerAmount: null,
          billerName: 'ElectroCo',
          billAmount: '400.00',
          serviceFee: '5.00',
          totalAmount: '405.00',
          status: 'Rejected',
          failureReason: 'Daily limit exceeded',
          sourceType: null,
          createdAt: new Date('2026-12-16T11:30:00.000Z'),
        },
        {
          recordType: 'LedgerEntry',
          entryId: '40000000-0000-4000-8000-000000000001',
          triggerId: TOPUP_ID,
          referenceCode: 'TOP-CARD-1',
          transactionType: 'TopUp',
          ledgerAmount: '500.00',
          billerName: null,
          billAmount: null,
          serviceFee: null,
          totalAmount: '500.00',
          status: 'Completed',
          failureReason: null,
          sourceType: 'SimulatedCard',
          createdAt: new Date('2026-12-16T10:00:00.000Z'),
        },
      ]);
      countUnifiedHistoryByWalletId.mockResolvedValueOnce(5);

      const res = await walletsService.getMyTransactions(AGENT_ID, {
        page: 2,
        pageSize: 2,
      });

      expect(findUnifiedHistoryByWalletId).toHaveBeenCalledWith(
        WALLET_ID,
        AGENT_ID,
        2,
        2,
      );
      expect(countUnifiedHistoryByWalletId).toHaveBeenCalledWith(
        WALLET_ID,
        AGENT_ID,
      );
      expect(res.pagination).toEqual({
        page: 2,
        pageSize: 2,
        totalItems: 5,
        totalPages: 3,
        hasNextPage: true,
        hasPreviousPage: true,
      });
      expect(res.items[0]?.createdAt).toBe('2026-12-16T11:30:00.000Z');
      expect(res.items[0]?.ledgerAmount).toBeNull();
      expect(res.items[1]?.ledgerAmount).toBe('500.00');
    });

    it('throws NotFoundException when wallet is missing', async () => {
      const { walletsService, findWalletByUserId } = createHarness();
      findWalletByUserId.mockResolvedValueOnce(null);

      await expect(
        walletsService.getMyTransactions(CUSTOMER_ID, { page: 1, pageSize: 20 }),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('topUpByCard', () => {
    const validCardDto = {
      amount: '500.50',
      cardNumber: '4242424242424242',
      expiryMonth: 12,
      expiryYear: 2028,
      cvv: '123',
    };

    it('authorizes in memory, locks user & wallet, creates Completed top-up + TopUp ledger + wallet sync + audit with cardLast4 only', async () => {
      const {
        walletsService,
        tx,
        findUserById,
        findUserForUpdate,
        findWalletByUserId,
        findWalletForUpdate,
        computeBalances,
        saveTopUp,
        appendLedger,
        saveWallet,
        logAction,
      } = createHarness();

      const customer = makeUser();
      const wallet = makeWallet();
      const savedTopUp: WalletTopUp = {
        topupId: TOPUP_ID,
        walletId: WALLET_ID,
        sourceType: 'SimulatedCard',
        amount: '500.50',
        status: 'Completed',
        externalReference: 'SIM-APR-MOCK',
        createdAt: FIXED_NOW,
      };

      findUserById.mockResolvedValueOnce(customer);
      findUserForUpdate.mockResolvedValueOnce(customer);
      findWalletByUserId.mockResolvedValueOnce(wallet);
      findWalletForUpdate.mockResolvedValueOnce(wallet);
      computeBalances
        .mockResolvedValueOnce({
          availableBalance: '100.00',
          heldBalance: '25.00',
        })
        .mockResolvedValueOnce({
          availableBalance: '600.50',
          heldBalance: '25.00',
        });
      saveTopUp.mockResolvedValueOnce(savedTopUp);
      appendLedger.mockResolvedValueOnce({});
      saveWallet.mockResolvedValueOnce({
        ...wallet,
        availableBalance: '600.50',
        heldBalance: '25.00',
      });

      const res = await walletsService.topUpByCard(
        CUSTOMER_ID,
        validCardDto,
        FIXED_NOW,
      );

      expect(findUserForUpdate).toHaveBeenCalledWith(CUSTOMER_ID, tx);
      expect(findWalletForUpdate).toHaveBeenCalledWith(WALLET_ID, tx);
      expect(appendLedger).toHaveBeenCalledWith(
        expect.objectContaining({
          walletId: WALLET_ID,
          triggerId: TOPUP_ID,
          entryType: 'TopUp',
          amount: '500.50',
        }),
        tx,
      );
      expect(saveWallet).toHaveBeenCalledWith(
        expect.objectContaining({
          availableBalance: '600.50',
          heldBalance: '25.00',
        }),
        tx,
      );
      expect(logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          actorRole: AUDIT_ACTOR_ROLES.Customer,
          actorId: CUSTOMER_ID,
          actionType: AUDIT_ACTION_TYPES.MoneyMovement,
          targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
          targetId: WALLET_ID,
          oldValue: { availableBalance: '100.00', heldBalance: '25.00' },
          newValue: expect.objectContaining({
            availableBalance: '600.50',
            heldBalance: '25.00',
            cardLast4: '4242',
            fee: '0.00',
            commission: '0.00',
          }),
        }),
        tx,
      );

      const serializedAudit = JSON.stringify(logAction.mock.calls[0]?.[0]);
      expect(serializedAudit).not.toContain('4242424242424242');
      expect(serializedAudit).not.toContain('"123"');
      expect(res.availableBalance).toBe('600.50');
      expect(res.cardLast4).toBe('4242');
      expect(res.fee).toBe('0.00');
      expect(res.commission).toBe('0.00');
      expect(JSON.stringify(res)).not.toContain('4242424242424242');
    });

    it('commits Failed WalletTopUp inside tx before throwing CardDeclinedException (422) and appends zero ledger entries', async () => {
      const {
        walletsService,
        tx,
        transaction,
        findUserById,
        findUserForUpdate,
        findWalletByUserId,
        findWalletForUpdate,
        saveTopUp,
        appendLedger,
        saveWallet,
        logAction,
      } = createHarness();

      const customer = makeUser();
      const wallet = makeWallet();
      findUserById.mockResolvedValueOnce(customer);
      findUserForUpdate.mockResolvedValueOnce(customer);
      findWalletByUserId.mockResolvedValueOnce(wallet);
      findWalletForUpdate.mockResolvedValueOnce(wallet);
      saveTopUp.mockResolvedValueOnce({
        topupId: TOPUP_ID,
        walletId: WALLET_ID,
        sourceType: 'SimulatedCard',
        amount: '500.50',
        status: 'Failed',
        externalReference: 'SIM-DEC-1',
        createdAt: FIXED_NOW,
      });

      await expect(
        walletsService.topUpByCard(
          CUSTOMER_ID,
          { ...validCardDto, cardNumber: '4000000000009995' },
          FIXED_NOW,
        ),
      ).rejects.toThrow(CardDeclinedException);

      // Ensure transaction callback resolved normally (committed) instead of throwing inside tx
      expect(transaction).toHaveBeenCalledTimes(1);
      await expect(transaction.mock.results[0]?.value).resolves.toBeUndefined();
      expect(saveTopUp).toHaveBeenCalledWith(
        expect.objectContaining({
          walletId: WALLET_ID,
          sourceType: 'SimulatedCard',
          amount: '500.50',
          status: 'Failed',
        }),
        tx,
      );
      expect(appendLedger).not.toHaveBeenCalled();
      expect(saveWallet).not.toHaveBeenCalled();
      expect(logAction).not.toHaveBeenCalled();
    });

    it('rejects blocked Customer both before tx and when blocked between card auth and FOR UPDATE lock', async () => {
      const {
        walletsService,
        findUserById,
        findUserForUpdate,
        transaction,
        saveTopUp,
      } = createHarness();

      findUserById.mockResolvedValueOnce(makeUser({ isBlocked: true }));
      await expect(
        walletsService.topUpByCard(CUSTOMER_ID, validCardDto, FIXED_NOW),
      ).rejects.toThrow(AccountBlockedException);
      expect(transaction).not.toHaveBeenCalled();

      // Now simulate Support blocking the user concurrently after pre-check / card auth
      findUserById.mockResolvedValueOnce(makeUser({ isBlocked: false }));
      findUserForUpdate.mockResolvedValueOnce(
        makeUser({
          isBlocked: false,
          blockedUntil: new Date(FIXED_NOW.getTime() + 60_000),
        }),
      );
      await expect(
        walletsService.topUpByCard(CUSTOMER_ID, validCardDto, FIXED_NOW),
      ).rejects.toThrow(AccountBlockedException);
      expect(saveTopUp).not.toHaveBeenCalled();
    });

    it('rejects missing/non-Customer actors, invalid amount, and propagates audit failures', async () => {
      const {
        walletsService,
        findUserById,
        findUserForUpdate,
        findWalletByUserId,
        findWalletForUpdate,
        computeBalances,
        saveTopUp,
        appendLedger,
        saveWallet,
        logAction,
      } = createHarness();

      await expect(
        walletsService.topUpByCard(
          CUSTOMER_ID,
          { ...validCardDto, amount: '0.00' },
          FIXED_NOW,
        ),
      ).rejects.toThrow(BadRequestException);

      findUserById.mockResolvedValueOnce(null);
      await expect(
        walletsService.topUpByCard(CUSTOMER_ID, validCardDto, FIXED_NOW),
      ).rejects.toThrow(UnauthorizedException);

      findUserById.mockResolvedValueOnce(makeUser({ role: Role.Agent }));
      await expect(
        walletsService.topUpByCard(CUSTOMER_ID, validCardDto, FIXED_NOW),
      ).rejects.toThrow(ForbiddenException);

      // Audit failure bubbles up so tx rolls back
      const customer = makeUser();
      const wallet = makeWallet();
      findUserById.mockResolvedValueOnce(customer);
      findUserForUpdate.mockResolvedValueOnce(customer);
      findWalletByUserId.mockResolvedValueOnce(wallet);
      findWalletForUpdate.mockResolvedValueOnce(wallet);
      computeBalances
        .mockResolvedValueOnce({ availableBalance: '0.00', heldBalance: '0.00' })
        .mockResolvedValueOnce({
          availableBalance: '500.50',
          heldBalance: '0.00',
        });
      saveTopUp.mockResolvedValueOnce({
        topupId: TOPUP_ID,
        walletId: WALLET_ID,
        sourceType: 'SimulatedCard',
        amount: '500.50',
        status: 'Completed',
        externalReference: 'SIM-APR-1',
        createdAt: FIXED_NOW,
      });
      appendLedger.mockResolvedValueOnce({});
      saveWallet.mockResolvedValueOnce(wallet);
      logAction.mockRejectedValueOnce(new Error('audit write failed'));

      await expect(
        walletsService.topUpByCard(CUSTOMER_ID, validCardDto, FIXED_NOW),
      ).rejects.toThrow('audit write failed');
    });
  });

  describe('topUpByAgentCash', () => {
    const validCashDto = {
      targetUserId: CUSTOMER_ID,
      amount: '750.00',
      externalReference: 'POS-TERM-99',
    };

    it('locks Agent + Customer via findManyForUpdate, credits Customer wallet, and logs both Agent and Customer IDs with zero fee/commission', async () => {
      const {
        walletsService,
        tx,
        findManyUsersForUpdate,
        findWalletByUserId,
        findWalletForUpdate,
        computeBalances,
        saveTopUp,
        appendLedger,
        saveWallet,
        logAction,
      } = createHarness();

      const agent = makeUser({ userId: AGENT_ID, role: Role.Agent });
      const customer = makeUser({ userId: CUSTOMER_ID, role: Role.Customer });
      const wallet = makeWallet();

      findManyUsersForUpdate.mockResolvedValueOnce([customer, agent]);
      findWalletByUserId.mockResolvedValueOnce(wallet);
      findWalletForUpdate.mockResolvedValueOnce(wallet);
      computeBalances
        .mockResolvedValueOnce({ availableBalance: '50.00', heldBalance: '0.00' })
        .mockResolvedValueOnce({
          availableBalance: '800.00',
          heldBalance: '0.00',
        });
      saveTopUp.mockResolvedValueOnce({
        topupId: TOPUP_ID,
        walletId: WALLET_ID,
        sourceType: 'AgentCash',
        amount: '750.00',
        status: 'Completed',
        externalReference: 'POS-TERM-99',
        createdAt: FIXED_NOW,
      });
      appendLedger.mockResolvedValueOnce({});
      saveWallet.mockResolvedValueOnce({
        ...wallet,
        availableBalance: '800.00',
      });

      const res = await walletsService.topUpByAgentCash(
        AGENT_ID,
        validCashDto,
        FIXED_NOW,
      );

      expect(findManyUsersForUpdate).toHaveBeenCalledWith(
        [AGENT_ID, CUSTOMER_ID],
        tx,
      );
      expect(logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          actorRole: AUDIT_ACTOR_ROLES.Agent,
          actorId: AGENT_ID,
          actionType: AUDIT_ACTION_TYPES.MoneyMovement,
          targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
          targetId: WALLET_ID,
          oldValue: { availableBalance: '50.00', heldBalance: '0.00' },
          newValue: expect.objectContaining({
            availableBalance: '800.00',
            heldBalance: '0.00',
            sourceType: 'AgentCash',
            agentId: AGENT_ID,
            customerId: CUSTOMER_ID,
            fee: '0.00',
            commission: '0.00',
          }),
        }),
        tx,
      );
      expect(res.agentId).toBe(AGENT_ID);
      expect(res.customerId).toBe(CUSTOMER_ID);
      expect(res.availableBalance).toBe('800.00');
      expect(res.fee).toBe('0.00');
      expect(res.commission).toBe('0.00');
    });

    it('rejects missing/non-Agent actor, missing/non-Customer target, and blocked Agent or blocked Customer', async () => {
      const { walletsService, findManyUsersForUpdate, saveTopUp } =
        createHarness();
      const agent = makeUser({ userId: AGENT_ID, role: Role.Agent });
      const customer = makeUser({ userId: CUSTOMER_ID, role: Role.Customer });

      findManyUsersForUpdate.mockResolvedValueOnce([customer]);
      await expect(
        walletsService.topUpByAgentCash(AGENT_ID, validCashDto, FIXED_NOW),
      ).rejects.toThrow(UnauthorizedException);

      findManyUsersForUpdate.mockResolvedValueOnce([
        makeUser({ userId: AGENT_ID, role: Role.Customer }),
        customer,
      ]);
      await expect(
        walletsService.topUpByAgentCash(AGENT_ID, validCashDto, FIXED_NOW),
      ).rejects.toThrow(ForbiddenException);

      findManyUsersForUpdate.mockResolvedValueOnce([
        makeUser({ userId: AGENT_ID, role: Role.Agent, isBlocked: true }),
        customer,
      ]);
      await expect(
        walletsService.topUpByAgentCash(AGENT_ID, validCashDto, FIXED_NOW),
      ).rejects.toThrow(AccountBlockedException);

      findManyUsersForUpdate.mockResolvedValueOnce([agent]);
      await expect(
        walletsService.topUpByAgentCash(AGENT_ID, validCashDto, FIXED_NOW),
      ).rejects.toThrow(NotFoundException);

      findManyUsersForUpdate.mockResolvedValueOnce([
        agent,
        makeUser({ userId: ADMIN_ID, role: Role.Admin }),
      ]);
      await expect(
        walletsService.topUpByAgentCash(
          AGENT_ID,
          { ...validCashDto, targetUserId: ADMIN_ID },
          FIXED_NOW,
        ),
      ).rejects.toThrow(BadRequestException);

      findManyUsersForUpdate.mockResolvedValueOnce([
        agent,
        makeUser({
          userId: CUSTOMER_ID,
          role: Role.Customer,
          blockedUntil: new Date(FIXED_NOW.getTime() + 60_000),
        }),
      ]);
      await expect(
        walletsService.topUpByAgentCash(AGENT_ID, validCashDto, FIXED_NOW),
      ).rejects.toThrow(AccountBlockedException);

      expect(saveTopUp).not.toHaveBeenCalled();
    });
  });
});
