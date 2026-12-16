import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { eq, sql } from 'drizzle-orm';
import { AppModule } from '../../../app.module.js';
import { Role } from '../../../common/enums/role.enum.js';
import {
  compareMoney,
  subtractMoney,
} from '../../../common/utils/money.util.js';
import type { DrizzleDb, DrizzleTx } from '../../../database/db.types.js';
import { platformLedgerEntries } from '../../../database/schema/index.js';
import {
  AUDIT_ACTION_TYPES,
  AUDIT_ACTOR_ROLES,
  AUDIT_TARGET_ENTITIES,
  AuditLogRepository,
  AuditService,
} from '../../audit/index.js';
import { PlatformLedgerRepository } from '../repositories/platform-ledger.repository.js';
import { UserRepository } from '../repositories/user.repository.js';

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

describe('Stage 1 PostgreSQL Platform Fee Ledger & Case-Insensitive Email Uniqueness (e2e)', () => {
  let moduleRef: TestingModule;
  let db: DrizzleDb;
  let platformLedgerRepo: PlatformLedgerRepository;
  let userRepo: UserRepository;
  let auditService: AuditService;
  let auditRepo: AuditLogRepository;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    await moduleRef.init();

    db = moduleRef.get<DrizzleDb>(getDrizzleToken());
    platformLedgerRepo = moduleRef.get(PlatformLedgerRepository);
    userRepo = moduleRef.get(UserRepository);
    auditService = moduleRef.get(AuditService);
    auditRepo = moduleRef.get(AuditLogRepository);
  });

  afterAll(async () => {
    await moduleRef.close();
  });

  it('verifies migration 0002 schema, numeric(19, 2) columns, and all 3 append-only triggers', async () => {
    const migrations = await db.execute(
      sql`SELECT id, hash FROM drizzle.__drizzle_migrations ORDER BY id ASC`,
    );
    expect(migrations.rows.length).toBeGreaterThanOrEqual(3);

    const amountCol = await db.execute(sql`
      SELECT data_type, numeric_precision, numeric_scale
      FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'platform_ledger_entries'
        AND column_name = 'amount'
    `);
    expect(amountCol.rows).toEqual([
      {
        data_type: 'numeric',
        numeric_precision: 19,
        numeric_scale: 2,
      },
    ]);

    const triggers = await db.execute(sql`
      SELECT tgname, tgrelid::regclass::text AS table_name
      FROM pg_trigger
      WHERE NOT tgisinternal
      ORDER BY tgname ASC
    `);
    expect(triggers.rows).toEqual(
      expect.arrayContaining([
        { tgname: 'audit_logs_append_only', table_name: 'audit_logs' },
        { tgname: 'ledger_entries_append_only', table_name: 'ledger_entries' },
        {
          tgname: 'platform_ledger_entries_append_only',
          table_name: 'platform_ledger_entries',
        },
      ]),
    );
  });

  it('provisions seeded FEE_INCOME EGP account and computes exact decimal balances', async () => {
    const feeAccount = await platformLedgerRepo.findAccountByCode('FEE_INCOME');
    expect(feeAccount).not.toBeNull();
    expect(feeAccount?.accountCode).toBe('FEE_INCOME');
    expect(feeAccount?.currency).toBe('EGP');

    const balanceByCode =
      await platformLedgerRepo.computeBalance('FEE_INCOME');
    const balanceById = await platformLedgerRepo.computeBalanceByAccountId(
      feeAccount!.accountId,
    );
    expect(balanceByCode).toMatch(/^\d+\.\d{2}$/);
    expect(balanceById).toBe(balanceByCode);
    expect(compareMoney(balanceByCode, '0.00')).toBeGreaterThanOrEqual(0);
    await expect(
      platformLedgerRepo.computeBalanceByAccountId(randomUUID()),
    ).resolves.toBe('0.00');
  });

  it('credits positive platform fee entries, tracks exact decimal balance deltas, and supports FeeReversal', async () => {
    await withRollback(db, async (tx) => {
      const feeAccount = await platformLedgerRepo.findAccountByCode(
        'FEE_INCOME',
        tx,
      );
      expect(feeAccount).not.toBeNull();
      const accountId = feeAccount!.accountId;
      const baselineBalance = await platformLedgerRepo.computeBalance(
        'FEE_INCOME',
        tx,
      );

      const trigger1 = randomUUID();
      const trigger2 = randomUUID();

      await platformLedgerRepo.append(
        {
          accountId,
          triggerId: trigger1,
          entryType: 'FeeIncome',
          amount: '2.50',
          referenceCode: 'PAY-20261216-0001',
        },
        tx,
      );
      await platformLedgerRepo.append(
        {
          accountId,
          triggerId: trigger2,
          entryType: 'FeeIncome',
          amount: '1.50',
          referenceCode: 'PAY-20261216-0002',
        },
        tx,
      );

      expect(
        subtractMoney(
          await platformLedgerRepo.computeBalance('FEE_INCOME', tx),
          baselineBalance,
        ),
      ).toBe('4.00');
      expect(
        subtractMoney(
          await platformLedgerRepo.computeBalanceByAccountId(accountId, tx),
          baselineBalance,
        ),
      ).toBe('4.00');
      expect(
        await platformLedgerRepo.existsByTriggerAndType(
          accountId,
          trigger1,
          'FeeIncome',
          tx,
        ),
      ).toBe(true);
      expect(
        await platformLedgerRepo.existsByTriggerAndType(
          accountId,
          trigger1,
          'FeeReversal',
          tx,
        ),
      ).toBe(false);

      await platformLedgerRepo.append(
        {
          accountId,
          triggerId: trigger1,
          entryType: 'FeeReversal',
          amount: '-1.25',
          referenceCode: 'PAY-20261216-0001',
        },
        tx,
      );

      expect(
        subtractMoney(
          await platformLedgerRepo.computeBalance('FEE_INCOME', tx),
          baselineBalance,
        ),
      ).toBe('2.75');
    });
  });

  it('rejects zero or wrong-sign platform ledger entries via CHECK constraint', async () => {
    await withRollback(db, async (tx) => {
      const feeAccount = await platformLedgerRepo.findAccountByCode(
        'FEE_INCOME',
        tx,
      );
      const accountId = feeAccount!.accountId;

      await expectPgFailure(
        tx,
        (sp) =>
          platformLedgerRepo.append(
            {
              accountId,
              triggerId: '00000000-0000-4000-8000-000000002001',
              entryType: 'FeeIncome',
              amount: '0.00',
              referenceCode: 'PAY-ZERO-1',
            },
            sp,
          ),
        /platform_ledger_entries_amount_sign_check|check constraint/i,
      );

      await expectPgFailure(
        tx,
        (sp) =>
          platformLedgerRepo.append(
            {
              accountId,
              triggerId: '00000000-0000-4000-8000-000000002002',
              entryType: 'FeeIncome',
              amount: '-2.50',
              referenceCode: 'PAY-NEG-1',
            },
            sp,
          ),
        /platform_ledger_entries_amount_sign_check|check constraint/i,
      );

      await expectPgFailure(
        tx,
        (sp) =>
          platformLedgerRepo.append(
            {
              accountId,
              triggerId: '00000000-0000-4000-8000-000000002003',
              entryType: 'FeeReversal',
              amount: '0.00',
              referenceCode: 'PAY-ZERO-2',
            },
            sp,
          ),
        /platform_ledger_entries_amount_sign_check|check constraint/i,
      );

      await expectPgFailure(
        tx,
        (sp) =>
          platformLedgerRepo.append(
            {
              accountId,
              triggerId: '00000000-0000-4000-8000-000000002004',
              entryType: 'FeeReversal',
              amount: '2.50',
              referenceCode: 'PAY-POS-REV',
            },
            sp,
          ),
        /platform_ledger_entries_amount_sign_check|check constraint/i,
      );
    });
  });

  it('prevents duplicate fee-income entries for the same (accountId, triggerId, entryType)', async () => {
    await withRollback(db, async (tx) => {
      const feeAccount = await platformLedgerRepo.findAccountByCode(
        'FEE_INCOME',
        tx,
      );
      const accountId = feeAccount!.accountId;
      const triggerId = '00000000-0000-4000-8000-000000003001';

      await platformLedgerRepo.append(
        {
          accountId,
          triggerId,
          entryType: 'FeeIncome',
          amount: '2.50',
          referenceCode: 'PAY-DUP-1',
        },
        tx,
      );

      await expectPgFailure(
        tx,
        (sp) =>
          platformLedgerRepo.append(
            {
              accountId,
              triggerId,
              entryType: 'FeeIncome',
              amount: '2.50',
              referenceCode: 'PAY-DUP-1',
            },
            sp,
          ),
        /platform_ledger_entries_account_trigger_type_uidx|unique constraint|duplicate key/i,
      );
    });
  });

  it('enforces append-only UPDATE and DELETE protection on platform_ledger_entries', async () => {
    await withRollback(db, async (tx) => {
      const feeAccount = await platformLedgerRepo.findAccountByCode(
        'FEE_INCOME',
        tx,
      );
      const entry = await platformLedgerRepo.append(
        {
          accountId: feeAccount!.accountId,
          triggerId: '00000000-0000-4000-8000-000000004001',
          entryType: 'FeeIncome',
          amount: '2.50',
          referenceCode: 'PAY-IMMUT-1',
        },
        tx,
      );

      await expectPgFailure(
        tx,
        (sp) =>
          sp
            .update(platformLedgerEntries)
            .set({ amount: '999.00' })
            .where(eq(platformLedgerEntries.entryId, entry.entryId)),
        /append-only/i,
      );

      await expectPgFailure(
        tx,
        (sp) =>
          sp
            .delete(platformLedgerEntries)
            .where(eq(platformLedgerEntries.entryId, entry.entryId)),
        /append-only/i,
      );
    });
  });

  it('enforces database-level case-insensitive email uniqueness via users_email_lower_uidx', async () => {
    await withRollback(db, async (tx) => {
      await userRepo.save(
        {
          fullName: 'Sara CI Test',
          phoneNumber: '+201007778801',
          email: 'Sara.CI.Test@Example.com',
          passwordHash: 'hashed-secret',
          role: Role.Customer,
        },
        tx,
      );

      await expectPgFailure(
        tx,
        (sp) =>
          userRepo.save(
            {
              fullName: 'Sara Lower Duplicate',
              phoneNumber: '+201007778802',
              email: 'sara.ci.test@example.com',
              passwordHash: 'hashed-secret',
              role: Role.Customer,
            },
            sp,
          ),
        /users_email_lower_uidx|duplicate key|unique constraint/i,
      );

      await expectPgFailure(
        tx,
        (sp) =>
          userRepo.save(
            {
              fullName: 'Sara Upper Duplicate',
              phoneNumber: '+201007778803',
              email: 'SARA.CI.TEST@EXAMPLE.COM',
              passwordHash: 'hashed-secret',
              role: Role.Customer,
            },
            sp,
          ),
        /users_email_lower_uidx|duplicate key|unique constraint/i,
      );
    });
  });

  it('supports platform_account and platform_ledger_entry targetEntity values in AuditService transactionally', async () => {
    await withRollback(db, async (outerTx) => {
      const feeAccount = await platformLedgerRepo.findAccountByCode(
        'FEE_INCOME',
        outerTx,
      );
      const accountId = feeAccount!.accountId;
      const triggerId = randomUUID();
      const beforeLogs = await auditRepo.findByTarget(
        AUDIT_TARGET_ENTITIES.PlatformAccount,
        accountId,
        outerTx,
      );

      let createdAuditId: string | undefined;
      await outerTx.transaction(async (sp) => {
        const feeEntry = await platformLedgerRepo.append(
          {
            accountId,
            triggerId,
            entryType: 'FeeIncome',
            amount: '2.50',
            referenceCode: 'PAY-AUDIT-1',
          },
          sp,
        );

        const createdLog = await auditService.logAction(
          {
            actorRole: AUDIT_ACTOR_ROLES.System,
            actorId: null,
            actionType: AUDIT_ACTION_TYPES.MoneyMovement,
            targetEntity: AUDIT_TARGET_ENTITIES.PlatformAccount,
            targetId: accountId,
            reason: 'Credit PayLink fee income for PAY-AUDIT-1',
            oldValue: null,
            newValue: {
              accountCode: 'FEE_INCOME',
              entryId: feeEntry.entryId,
              amount: '2.50',
              triggerId,
            },
          },
          sp,
        );
        createdAuditId = createdLog.auditId;
      });

      const afterLogs = await auditRepo.findByTarget(
        AUDIT_TARGET_ENTITIES.PlatformAccount,
        accountId,
        outerTx,
      );
      expect(afterLogs).toHaveLength(beforeLogs.length + 1);
      const matchedLog = afterLogs.find(
        (entry) => entry.auditId === createdAuditId,
      );
      expect(matchedLog?.targetEntity).toBe('platform_account');
      expect(matchedLog?.newValue).toMatchObject({
        accountCode: 'FEE_INCOME',
        amount: '2.50',
        triggerId,
      });

      await expect(
        outerTx.transaction(async (sp) => {
          await auditService.logAction(
            {
              actorRole: AUDIT_ACTOR_ROLES.System,
              actionType: AUDIT_ACTION_TYPES.MoneyMovement,
              targetEntity: AUDIT_TARGET_ENTITIES.PlatformLedgerEntry,
              targetId: triggerId,
              reason: 'Should roll back on caller failure',
              oldValue: null,
              newValue: { amount: '2.50' },
            },
            sp,
          );
          throw new Error('Simulated rollback');
        }),
      ).rejects.toThrow('Simulated rollback');

      const rolledBackLogs = await auditRepo.findByTarget(
        AUDIT_TARGET_ENTITIES.PlatformLedgerEntry,
        triggerId,
        outerTx,
      );
      expect(rolledBackLogs).toEqual([]);
    });
  });
});
