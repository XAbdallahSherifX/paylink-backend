import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { eq } from 'drizzle-orm';
import { AppModule } from '../../../app.module.js';
import { Role } from '../../../common/enums/role.enum.js';
import type { DrizzleDb, DrizzleTx } from '../../../database/db.types.js';
import { auditLogs } from '../../../database/schema/index.js';
import { UserRepository } from '../../accounts-wallet/repositories/user.repository.js';
import { WalletRepository } from '../../accounts-wallet/repositories/wallet.repository.js';
import {
  AUDIT_ACTION_TYPES,
  AUDIT_ACTOR_ROLES,
  AUDIT_REDACTED_PLACEHOLDER,
  AUDIT_TARGET_ENTITIES,
  AuditLogRepository,
  AuditService,
} from '../index.js';

class RollbackSentinel extends Error {}

function getErrorMessage(err: unknown): string {
  if (!(err instanceof Error)) {
    return String(err);
  }
  const cause = (err as { cause?: unknown }).cause;
  const causeMsg = cause instanceof Error ? cause.message : '';
  return `${err.message} ${causeMsg}`.trim();
}

async function withRollback(
  db: DrizzleDb,
  fn: (tx: DrizzleTx) => Promise<void>,
): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      await fn(tx);
      throw new RollbackSentinel();
    });
  } catch (err) {
    if (err instanceof RollbackSentinel) {
      return;
    }
    throw err;
  }
}

async function expectPgFailure(
  tx: DrizzleTx,
  fn: (sp: DrizzleTx) => Promise<unknown>,
  pattern: RegExp,
): Promise<void> {
  let caught: unknown;
  try {
    await tx.transaction(async (sp) => {
      await fn(sp);
    });
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeDefined();
  expect(getErrorMessage(caught)).toMatch(pattern);
}

describe('AuditService PostgreSQL Atomic Transaction & Redaction (e2e)', () => {
  let moduleRef: TestingModule;
  let db: DrizzleDb;
  let auditService: AuditService;
  let auditRepo: AuditLogRepository;
  let userRepo: UserRepository;
  let walletRepo: WalletRepository;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    await moduleRef.init();

    db = moduleRef.get<DrizzleDb>(getDrizzleToken());
    auditService = moduleRef.get(AuditService);
    auditRepo = moduleRef.get(AuditLogRepository);
    userRepo = moduleRef.get(UserRepository);
    walletRepo = moduleRef.get(WalletRepository);
  });

  afterAll(async () => {
    await moduleRef.close();
  });

  it('commits audit log inside caller tx with who/when/why and enforces DB append-only trigger', async () => {
    await withRollback(db, async (outerTx) => {
      const user = await userRepo.save(
        {
          fullName: 'Audit Commit User',
          phoneNumber: '+201009991122',
          email: 'audit.commit.e2e@example.com',
          passwordHash: 'hashed-secret',
          role: Role.Customer,
        },
        outerTx,
      );

      let walletId = '';
      await outerTx.transaction(async (sp) => {
        const wallet = await walletRepo.save({ userId: user.userId }, sp);
        walletId = wallet.walletId;

        await auditService.logAction(
          {
            actorRole: Role.Customer,
            actorId: user.userId,
            actionType: AUDIT_ACTION_TYPES.MoneyMovement,
            targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
            targetId: wallet.walletId,
            reason: 'Wallet initialized with audit trail',
            oldValue: null,
            newValue: { availableBalance: '0.00' },
          },
          sp,
        );
      });

      const persistedRows = await auditRepo.findByTarget(
        AUDIT_TARGET_ENTITIES.Wallet,
        walletId,
        outerTx,
      );
      expect(persistedRows).toHaveLength(1);

      const entry = persistedRows[0];
      expect(entry).toBeDefined();
      expect(entry?.actorId).toBe(user.userId);
      expect(entry?.actorRole).toBe(Role.Customer);
      expect(entry?.reason).toBe('Wallet initialized with audit trail');
      expect(entry?.createdAt).toBeInstanceOf(Date);
      expect(entry?.createdAt.toISOString().endsWith('Z')).toBe(true);
      expect(entry?.newValue).toEqual({ availableBalance: '0.00' });

      if (entry) {
        await expectPgFailure(
          outerTx,
          (sp) =>
            sp
              .update(auditLogs)
              .set({ reason: 'tampered' })
              .where(eq(auditLogs.auditId, entry.auditId)),
          /append-only/i,
        );
        await expectPgFailure(
          outerTx,
          (sp) => sp.delete(auditLogs).where(eq(auditLogs.auditId, entry.auditId)),
          /append-only/i,
        );
      }
    });
  });

  it('rolls back both caller mutation and audit log (including System actor) when caller tx fails', async () => {
    await withRollback(db, async (outerTx) => {
      const user = await userRepo.save(
        {
          fullName: 'Audit Rollback User',
          phoneNumber: '+201009993344',
          email: 'audit.rollback.e2e@example.com',
          passwordHash: 'hashed-secret',
          role: Role.Customer,
        },
        outerTx,
      );

      let rolledBackWalletId = '';
      await expect(
        outerTx.transaction(async (sp) => {
          const wallet = await walletRepo.save({ userId: user.userId }, sp);
          rolledBackWalletId = wallet.walletId;

          await auditService.logAction(
            {
              actorRole: AUDIT_ACTOR_ROLES.System,
              actionType: AUDIT_ACTION_TYPES.MoneyMovement,
              targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
              targetId: wallet.walletId,
              reason: 'System wallet initialization before caller error',
            },
            sp,
          );

          throw new Error('Simulated caller transaction failure');
        }),
      ).rejects.toThrow('Simulated caller transaction failure');

      expect(await walletRepo.findByUserId(user.userId, outerTx)).toBeNull();
      expect(
        await auditRepo.findByTarget(
          AUDIT_TARGET_ENTITIES.Wallet,
          rolledBackWalletId,
          outerTx,
        ),
      ).toEqual([]);
    });
  });

  it('persists zero plaintext passwords, tokens, or raw card numbers in PostgreSQL JSONB snapshots', async () => {
    await withRollback(db, async (outerTx) => {
      const user = await userRepo.save(
        {
          fullName: 'Audit Redact User',
          phoneNumber: '+201009995566',
          email: 'audit.redact.e2e@example.com',
          passwordHash: 'hashed-secret',
          role: Role.Admin,
        },
        outerTx,
      );

      const jwt = `${Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url')}.${Buffer.from('{"sub":"u-1"}').toString('base64url')}.sig-e2e`;
      const argonHash =
        '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$RdescudvJCsgt3ub+b+dWRWJTmaaJObG';

      await auditService.logAction(
        {
          actorRole: Role.Admin,
          actorId: user.userId,
          actionType: AUDIT_ACTION_TYPES.ConfigChange,
          targetEntity: AUDIT_TARGET_ENTITIES.User,
          targetId: user.userId,
          reason: 'Audited credential and card update',
          oldValue: {
            password: 'OldPlainPassword123',
            passwordHash: argonHash,
            rawCardNumber: '4111111111111111',
            cardLast4: '1111',
            referenceDigits: 5500005555555559,
          },
          newValue: {
            jwtToken: jwt,
            authNote: `Bearer ${jwt} token=opaque_secret_e2e card_number=4000000000000001 cvv=789`,
            card: {
              number: '4532015112830366',
              cvv: '842',
              last4: '0366',
              brand: 'Visa',
            },
            idempotencyKey: 'idem-e2e-audit-1',
            availableBalance: '500.00',
          },
        },
        outerTx,
      );

      const rows = await auditRepo.findByTarget(
        AUDIT_TARGET_ENTITIES.User,
        user.userId,
        outerTx,
      );
      expect(rows).toHaveLength(1);

      const persisted = rows[0];
      const serialized = JSON.stringify(persisted);

      for (const leaked of [
        'OldPlainPassword123',
        argonHash,
        '4111111111111111',
        '5500005555555559',
        '4532015112830366',
        '4000000000000001',
        '842',
        '789',
        jwt,
        'opaque_secret_e2e',
      ]) {
        expect(serialized).not.toContain(leaked);
      }

      expect(persisted?.oldValue).toEqual({
        cardLast4: '1111',
        referenceDigits: AUDIT_REDACTED_PLACEHOLDER,
      });
      expect(persisted?.newValue).toEqual({
        authNote: `Bearer ${AUDIT_REDACTED_PLACEHOLDER} token=${AUDIT_REDACTED_PLACEHOLDER} card_number=${AUDIT_REDACTED_PLACEHOLDER} cvv=${AUDIT_REDACTED_PLACEHOLDER}`,
        card: {
          last4: '0366',
          brand: 'Visa',
        },
        idempotencyKey: 'idem-e2e-audit-1',
        availableBalance: '500.00',
      });
    });
  });
});
