import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import argon2 from 'argon2';
import { vi } from 'vitest';
import { Role } from '../../../common/enums/role.enum.js';
import type { DrizzleDb, DrizzleTx } from '../../../database/db.types.js';
import type { User, Wallet } from '../../../database/schema/index.js';
import { AuditService } from '../../audit/audit.service.js';
import {
  AUDIT_ACTION_TYPES,
  AUDIT_ACTOR_ROLES,
  AUDIT_TARGET_ENTITIES,
} from '../../audit/constants/audit.constants.js';
import { AccountBlockedException } from '../exceptions/accounts-wallet.exceptions.js';
import { UserRepository } from '../repositories/user.repository.js';
import { WalletRepository } from '../repositories/wallet.repository.js';
import { UsersService } from '../services/users.service.js';
import { AccountLimitsService } from '../utils/account-limits.util.js';

const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const SUPPORT_ID = '00000000-0000-4000-8000-000000000002';
const CUSTOMER_ID = '00000000-0000-4000-8000-000000000003';
const AGENT_ID = '00000000-0000-4000-8000-000000000004';
const WALLET_ID = '10000000-0000-4000-8000-000000000001';
const FIXED_NOW = new Date('2026-12-16T12:00:00.000Z');

function makeUser(overrides: Partial<User> = {}): User {
  return {
    userId: CUSTOMER_ID,
    fullName: 'Nadia Hassan',
    phoneNumber: '+201001234567',
    email: 'nadia.hassan@paylink.eg',
    passwordHash:
      '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$RdescudvJCsgt3ub+b+dWRWJTmaaJObG',
    role: Role.Customer,
    verificationLevel: 'Basic',
    isBlocked: false,
    blockedUntil: null,
    createdAt: new Date('2026-12-16T10:00:00.000Z'),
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
    updatedAt: new Date('2026-12-16T10:00:00.000Z'),
    ...overrides,
  };
}

function createServiceHarness() {
  const tx = { __tx: true } as unknown as DrizzleTx;
  const transaction = vi.fn(
    async <T>(callback: (txArg: DrizzleTx) => Promise<T>): Promise<T> =>
      callback(tx),
  );
  const db = { transaction } as unknown as DrizzleDb;

  const findByEmailOrPhone = vi.fn();
  const findManyForUpdate = vi.fn();
  const saveUser = vi.fn();
  const userRepository = {
    findByEmailOrPhone,
    findManyForUpdate,
    save: saveUser,
  };

  const saveWallet = vi.fn();
  const walletRepository = {
    save: saveWallet,
  };

  const logAction = vi.fn().mockResolvedValue({ auditId: 'audit-1' });
  const auditService = { logAction };

  const accountLimitsService = new AccountLimitsService();

  const usersService = new UsersService(
    db,
    userRepository as unknown as UserRepository,
    walletRepository as unknown as WalletRepository,
    accountLimitsService,
    auditService as unknown as AuditService,
  );

  return {
    usersService,
    tx,
    transaction,
    findByEmailOrPhone,
    findManyForUpdate,
    saveUser,
    saveWallet,
    logAction,
  };
}

describe('UsersService', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('register', () => {
    it('hashes password with Argon2id before transaction, provisions user + wallet, logs audit, and returns sanitized response', async () => {
      const {
        usersService,
        tx,
        transaction,
        findByEmailOrPhone,
        saveUser,
        saveWallet,
        logAction,
      } = createServiceHarness();

      const callOrder: string[] = [];
      const hashSpy = vi
        .spyOn(argon2, 'hash')
        .mockImplementation(async () => {
          callOrder.push('argon2.hash');
          return '$argon2id$v=19$m=65536,t=3,p=4$mock$hash';
        });

      transaction.mockImplementationOnce(async (callback) => {
        callOrder.push('db.transaction');
        return callback(tx);
      });

      const createdUser = makeUser({
        fullName: 'Sara Mahmoud',
        email: 'sara.mahmoud@paylink.eg',
        phoneNumber: '+201012345678',
        passwordHash: '$argon2id$v=19$m=65536,t=3,p=4$mock$hash',
      });
      const createdWallet = makeWallet({ userId: createdUser.userId });

      findByEmailOrPhone.mockResolvedValueOnce(null);
      saveUser.mockResolvedValueOnce(createdUser);
      saveWallet.mockResolvedValueOnce(createdWallet);

      const result = await usersService.register({
        fullName: '  Sara Mahmoud  ',
        phoneNumber: ' +201012345678 ',
        email: '  Sara.Mahmoud@PayLink.EG ',
        password: 'StrongPassword1',
      });

      expect(callOrder).toEqual(['argon2.hash', 'db.transaction']);
      expect(hashSpy).toHaveBeenCalledWith('StrongPassword1', {
        type: argon2.argon2id,
      });

      expect(findByEmailOrPhone).toHaveBeenCalledWith(
        'sara.mahmoud@paylink.eg',
        '+201012345678',
        tx,
      );
      expect(saveUser).toHaveBeenCalledWith(
        {
          fullName: 'Sara Mahmoud',
          phoneNumber: '+201012345678',
          email: 'sara.mahmoud@paylink.eg',
          passwordHash: '$argon2id$v=19$m=65536,t=3,p=4$mock$hash',
          role: Role.Customer,
          verificationLevel: 'Basic',
          isBlocked: false,
          blockedUntil: null,
        },
        tx,
      );
      expect(saveWallet).toHaveBeenCalledWith(
        {
          userId: createdUser.userId,
          currency: 'EGP',
          availableBalance: '0.00',
          heldBalance: '0.00',
        },
        tx,
      );

      expect(logAction).toHaveBeenCalledTimes(1);
      expect(logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          actorRole: AUDIT_ACTOR_ROLES.Customer,
          actorId: createdUser.userId,
          actionType: AUDIT_ACTION_TYPES.AccountCreation,
          targetEntity: AUDIT_TARGET_ENTITIES.User,
          targetId: createdUser.userId,
          oldValue: null,
          newValue: expect.objectContaining({
            userId: createdUser.userId,
            email: createdUser.email,
            phoneNumber: createdUser.phoneNumber,
            role: Role.Customer,
            verificationLevel: 'Basic',
            walletId: createdWallet.walletId,
            currency: 'EGP',
            dailyPaymentLimit: '5000.00',
          }),
        }),
        tx,
      );

      const serializedAudit = JSON.stringify(logAction.mock.calls[0]?.[0]);
      expect(serializedAudit).not.toContain('StrongPassword1');
      expect(serializedAudit).not.toContain('passwordHash');

      expect(result).toEqual({
        user: {
          userId: createdUser.userId,
          fullName: createdUser.fullName,
          email: createdUser.email,
          phoneNumber: createdUser.phoneNumber,
          role: Role.Customer,
          verificationLevel: 'Basic',
          isBlocked: false,
          blockedUntil: null,
          createdAt: createdUser.createdAt,
        },
        wallet: {
          walletId: createdWallet.walletId,
          currency: 'EGP',
          availableBalance: '0.00',
          heldBalance: '0.00',
        },
        dailyPaymentLimit: '5000.00',
      });
      expect('passwordHash' in result.user).toBe(false);
    });

    it('throws ConflictException when duplicate email or phone is found by pre-check', async () => {
      const { usersService, findByEmailOrPhone, saveUser, saveWallet, logAction } =
        createServiceHarness();
      vi.spyOn(argon2, 'hash').mockResolvedValueOnce('$argon2id$mock');
      findByEmailOrPhone.mockResolvedValueOnce(makeUser());

      await expect(
        usersService.register({
          fullName: 'Duplicate User',
          phoneNumber: '+201001234567',
          email: 'NADIA.HASSAN@PAYLINK.EG',
          password: 'StrongPassword1',
        }),
      ).rejects.toThrow(ConflictException);

      expect(saveUser).not.toHaveBeenCalled();
      expect(saveWallet).not.toHaveBeenCalled();
      expect(logAction).not.toHaveBeenCalled();
    });

    it.each([
      { code: '23505', constraint: 'users_email_lower_uidx' },
      {
        message: 'Failed query',
        cause: { code: '23505', constraint: 'users_phone_number_unique' },
      },
      {
        cause: {
          cause: { code: '23505', constraint: 'users_email_unique' },
        },
      },
      { code: '23505' },
    ])(
      'maps PostgreSQL unique violation 23505 (%j) to ConflictException',
      async (dbError) => {
        const { usersService, findByEmailOrPhone, saveUser } =
          createServiceHarness();
        vi.spyOn(argon2, 'hash').mockResolvedValueOnce('$argon2id$mock');
        findByEmailOrPhone.mockResolvedValueOnce(null);
        saveUser.mockRejectedValueOnce(dbError);

        await expect(
          usersService.register({
            fullName: 'Race User',
            phoneNumber: '+201009998877',
            email: 'race@paylink.eg',
            password: 'StrongPassword1',
          }),
        ).rejects.toThrow(ConflictException);
      },
    );

    it('propagates wallet creation failure so the surrounding transaction rolls back', async () => {
      const { usersService, findByEmailOrPhone, saveUser, saveWallet, logAction } =
        createServiceHarness();
      vi.spyOn(argon2, 'hash').mockResolvedValueOnce('$argon2id$mock');
      findByEmailOrPhone.mockResolvedValueOnce(null);
      saveUser.mockResolvedValueOnce(makeUser());
      saveWallet.mockRejectedValueOnce(new Error('wallet insert failed'));

      await expect(
        usersService.register({
          fullName: 'Rollback User',
          phoneNumber: '+201009998877',
          email: 'rollback@paylink.eg',
          password: 'StrongPassword1',
        }),
      ).rejects.toThrow('wallet insert failed');

      expect(logAction).not.toHaveBeenCalled();
    });

    it('propagates audit failure so the surrounding transaction rolls back', async () => {
      const { usersService, findByEmailOrPhone, saveUser, saveWallet, logAction } =
        createServiceHarness();
      vi.spyOn(argon2, 'hash').mockResolvedValueOnce('$argon2id$mock');
      findByEmailOrPhone.mockResolvedValueOnce(null);
      saveUser.mockResolvedValueOnce(makeUser());
      saveWallet.mockResolvedValueOnce(makeWallet());
      logAction.mockRejectedValueOnce(new Error('audit insert failed'));

      await expect(
        usersService.register({
          fullName: 'Audit Rollback User',
          phoneNumber: '+201009998877',
          email: 'audit.rollback@paylink.eg',
          password: 'StrongPassword1',
        }),
      ).rejects.toThrow('audit insert failed');
    });
  });

  describe('upgradeToVerified', () => {
    it('locks actor and target, upgrades Basic Customer to Verified, writes audit log, and returns 30000.00 limit', async () => {
      const { usersService, tx, findManyForUpdate, saveUser, logAction } =
        createServiceHarness();
      const admin = makeUser({ userId: ADMIN_ID, role: Role.Admin });
      const customer = makeUser({
        userId: CUSTOMER_ID,
        role: Role.Customer,
        verificationLevel: 'Basic',
      });
      const verifiedCustomer = { ...customer, verificationLevel: 'Verified' as const };

      findManyForUpdate.mockResolvedValueOnce([admin, customer]);
      saveUser.mockResolvedValueOnce(verifiedCustomer);

      const result = await usersService.upgradeToVerified(
        ADMIN_ID,
        CUSTOMER_ID,
        '  National ID KYC passed  ',
        FIXED_NOW,
      );

      expect(findManyForUpdate).toHaveBeenCalledWith(
        [ADMIN_ID, CUSTOMER_ID],
        tx,
      );
      expect(saveUser).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: CUSTOMER_ID,
          verificationLevel: 'Verified',
        }),
        tx,
      );
      expect(logAction).toHaveBeenCalledWith(
        {
          actorRole: AUDIT_ACTOR_ROLES.Admin,
          actorId: ADMIN_ID,
          actionType: AUDIT_ACTION_TYPES.VerificationUpgrade,
          targetEntity: AUDIT_TARGET_ENTITIES.User,
          targetId: CUSTOMER_ID,
          reason: 'National ID KYC passed',
          oldValue: {
            verificationLevel: 'Basic',
            dailyPaymentLimit: '5000.00',
          },
          newValue: {
            verificationLevel: 'Verified',
            dailyPaymentLimit: '30000.00',
          },
        },
        tx,
      );
      expect(result.dailyPaymentLimit).toBe('30000.00');
      expect(result.user.verificationLevel).toBe('Verified');
      expect('passwordHash' in result.user).toBe(false);
    });

    it('rejects missing, non-Admin, or blocked live Admin actors', async () => {
      const { usersService, findManyForUpdate, saveUser } =
        createServiceHarness();
      const customer = makeUser({ userId: CUSTOMER_ID });

      findManyForUpdate.mockResolvedValueOnce([customer]);
      await expect(
        usersService.upgradeToVerified(
          ADMIN_ID,
          CUSTOMER_ID,
          'KYC ok',
          FIXED_NOW,
        ),
      ).rejects.toThrow(UnauthorizedException);

      findManyForUpdate.mockResolvedValueOnce([
        makeUser({ userId: ADMIN_ID, role: Role.Support }),
        customer,
      ]);
      await expect(
        usersService.upgradeToVerified(
          ADMIN_ID,
          CUSTOMER_ID,
          'KYC ok',
          FIXED_NOW,
        ),
      ).rejects.toThrow(ForbiddenException);

      findManyForUpdate.mockResolvedValueOnce([
        makeUser({
          userId: ADMIN_ID,
          role: Role.Admin,
          isBlocked: true,
          blockedUntil: null,
        }),
        customer,
      ]);
      await expect(
        usersService.upgradeToVerified(
          ADMIN_ID,
          CUSTOMER_ID,
          'KYC ok',
          FIXED_NOW,
        ),
      ).rejects.toThrow(AccountBlockedException);

      expect(saveUser).not.toHaveBeenCalled();
    });

    it('returns 404 for missing target and 409 for already Verified, non-Customer, manually blocked, or velocity-blocked targets', async () => {
      const { usersService, findManyForUpdate, saveUser } =
        createServiceHarness();
      const admin = makeUser({ userId: ADMIN_ID, role: Role.Admin });

      // Missing target
      findManyForUpdate.mockResolvedValueOnce([admin]);
      await expect(
        usersService.upgradeToVerified(
          ADMIN_ID,
          CUSTOMER_ID,
          'KYC ok',
          FIXED_NOW,
        ),
      ).rejects.toThrow(NotFoundException);

      // Non-Customer target
      findManyForUpdate.mockResolvedValueOnce([
        admin,
        makeUser({ userId: AGENT_ID, role: Role.Agent }),
      ]);
      await expect(
        usersService.upgradeToVerified(
          ADMIN_ID,
          AGENT_ID,
          'KYC ok',
          FIXED_NOW,
        ),
      ).rejects.toThrow(ConflictException);

      // Already Verified
      findManyForUpdate.mockResolvedValueOnce([
        admin,
        makeUser({ userId: CUSTOMER_ID, verificationLevel: 'Verified' }),
      ]);
      await expect(
        usersService.upgradeToVerified(
          ADMIN_ID,
          CUSTOMER_ID,
          'KYC ok',
          FIXED_NOW,
        ),
      ).rejects.toThrow(ConflictException);

      // Manually blocked Customer
      findManyForUpdate.mockResolvedValueOnce([
        admin,
        makeUser({
          userId: CUSTOMER_ID,
          isBlocked: true,
          blockedUntil: null,
        }),
      ]);
      await expect(
        usersService.upgradeToVerified(
          ADMIN_ID,
          CUSTOMER_ID,
          'KYC ok',
          FIXED_NOW,
        ),
      ).rejects.toThrow(ConflictException);

      // Active velocity-blocked Customer
      findManyForUpdate.mockResolvedValueOnce([
        admin,
        makeUser({
          userId: CUSTOMER_ID,
          isBlocked: false,
          blockedUntil: new Date(FIXED_NOW.getTime() + 60_000),
        }),
      ]);
      await expect(
        usersService.upgradeToVerified(
          ADMIN_ID,
          CUSTOMER_ID,
          'KYC ok',
          FIXED_NOW,
        ),
      ).rejects.toThrow(ConflictException);

      expect(saveUser).not.toHaveBeenCalled();
    });

    it('allows upgrading a Customer whose velocity block has already expired and normalizes effective block fields', async () => {
      const { usersService, findManyForUpdate, saveUser } =
        createServiceHarness();
      const admin = makeUser({ userId: ADMIN_ID, role: Role.Admin });
      const pastBlockedUntil = new Date(FIXED_NOW.getTime() - 1000);
      const expiredVelocityCustomer = makeUser({
        userId: CUSTOMER_ID,
        isBlocked: true,
        blockedUntil: pastBlockedUntil,
      });

      findManyForUpdate.mockResolvedValueOnce([admin, expiredVelocityCustomer]);
      saveUser.mockResolvedValueOnce({
        ...expiredVelocityCustomer,
        verificationLevel: 'Verified',
      });

      const res = await usersService.upgradeToVerified(
        ADMIN_ID,
        CUSTOMER_ID,
        'Expired velocity ok',
        FIXED_NOW,
      );
      expect(res.user.verificationLevel).toBe('Verified');
      expect(res.user.isBlocked).toBe(false);
      expect(res.user.blockedUntil).toBeNull();
      expect(saveUser).toHaveBeenCalledWith(
        expect.objectContaining({
          isBlocked: true,
          blockedUntil: pastBlockedUntil,
          verificationLevel: 'Verified',
        }),
        expect.anything(),
      );
    });

    it('rejects blank reason with BadRequestException and propagates audit failures', async () => {
      const { usersService, findManyForUpdate, saveUser, logAction, transaction } =
        createServiceHarness();

      await expect(
        usersService.upgradeToVerified(ADMIN_ID, CUSTOMER_ID, '   ', FIXED_NOW),
      ).rejects.toThrow(BadRequestException);
      expect(transaction).not.toHaveBeenCalled();

      findManyForUpdate.mockResolvedValueOnce([
        makeUser({ userId: ADMIN_ID, role: Role.Admin }),
        makeUser({ userId: CUSTOMER_ID }),
      ]);
      saveUser.mockResolvedValueOnce(
        makeUser({ userId: CUSTOMER_ID, verificationLevel: 'Verified' }),
      );
      logAction.mockRejectedValueOnce(new Error('audit write failed'));

      await expect(
        usersService.upgradeToVerified(
          ADMIN_ID,
          CUSTOMER_ID,
          'Valid KYC reason',
          FIXED_NOW,
        ),
      ).rejects.toThrow('audit write failed');
    });
  });

  describe('blockAccount', () => {
    it('blocks an active Customer or Agent and writes AccountBlock audit record', async () => {
      const { usersService, tx, findManyForUpdate, saveUser, logAction } =
        createServiceHarness();
      const support = makeUser({ userId: SUPPORT_ID, role: Role.Support });
      const agent = makeUser({ userId: AGENT_ID, role: Role.Agent });
      const blockedAgent = { ...agent, isBlocked: true, blockedUntil: null };

      findManyForUpdate.mockResolvedValueOnce([support, agent]);
      saveUser.mockResolvedValueOnce(blockedAgent);

      const res = await usersService.blockAccount(
        SUPPORT_ID,
        AGENT_ID,
        'Suspicious cash-in pattern',
        FIXED_NOW,
      );

      expect(res.user.isBlocked).toBe(true);
      expect(res.user.blockedUntil).toBeNull();
      expect(logAction).toHaveBeenCalledWith(
        {
          actorRole: AUDIT_ACTOR_ROLES.Support,
          actorId: SUPPORT_ID,
          actionType: AUDIT_ACTION_TYPES.AccountBlock,
          targetEntity: AUDIT_TARGET_ENTITIES.User,
          targetId: AGENT_ID,
          reason: 'Suspicious cash-in pattern',
          oldValue: {
            isBlocked: false,
            blockedUntil: null,
            blockStatus: 'Active',
          },
          newValue: {
            isBlocked: true,
            blockedUntil: null,
            blockStatus: 'ManuallyBlocked',
            escalatedFromVelocityBlock: false,
          },
        },
        tx,
      );
    });

    it('escalates an active velocity block to a permanent manual block and records escalation in audit', async () => {
      const { usersService, tx, findManyForUpdate, saveUser, logAction } =
        createServiceHarness();
      const support = makeUser({ userId: SUPPORT_ID, role: Role.Support });
      const blockedUntil = new Date(FIXED_NOW.getTime() + 5 * 60_000);
      const velocityBlockedCustomer = makeUser({
        userId: CUSTOMER_ID,
        isBlocked: false,
        blockedUntil,
      });

      findManyForUpdate.mockResolvedValueOnce([support, velocityBlockedCustomer]);
      saveUser.mockResolvedValueOnce({
        ...velocityBlockedCustomer,
        isBlocked: true,
        blockedUntil: null,
      });

      const res = await usersService.blockAccount(
        SUPPORT_ID,
        CUSTOMER_ID,
        'Escalating repeated velocity violations',
        FIXED_NOW,
      );

      expect(res.user.isBlocked).toBe(true);
      expect(res.user.blockedUntil).toBeNull();
      expect(saveUser).toHaveBeenCalledWith(
        expect.objectContaining({
          isBlocked: true,
          blockedUntil: null,
        }),
        tx,
      );
      expect(logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          oldValue: {
            isBlocked: false,
            blockedUntil: blockedUntil.toISOString(),
            blockStatus: 'VelocityBlocked',
          },
          newValue: {
            isBlocked: true,
            blockedUntil: null,
            blockStatus: 'ManuallyBlocked',
            escalatedFromVelocityBlock: true,
          },
        }),
        tx,
      );
    });

    it('treats expired velocity block as Active and transitions it cleanly to ManuallyBlocked', async () => {
      const { usersService, tx, findManyForUpdate, saveUser, logAction } =
        createServiceHarness();
      const support = makeUser({ userId: SUPPORT_ID, role: Role.Support });
      const expiredAt = new Date(FIXED_NOW.getTime() - 1000);
      const customer = makeUser({
        userId: CUSTOMER_ID,
        isBlocked: false,
        blockedUntil: expiredAt,
      });

      findManyForUpdate.mockResolvedValueOnce([support, customer]);
      saveUser.mockResolvedValueOnce({
        ...customer,
        isBlocked: true,
        blockedUntil: null,
      });

      await usersService.blockAccount(
        SUPPORT_ID,
        CUSTOMER_ID,
        'Manual block after investigation',
        FIXED_NOW,
      );

      expect(logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          oldValue: {
            isBlocked: false,
            blockedUntil: expiredAt.toISOString(),
            blockStatus: 'Active',
          },
          newValue: {
            isBlocked: true,
            blockedUntil: null,
            blockStatus: 'ManuallyBlocked',
            escalatedFromVelocityBlock: false,
          },
        }),
        tx,
      );
    });

    it('rejects already manually blocked (409), Admin/Support targets (403), missing target (404), and invalid Support actor (401/403)', async () => {
      const { usersService, findManyForUpdate, saveUser } =
        createServiceHarness();
      const support = makeUser({ userId: SUPPORT_ID, role: Role.Support });

      findManyForUpdate.mockResolvedValueOnce([
        support,
        makeUser({ userId: CUSTOMER_ID, isBlocked: true, blockedUntil: null }),
      ]);
      await expect(
        usersService.blockAccount(
          SUPPORT_ID,
          CUSTOMER_ID,
          'Already blocked',
          FIXED_NOW,
        ),
      ).rejects.toThrow(ConflictException);

      findManyForUpdate.mockResolvedValueOnce([
        support,
        makeUser({ userId: ADMIN_ID, role: Role.Admin }),
      ]);
      await expect(
        usersService.blockAccount(
          SUPPORT_ID,
          ADMIN_ID,
          'Cannot block admin',
          FIXED_NOW,
        ),
      ).rejects.toThrow(ForbiddenException);

      findManyForUpdate.mockResolvedValueOnce([support]);
      await expect(
        usersService.blockAccount(
          SUPPORT_ID,
          CUSTOMER_ID,
          'Missing target',
          FIXED_NOW,
        ),
      ).rejects.toThrow(NotFoundException);

      findManyForUpdate.mockResolvedValueOnce([makeUser({ userId: CUSTOMER_ID })]);
      await expect(
        usersService.blockAccount(
          SUPPORT_ID,
          CUSTOMER_ID,
          'Missing actor',
          FIXED_NOW,
        ),
      ).rejects.toThrow(UnauthorizedException);

      findManyForUpdate.mockResolvedValueOnce([
        makeUser({ userId: SUPPORT_ID, role: Role.Customer }),
        makeUser({ userId: CUSTOMER_ID }),
      ]);
      await expect(
        usersService.blockAccount(
          SUPPORT_ID,
          CUSTOMER_ID,
          'Demoted actor',
          FIXED_NOW,
        ),
      ).rejects.toThrow(ForbiddenException);

      expect(saveUser).not.toHaveBeenCalled();
    });
  });

  describe('unblockAccount', () => {
    it('unblocks both manual blocks and active velocity blocks and writes AccountUnblock audit', async () => {
      const { usersService, tx, findManyForUpdate, saveUser, logAction } =
        createServiceHarness();
      const support = makeUser({ userId: SUPPORT_ID, role: Role.Support });
      const manuallyBlocked = makeUser({
        userId: CUSTOMER_ID,
        isBlocked: true,
        blockedUntil: null,
      });

      findManyForUpdate.mockResolvedValueOnce([support, manuallyBlocked]);
      saveUser.mockResolvedValueOnce({
        ...manuallyBlocked,
        isBlocked: false,
        blockedUntil: null,
      });

      const res1 = await usersService.unblockAccount(
        SUPPORT_ID,
        CUSTOMER_ID,
        'KYC documents verified by support',
        FIXED_NOW,
      );
      expect(res1.user.isBlocked).toBe(false);
      expect(res1.user.blockedUntil).toBeNull();
      expect(logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          actionType: AUDIT_ACTION_TYPES.AccountUnblock,
          oldValue: {
            isBlocked: true,
            blockedUntil: null,
            blockStatus: 'ManuallyBlocked',
          },
          newValue: {
            isBlocked: false,
            blockedUntil: null,
            blockStatus: 'Active',
          },
        }),
        tx,
      );

      const futureVelocity = new Date(FIXED_NOW.getTime() + 180_000);
      const velocityBlockedAgent = makeUser({
        userId: AGENT_ID,
        role: Role.Agent,
        isBlocked: false,
        blockedUntil: futureVelocity,
      });
      findManyForUpdate.mockResolvedValueOnce([support, velocityBlockedAgent]);
      saveUser.mockResolvedValueOnce({
        ...velocityBlockedAgent,
        isBlocked: false,
        blockedUntil: null,
      });

      const res2 = await usersService.unblockAccount(
        SUPPORT_ID,
        AGENT_ID,
        'Velocity override approved',
        FIXED_NOW,
      );
      expect(res2.user.isBlocked).toBe(false);
      expect(res2.user.blockedUntil).toBeNull();
    });

    it('rejects active unblocked accounts and expired velocity blocks with 409 ConflictException', async () => {
      const { usersService, findManyForUpdate, saveUser } =
        createServiceHarness();
      const support = makeUser({ userId: SUPPORT_ID, role: Role.Support });

      findManyForUpdate.mockResolvedValueOnce([
        support,
        makeUser({ userId: CUSTOMER_ID, isBlocked: false, blockedUntil: null }),
      ]);
      await expect(
        usersService.unblockAccount(
          SUPPORT_ID,
          CUSTOMER_ID,
          'Already active',
          FIXED_NOW,
        ),
      ).rejects.toThrow(ConflictException);

      findManyForUpdate.mockResolvedValueOnce([
        support,
        makeUser({
          userId: CUSTOMER_ID,
          isBlocked: false,
          blockedUntil: new Date(FIXED_NOW.getTime() - 1000),
        }),
      ]);
      await expect(
        usersService.unblockAccount(
          SUPPORT_ID,
          CUSTOMER_ID,
          'Expired velocity',
          FIXED_NOW,
        ),
      ).rejects.toThrow(ConflictException);

      expect(saveUser).not.toHaveBeenCalled();
    });

    it('rejects Support targeting Admin/Support (403) and blank reason (400)', async () => {
      const { usersService, findManyForUpdate, transaction } =
        createServiceHarness();

      await expect(
        usersService.unblockAccount(SUPPORT_ID, CUSTOMER_ID, '   ', FIXED_NOW),
      ).rejects.toThrow(BadRequestException);
      expect(transaction).not.toHaveBeenCalled();

      findManyForUpdate.mockResolvedValueOnce([
        makeUser({ userId: SUPPORT_ID, role: Role.Support, isBlocked: true }),
      ]);
      // Support targeting another Support user returns 403
      findManyForUpdate.mockReset();
      findManyForUpdate.mockResolvedValueOnce([
        makeUser({ userId: SUPPORT_ID, role: Role.Support }),
        makeUser({ userId: ADMIN_ID, role: Role.Admin, isBlocked: true }),
      ]);
      await expect(
        usersService.unblockAccount(
          SUPPORT_ID,
          ADMIN_ID,
          'Cannot unblock admin',
          FIXED_NOW,
        ),
      ).rejects.toThrow(ForbiddenException);
    });
  });
});
