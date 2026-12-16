import { randomInt, randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import {
  type INestApplication,
  StandardSchemaValidationPipe,
} from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import argon2 from 'argon2';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { vi } from 'vitest';
import { AppModule } from '../../../app.module.js';
import { Role } from '../../../common/enums/role.enum.js';
import type { DrizzleDb } from '../../../database/db.types.js';
import {
  auditLogs,
  ledgerEntries,
  users,
  wallets,
  type User,
} from '../../../database/schema/index.js';
import { AuditService } from '../../audit/audit.service.js';
import {
  AUDIT_ACTION_TYPES,
  AUDIT_TARGET_ENTITIES,
} from '../../audit/constants/audit.constants.js';
import { UserRepository } from '../repositories/user.repository.js';
import { WalletRepository } from '../repositories/wallet.repository.js';

const SHARED_TEST_PASSWORD = 'Stage3TestPassword!2026';

function nextTestEmail(prefix: string): string {
  return `${prefix}.${randomUUID()}@paylink.eg`.toLowerCase();
}

function nextTestPhone(): string {
  const digits = randomInt(0, 100_000_000).toString().padStart(8, '0');
  return `+2010${digits}`;
}

describe('Stage 3 User Management & Concurrency (e2e)', () => {
  let moduleRef: TestingModule;
  let app: INestApplication;
  let db: DrizzleDb;
  let userRepo: UserRepository;
  let walletRepo: WalletRepository;
  let sharedPasswordHash: string;

  let adminUser: User;
  let supportUser: User;
  let agentUser: User;
  let adminToken: string;
  let supportToken: string;
  let agentToken: string;

  async function seedUserWithWallet(
    overrides: Partial<Omit<User, 'role'>> & { role?: User['role'] | Role } = {},
  ): Promise<{ user: User; walletId: string }> {
    const { role: overrideRole, ...restOverrides } = overrides;
    const user = await userRepo.save({
      userId: randomUUID(),
      fullName: 'Seeded Stage3 User',
      email: nextTestEmail('seed'),
      phoneNumber: nextTestPhone(),
      passwordHash: sharedPasswordHash,
      role: (overrideRole ?? Role.Customer) as User['role'],
      verificationLevel: 'Basic',
      isBlocked: false,
      blockedUntil: null,
      ...restOverrides,
    });
    const wallet = await walletRepo.save({
      walletId: randomUUID(),
      userId: user.userId,
      currency: 'EGP',
      availableBalance: '0.00',
      heldBalance: '0.00',
    });
    return { user, walletId: wallet.walletId };
  }

  async function loginAs(email: string): Promise<string> {
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ identifier: email, password: SHARED_TEST_PASSWORD })
      .expect(200);
    return res.body.accessToken as string;
  }

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new StandardSchemaValidationPipe());
    await app.init();

    db = moduleRef.get<DrizzleDb>(getDrizzleToken());
    userRepo = moduleRef.get(UserRepository);
    walletRepo = moduleRef.get(WalletRepository);
    sharedPasswordHash = await argon2.hash(SHARED_TEST_PASSWORD, {
      type: argon2.argon2id,
    });

    adminUser = (
      await seedUserWithWallet({
        fullName: 'Stage3 Admin',
        role: Role.Admin,
        verificationLevel: 'Verified',
      })
    ).user;
    supportUser = (
      await seedUserWithWallet({
        fullName: 'Stage3 Support',
        role: Role.Support,
        verificationLevel: 'Verified',
      })
    ).user;
    agentUser = (
      await seedUserWithWallet({
        fullName: 'Stage3 Agent',
        role: Role.Agent,
        verificationLevel: 'Verified',
      })
    ).user;

    adminToken = await loginAs(adminUser.email);
    supportToken = await loginAs(supportUser.email);
    agentToken = await loginAs(agentUser.email);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  describe('FR-1 Customer Registration — POST /users/register', () => {
    it('registers Customer with Argon2id hash, atomic EGP wallet, 0 synthetic ledger rows, audit log, and 5000.00 limit', async () => {
      const mixedCaseEmail = `Nadia.Reg.${randomUUID()}@PayLink.EG`;
      const phoneNumber = nextTestPhone();

      const res = await request(app.getHttpServer())
        .post('/users/register')
        .send({
          fullName: '  Nadia Hassan  ',
          phoneNumber,
          email: `  ${mixedCaseEmail} `,
          password: SHARED_TEST_PASSWORD,
        })
        .expect(201);

      expect(res.body.dailyPaymentLimit).toBe('5000.00');
      expect(res.body.user).toEqual({
        userId: expect.any(String),
        fullName: 'Nadia Hassan',
        email: mixedCaseEmail.toLowerCase(),
        phoneNumber,
        role: Role.Customer,
        verificationLevel: 'Basic',
        isBlocked: false,
        blockedUntil: null,
        createdAt: expect.any(String),
      });
      expect(res.body.wallet).toEqual({
        walletId: expect.any(String),
        currency: 'EGP',
        availableBalance: '0.00',
        heldBalance: '0.00',
      });

      const serialized = JSON.stringify(res.body);
      expect(serialized).not.toContain('passwordHash');
      expect(serialized).not.toContain(SHARED_TEST_PASSWORD);

      const userId = res.body.user.userId as string;
      const walletId = res.body.wallet.walletId as string;

      const [dbUser] = await db
        .select()
        .from(users)
        .where(eq(users.userId, userId));
      expect(dbUser).toBeDefined();
      expect(dbUser?.passwordHash.startsWith('$argon2id$')).toBe(true);
      await expect(
        argon2.verify(dbUser!.passwordHash, SHARED_TEST_PASSWORD),
      ).resolves.toBe(true);

      // Registered credentials immediately work with AuthModule login
      await loginAs(mixedCaseEmail);

      const dbWallets = await db
        .select()
        .from(wallets)
        .where(eq(wallets.userId, userId));
      expect(dbWallets).toHaveLength(1);
      expect(dbWallets[0]?.walletId).toBe(walletId);

      const dbLedger = await db
        .select()
        .from(ledgerEntries)
        .where(eq(ledgerEntries.walletId, walletId));
      expect(dbLedger).toHaveLength(0);

      const dbAudits = await db
        .select()
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.targetId, userId),
            eq(auditLogs.actionType, AUDIT_ACTION_TYPES.AccountCreation),
          ),
        );
      expect(dbAudits).toHaveLength(1);
      expect(dbAudits[0]?.actorRole).toBe(Role.Customer);
      expect(dbAudits[0]?.actorId).toBe(userId);
      expect(dbAudits[0]?.targetEntity).toBe(AUDIT_TARGET_ENTITIES.User);
      expect(JSON.stringify(dbAudits[0])).not.toContain(SHARED_TEST_PASSWORD);
      expect(JSON.stringify(dbAudits[0])).not.toContain(dbUser!.passwordHash);

      // Case-insensitive duplicate email -> 409 Conflict
      await request(app.getHttpServer())
        .post('/users/register')
        .send({
          fullName: 'Duplicate Email User',
          phoneNumber: nextTestPhone(),
          email: mixedCaseEmail.toUpperCase(),
          password: SHARED_TEST_PASSWORD,
        })
        .expect(409);

      // Duplicate phone -> 409 Conflict
      await request(app.getHttpServer())
        .post('/users/register')
        .send({
          fullName: 'Duplicate Phone User',
          phoneNumber,
          email: nextTestEmail('dup.phone'),
          password: SHARED_TEST_PASSWORD,
        })
        .expect(409);
    });

    it('returns 400 Bad Request on invalid registration payloads', async () => {
      await request(app.getHttpServer())
        .post('/users/register')
        .send({
          fullName: '   ',
          phoneNumber: '01001234567',
          email: 'invalid-email',
          password: 'weak',
          extra: 'nope',
        })
        .expect(400);
    });

    it('rolls back user + wallet + audit atomically in PostgreSQL when wallet creation or audit logging fails', async () => {
      const failedWalletEmail = nextTestEmail('rollback.wallet');
      const failedWalletPhone = nextTestPhone();
      vi.spyOn(WalletRepository.prototype, 'save').mockRejectedValueOnce(
        new Error('Simulated wallet insert failure'),
      );

      await request(app.getHttpServer())
        .post('/users/register')
        .send({
          fullName: 'Wallet Rollback',
          phoneNumber: failedWalletPhone,
          email: failedWalletEmail,
          password: SHARED_TEST_PASSWORD,
        })
        .expect(500);

      expect(await userRepo.findByEmail(failedWalletEmail)).toBeNull();
      expect(await userRepo.findByPhoneNumber(failedWalletPhone)).toBeNull();

      const failedAuditEmail = nextTestEmail('rollback.audit');
      const failedAuditPhone = nextTestPhone();
      vi.spyOn(AuditService.prototype, 'logAction').mockRejectedValueOnce(
        new Error('Simulated audit failure'),
      );

      await request(app.getHttpServer())
        .post('/users/register')
        .send({
          fullName: 'Audit Rollback',
          phoneNumber: failedAuditPhone,
          email: failedAuditEmail,
          password: SHARED_TEST_PASSWORD,
        })
        .expect(500);

      expect(await userRepo.findByEmail(failedAuditEmail)).toBeNull();
      expect(await userRepo.findByPhoneNumber(failedAuditPhone)).toBeNull();
    });

    it('enforces database-level case-insensitive email uniqueness under concurrent registrations (1 x 201, 1 x 409)', async () => {
      const uid = randomUUID();
      const emailUpper = `Concurrent.Email.${uid}@PayLink.EG`;
      const emailLower = emailUpper.toLowerCase();

      const [resA, resB] = await Promise.all([
        request(app.getHttpServer()).post('/users/register').send({
          fullName: 'Concurrent User A',
          phoneNumber: nextTestPhone(),
          email: emailUpper,
          password: SHARED_TEST_PASSWORD,
        }),
        request(app.getHttpServer()).post('/users/register').send({
          fullName: 'Concurrent User B',
          phoneNumber: nextTestPhone(),
          email: emailLower,
          password: SHARED_TEST_PASSWORD,
        }),
      ]);

      const statuses = [resA.status, resB.status].sort((a, b) => a - b);
      expect(statuses).toEqual([201, 409]);

      const persistedUser = await userRepo.findByEmail(emailLower);
      expect(persistedUser).not.toBeNull();

      const persistedWallets = await db
        .select()
        .from(wallets)
        .where(eq(wallets.userId, persistedUser!.userId));
      expect(persistedWallets).toHaveLength(1);

      const creationAudits = await db
        .select()
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.targetId, persistedUser!.userId),
            eq(auditLogs.actionType, AUDIT_ACTION_TYPES.AccountCreation),
          ),
        );
      expect(creationAudits).toHaveLength(1);
    });
  });

  describe('FR-2 Admin Verification Upgrade — PATCH /users/:id/verify', () => {
    it('upgrades Basic Customer to Verified with audit log + 30000.00 limit, enforces RBAC/404/409/400, and rolls back on audit failure', async () => {
      const { user: customer } = await seedUserWithWallet({
        fullName: 'Basic Customer',
      });
      const customerToken = await loginAs(customer.email);

      await request(app.getHttpServer())
        .patch(`/users/${customer.userId}/verify`)
        .send({ reason: 'KYC approved' })
        .expect(401);

      await request(app.getHttpServer())
        .patch(`/users/${customer.userId}/verify`)
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ reason: 'KYC approved' })
        .expect(403);

      await request(app.getHttpServer())
        .patch(`/users/${customer.userId}/verify`)
        .set('Authorization', `Bearer ${supportToken}`)
        .send({ reason: 'KYC approved' })
        .expect(403);

      await request(app.getHttpServer())
        .patch(`/users/${randomUUID()}/verify`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'Missing target' })
        .expect(404);

      await request(app.getHttpServer())
        .patch(`/users/${customer.userId}/verify`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: '   ' })
        .expect(400);

      // Audit failure rolls back verification update
      vi.spyOn(AuditService.prototype, 'logAction').mockRejectedValueOnce(
        new Error('Audit DB failure'),
      );
      await request(app.getHttpServer())
        .patch(`/users/${customer.userId}/verify`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'Rollback check' })
        .expect(500);
      expect((await userRepo.findById(customer.userId))?.verificationLevel).toBe(
        'Basic',
      );

      // Successful Admin verification upgrade
      const verifyRes = await request(app.getHttpServer())
        .patch(`/users/${customer.userId}/verify`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'National ID verified at branch' })
        .expect(200);

      expect(verifyRes.body.user.verificationLevel).toBe('Verified');
      expect(verifyRes.body.dailyPaymentLimit).toBe('30000.00');
      expect(JSON.stringify(verifyRes.body)).not.toContain('passwordHash');

      const verifyAudits = await db
        .select()
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.targetId, customer.userId),
            eq(auditLogs.actionType, AUDIT_ACTION_TYPES.VerificationUpgrade),
          ),
        );
      expect(verifyAudits).toHaveLength(1);
      expect(verifyAudits[0]?.actorId).toBe(adminUser.userId);
      expect(verifyAudits[0]?.actorRole).toBe(Role.Admin);
      expect(verifyAudits[0]?.oldValue).toEqual({
        verificationLevel: 'Basic',
        dailyPaymentLimit: '5000.00',
      });
      expect(verifyAudits[0]?.newValue).toEqual({
        verificationLevel: 'Verified',
        dailyPaymentLimit: '30000.00',
      });

      // Already Verified -> 409 Conflict
      await request(app.getHttpServer())
        .patch(`/users/${customer.userId}/verify`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'Second upgrade attempt' })
        .expect(409);

      // Blocked Customer cases -> 409 Conflict
      const { user: manualBlockedCustomer } = await seedUserWithWallet({
        isBlocked: true,
        blockedUntil: null,
      });
      await request(app.getHttpServer())
        .patch(`/users/${manualBlockedCustomer.userId}/verify`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'Blocked customer verify attempt' })
        .expect(409);

      const { user: velocityBlockedCustomer } = await seedUserWithWallet({
        isBlocked: false,
        blockedUntil: new Date(Date.now() + 10 * 60_000),
      });
      await request(app.getHttpServer())
        .patch(`/users/${velocityBlockedCustomer.userId}/verify`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'Velocity blocked customer verify attempt' })
        .expect(409);
    });

    it('revalidates Admin role against live database state and serializes concurrent verification attempts', async () => {
      const { user: ephemeralAdmin } = await seedUserWithWallet({
        fullName: 'Demoted Admin',
        role: Role.Admin,
        verificationLevel: 'Verified',
      });
      const ephemeralAdminToken = await loginAs(ephemeralAdmin.email);
      const { user: targetCustomer } = await seedUserWithWallet({});

      // Demote in DB while JWT still carries Role.Admin
      await userRepo.save({ ...ephemeralAdmin, role: Role.Customer });
      await request(app.getHttpServer())
        .patch(`/users/${targetCustomer.userId}/verify`)
        .set('Authorization', `Bearer ${ephemeralAdminToken}`)
        .send({ reason: 'Stale JWT claim test' })
        .expect(403);

      // Concurrent verify calls -> 1 x 200, 1 x 409
      const [resA, resB] = await Promise.all([
        request(app.getHttpServer())
          .patch(`/users/${targetCustomer.userId}/verify`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ reason: 'Concurrent verify A' }),
        request(app.getHttpServer())
          .patch(`/users/${targetCustomer.userId}/verify`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ reason: 'Concurrent verify B' }),
      ]);

      expect([resA.status, resB.status].sort((a, b) => a - b)).toEqual([
        200, 409,
      ]);

      const audits = await db
        .select()
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.targetId, targetCustomer.userId),
            eq(auditLogs.actionType, AUDIT_ACTION_TYPES.VerificationUpgrade),
          ),
        );
      expect(audits).toHaveLength(1);
    });
  });

  describe('FR-21 Support Block & Unblock — PATCH /users/:id/block & /unblock', () => {
    it('supports Customer/Agent blocking, velocity escalation, unblocking, expired velocity behavior, RBAC, and atomic rollback', async () => {
      const { user: customer, walletId } = await seedUserWithWallet({
        fullName: 'Block Target Customer',
      });
      await walletRepo.save({
        walletId,
        userId: customer.userId,
        currency: 'EGP',
        availableBalance: '250.00',
        heldBalance: '50.00',
      });

      // Auth & RBAC checks
      await request(app.getHttpServer())
        .patch(`/users/${customer.userId}/block`)
        .send({ reason: 'Fraud alert' })
        .expect(401);
      await request(app.getHttpServer())
        .patch(`/users/${customer.userId}/block`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'Fraud alert' })
        .expect(403);
      await request(app.getHttpServer())
        .patch(`/users/${customer.userId}/block`)
        .set('Authorization', `Bearer ${agentToken}`)
        .send({ reason: 'Fraud alert' })
        .expect(403);

      // Protected Admin/Support targets -> 403 Forbidden
      await request(app.getHttpServer())
        .patch(`/users/${adminUser.userId}/block`)
        .set('Authorization', `Bearer ${supportToken}`)
        .send({ reason: 'Attempt to block Admin' })
        .expect(403);
      await request(app.getHttpServer())
        .patch(`/users/${supportUser.userId}/unblock`)
        .set('Authorization', `Bearer ${supportToken}`)
        .send({ reason: 'Attempt to unblock Support' })
        .expect(403);

      // Block Customer & verify wallet balances remain intact
      const blockRes = await request(app.getHttpServer())
        .patch(`/users/${customer.userId}/block`)
        .set('Authorization', `Bearer ${supportToken}`)
        .send({ reason: 'Confirmed account takeover report' })
        .expect(200);
      expect(blockRes.body.user.isBlocked).toBe(true);
      expect(blockRes.body.user.blockedUntil).toBeNull();

      const walletAfterBlock = await walletRepo.findById(walletId);
      expect(walletAfterBlock?.availableBalance).toBe('250.00');
      expect(walletAfterBlock?.heldBalance).toBe('50.00');

      // Already manually blocked -> 409 Conflict
      await request(app.getHttpServer())
        .patch(`/users/${customer.userId}/block`)
        .set('Authorization', `Bearer ${supportToken}`)
        .send({ reason: 'Duplicate block attempt' })
        .expect(409);

      // Audit failure rolls back unblock
      vi.spyOn(AuditService.prototype, 'logAction').mockRejectedValueOnce(
        new Error('Unblock audit failure'),
      );
      await request(app.getHttpServer())
        .patch(`/users/${customer.userId}/unblock`)
        .set('Authorization', `Bearer ${supportToken}`)
        .send({ reason: 'Audit failure check' })
        .expect(500);
      expect((await userRepo.findById(customer.userId))?.isBlocked).toBe(true);

      // Unblock Customer -> 200 OK
      const unblockRes = await request(app.getHttpServer())
        .patch(`/users/${customer.userId}/unblock`)
        .set('Authorization', `Bearer ${supportToken}`)
        .send({ reason: 'Customer verified ownership' })
        .expect(200);
      expect(unblockRes.body.user.isBlocked).toBe(false);
      expect(unblockRes.body.user.blockedUntil).toBeNull();

      // Unblocking an already active user -> 409 Conflict
      await request(app.getHttpServer())
        .patch(`/users/${customer.userId}/unblock`)
        .set('Authorization', `Bearer ${supportToken}`)
        .send({ reason: 'Second unblock attempt' })
        .expect(409);

      // Velocity block escalation -> Manual block
      const { user: velocityCustomer } = await seedUserWithWallet({
        isBlocked: false,
        blockedUntil: new Date(Date.now() + 10 * 60_000),
      });
      const escalatedRes = await request(app.getHttpServer())
        .patch(`/users/${velocityCustomer.userId}/block`)
        .set('Authorization', `Bearer ${supportToken}`)
        .send({ reason: 'Escalate velocity block to manual block' })
        .expect(200);
      expect(escalatedRes.body.user.isBlocked).toBe(true);
      expect(escalatedRes.body.user.blockedUntil).toBeNull();

      // Support can also directly clear an active velocity block via unblock
      const { user: clearableVelocityCustomer } = await seedUserWithWallet({
        isBlocked: false,
        blockedUntil: new Date(Date.now() + 10 * 60_000),
      });
      const clearedVelocityRes = await request(app.getHttpServer())
        .patch(`/users/${clearableVelocityCustomer.userId}/unblock`)
        .set('Authorization', `Bearer ${supportToken}`)
        .send({ reason: 'Clear active velocity block for verified user' })
        .expect(200);
      expect(clearedVelocityRes.body.user.isBlocked).toBe(false);
      expect(clearedVelocityRes.body.user.blockedUntil).toBeNull();

      // Missing target & blank reason on block/unblock
      await request(app.getHttpServer())
        .patch(`/users/${randomUUID()}/block`)
        .set('Authorization', `Bearer ${supportToken}`)
        .send({ reason: 'Missing target' })
        .expect(404);
      await request(app.getHttpServer())
        .patch(`/users/${customer.userId}/block`)
        .set('Authorization', `Bearer ${supportToken}`)
        .send({ reason: '   ' })
        .expect(400);

      const escalationAudit = await db
        .select()
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.targetId, velocityCustomer.userId),
            eq(auditLogs.actionType, AUDIT_ACTION_TYPES.AccountBlock),
          ),
        );
      expect(escalationAudit).toHaveLength(1);
      expect(escalationAudit[0]?.newValue).toEqual({
        isBlocked: true,
        blockedUntil: null,
        blockStatus: 'ManuallyBlocked',
        escalatedFromVelocityBlock: true,
      });

      // Expired velocity block cannot be unblocked (409), and can be manually blocked (200)
      const { user: expiredVelocityCustomer } = await seedUserWithWallet({
        isBlocked: false,
        blockedUntil: new Date(Date.now() - 60_000),
      });
      await request(app.getHttpServer())
        .patch(`/users/${expiredVelocityCustomer.userId}/unblock`)
        .set('Authorization', `Bearer ${supportToken}`)
        .send({ reason: 'Expired velocity unblock check' })
        .expect(409);
      await request(app.getHttpServer())
        .patch(`/users/${expiredVelocityCustomer.userId}/block`)
        .set('Authorization', `Bearer ${supportToken}`)
        .send({ reason: 'Manual block after expired velocity' })
        .expect(200);

      // Support can block and unblock Agent accounts
      const { user: targetAgent } = await seedUserWithWallet({
        role: Role.Agent,
        verificationLevel: 'Verified',
      });
      await request(app.getHttpServer())
        .patch(`/users/${targetAgent.userId}/block`)
        .set('Authorization', `Bearer ${supportToken}`)
        .send({ reason: 'Agent compliance hold' })
        .expect(200);
      await request(app.getHttpServer())
        .patch(`/users/${targetAgent.userId}/unblock`)
        .set('Authorization', `Bearer ${supportToken}`)
        .send({ reason: 'Agent compliance cleared' })
        .expect(200);
    });

    it('serializes concurrent block and concurrent unblock operations cleanly in PostgreSQL', async () => {
      const { user: target } = await seedUserWithWallet({});

      const [blockA, blockB] = await Promise.all([
        request(app.getHttpServer())
          .patch(`/users/${target.userId}/block`)
          .set('Authorization', `Bearer ${supportToken}`)
          .send({ reason: 'Concurrent block A' }),
        request(app.getHttpServer())
          .patch(`/users/${target.userId}/block`)
          .set('Authorization', `Bearer ${supportToken}`)
          .send({ reason: 'Concurrent block B' }),
      ]);
      expect([blockA.status, blockB.status].sort((a, b) => a - b)).toEqual([
        200, 409,
      ]);

      const blockAudits = await db
        .select()
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.targetId, target.userId),
            eq(auditLogs.actionType, AUDIT_ACTION_TYPES.AccountBlock),
          ),
        );
      expect(blockAudits).toHaveLength(1);

      const [unblockA, unblockB] = await Promise.all([
        request(app.getHttpServer())
          .patch(`/users/${target.userId}/unblock`)
          .set('Authorization', `Bearer ${supportToken}`)
          .send({ reason: 'Concurrent unblock A' }),
        request(app.getHttpServer())
          .patch(`/users/${target.userId}/unblock`)
          .set('Authorization', `Bearer ${supportToken}`)
          .send({ reason: 'Concurrent unblock B' }),
      ]);
      expect([unblockA.status, unblockB.status].sort((a, b) => a - b)).toEqual([
        200, 409,
      ]);

      const unblockAudits = await db
        .select()
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.targetId, target.userId),
            eq(auditLogs.actionType, AUDIT_ACTION_TYPES.AccountUnblock),
          ),
        );
      expect(unblockAudits).toHaveLength(1);
    });

    it('returns consistent effective block status across GET /auth/me and PATCH /users/:id/verify without mutating raw DB columns on read', async () => {
      const fixedNow = new Date('2026-12-16T12:00:00.000Z');
      const futureBlockedUntil = new Date('2026-12-16T12:10:00.000Z');
      const pastBlockedUntil = new Date('2026-12-16T11:50:00.000Z');

      const { user: manualUser } = await seedUserWithWallet({
        isBlocked: true,
        blockedUntil: null,
      });
      const { user: activeVelUser } = await seedUserWithWallet({
        isBlocked: false,
        blockedUntil: futureBlockedUntil,
      });
      const { user: expiredVelUser } = await seedUserWithWallet({
        isBlocked: true,
        blockedUntil: pastBlockedUntil,
      });
      const { user: activeUser } = await seedUserWithWallet({
        isBlocked: false,
        blockedUntil: null,
      });

      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(fixedNow);

        // Re-issue admin token at fixedNow so JWT iat/exp align with deterministic time
        const deterministicAdminToken = await loginAs(adminUser.email);

        // 1. Manual block -> isBlocked: true, blockedUntil: null
        const manualToken = await loginAs(manualUser.email);
        const manualMe = await request(app.getHttpServer())
          .get('/auth/me')
          .set('Authorization', `Bearer ${manualToken}`)
          .expect(200);
        expect(manualMe.body.isBlocked).toBe(true);
        expect(manualMe.body.blockedUntil).toBeNull();
        await request(app.getHttpServer())
          .patch(`/users/${manualUser.userId}/verify`)
          .set('Authorization', `Bearer ${deterministicAdminToken}`)
          .send({ reason: 'Blocked verify attempt' })
          .expect(409);

        // 2. Active velocity block (raw isBlocked=false) -> isBlocked: true, blockedUntil preserved
        const activeVelToken = await loginAs(activeVelUser.email);
        const activeVelMe = await request(app.getHttpServer())
          .get('/auth/me')
          .set('Authorization', `Bearer ${activeVelToken}`)
          .expect(200);
        expect(activeVelMe.body.isBlocked).toBe(true);
        expect(activeVelMe.body.blockedUntil).toBe(
          futureBlockedUntil.toISOString(),
        );
        await request(app.getHttpServer())
          .patch(`/users/${activeVelUser.userId}/verify`)
          .set('Authorization', `Bearer ${deterministicAdminToken}`)
          .send({ reason: 'Active velocity verify attempt' })
          .expect(409);

        // 3. Expired velocity block (raw isBlocked=true, past blockedUntil) -> normalized to isBlocked: false, blockedUntil: null
        const expiredVelToken = await loginAs(expiredVelUser.email);
        const expiredVelMe = await request(app.getHttpServer())
          .get('/auth/me')
          .set('Authorization', `Bearer ${expiredVelToken}`)
          .expect(200);
        expect(expiredVelMe.body.isBlocked).toBe(false);
        expect(expiredVelMe.body.blockedUntil).toBeNull();

        // Raw DB columns must remain untouched after GET /auth/me read operations
        const rawActiveVel = await userRepo.findById(activeVelUser.userId);
        expect(rawActiveVel?.isBlocked).toBe(false);
        expect(rawActiveVel?.blockedUntil?.toISOString()).toBe(
          futureBlockedUntil.toISOString(),
        );

        const rawExpiredVel = await userRepo.findById(expiredVelUser.userId);
        expect(rawExpiredVel?.isBlocked).toBe(true);
        expect(rawExpiredVel?.blockedUntil?.toISOString()).toBe(
          pastBlockedUntil.toISOString(),
        );

        // Verify endpoint agrees with normalized profile for expired velocity and active accounts
        const verifyExpiredRes = await request(app.getHttpServer())
          .patch(`/users/${expiredVelUser.userId}/verify`)
          .set('Authorization', `Bearer ${deterministicAdminToken}`)
          .send({ reason: 'Expired velocity account verification' })
          .expect(200);
        expect(verifyExpiredRes.body.user.isBlocked).toBe(false);
        expect(verifyExpiredRes.body.user.blockedUntil).toBeNull();

        const activeToken = await loginAs(activeUser.email);
        const activeMe = await request(app.getHttpServer())
          .get('/auth/me')
          .set('Authorization', `Bearer ${activeToken}`)
          .expect(200);
        expect(activeMe.body.isBlocked).toBe(false);
        expect(activeMe.body.blockedUntil).toBeNull();

        const verifyActiveRes = await request(app.getHttpServer())
          .patch(`/users/${activeUser.userId}/verify`)
          .set('Authorization', `Bearer ${deterministicAdminToken}`)
          .send({ reason: 'Active account verification' })
          .expect(200);
        expect(verifyActiveRes.body.user.isBlocked).toBe(false);
        expect(verifyActiveRes.body.user.blockedUntil).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
