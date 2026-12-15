import { getDrizzleToken } from '@nestjs/drizzle';
import { Test } from '@nestjs/testing';
import { vi } from 'vitest';
import { ZodError } from 'zod';
import { Role } from '../../../common/enums/role.enum.js';
import type { DrizzleDb, DrizzleTx } from '../../../database/db.types.js';
import {
  auditLogs,
  type AuditLog,
  type NewAuditLog,
} from '../../../database/schema/index.js';
import { AuditModule } from '../audit.module.js';
import { AuditService, type AuditClock } from '../audit.service.js';
import {
  AUDIT_ACTION_TYPES,
  AUDIT_ACTOR_ROLES,
  AUDIT_CLOCK,
  AUDIT_REDACTED_PLACEHOLDER,
  AUDIT_TARGET_ENTITIES,
} from '../constants/audit.constants.js';
import { AuditLogRepository } from '../repositories/audit-log.repository.js';

const ACTOR_UUID = '00000000-0000-4000-8000-000000000001';
const TARGET_UUID = '00000000-0000-4000-8000-000000000002';
const AUDIT_ROW_UUID = '00000000-0000-4000-8000-000000000099';
const FIXED_UTC_DATE = new Date('2026-12-16T00:30:00.000Z');

function createMockDrizzleExecutor(
  onInsert?: (values: NewAuditLog) => AuditLog | Promise<AuditLog>,
) {
  const returning = vi.fn<() => Promise<AuditLog[]>>(async () => {
    throw new Error('returning() called before values()');
  });
  const values = vi.fn((row: NewAuditLog) => {
    returning.mockImplementationOnce(async () => {
      if (onInsert) {
        return [await onInsert(row)];
      }
      return [
        {
          auditId: AUDIT_ROW_UUID,
          actorId: row.actorId ?? null,
          actorRole: row.actorRole,
          actionType: row.actionType,
          targetEntity: row.targetEntity,
          targetId: row.targetId ?? null,
          reason: row.reason ?? null,
          oldValue: row.oldValue ?? null,
          newValue: row.newValue ?? null,
          createdAt: row.createdAt ?? new Date(),
        },
      ];
    });
    return { returning };
  });
  const insert = vi.fn((_table: unknown) => ({ values }));

  return { insert, values, returning };
}

describe('AuditService', () => {
  describe('logAction(input, tx?) happy path & UTC timestamping', () => {
    it.each([Role.Customer, Role.Agent, Role.Support, Role.Admin])(
      'persists a validated %s action via AuditLogRepository with UTC timestamp and trimmed fields',
      async (role) => {
        const append = vi.fn<AuditLogRepository['append']>(
          async (log: NewAuditLog): Promise<AuditLog> => ({
            auditId: AUDIT_ROW_UUID,
            actorId: log.actorId ?? null,
            actorRole: log.actorRole,
            actionType: log.actionType,
            targetEntity: log.targetEntity,
            targetId: log.targetId ?? null,
            reason: log.reason ?? null,
            oldValue: log.oldValue ?? null,
            newValue: log.newValue ?? null,
            createdAt: log.createdAt ?? FIXED_UTC_DATE,
          }),
        );
        const repo = { append } as unknown as AuditLogRepository;
        const service = new AuditService(repo, () => FIXED_UTC_DATE);

        const result = await service.logAction({
          actorRole: role,
          actorId: ACTOR_UUID,
          actionType: `  ${AUDIT_ACTION_TYPES.MoneyMovement}  `,
          targetEntity: `  ${AUDIT_TARGET_ENTITIES.Wallet}  `,
          targetId: TARGET_UUID,
          reason: '  Wallet top-up completed  ',
          oldValue: { availableBalance: '100.00' },
          newValue: { availableBalance: '600.00' },
        });

        expect(append).toHaveBeenCalledTimes(1);
        const [persistedLog, forwardedTx] = append.mock.calls[0] ?? [];
        expect(forwardedTx).toBeUndefined();
        expect(persistedLog).toEqual({
          actorRole: role,
          actorId: ACTOR_UUID,
          actionType: 'MoneyMovement',
          targetEntity: 'wallet',
          targetId: TARGET_UUID,
          reason: 'Wallet top-up completed',
          oldValue: { availableBalance: '100.00' },
          newValue: { availableBalance: '600.00' },
          createdAt: FIXED_UTC_DATE,
        });
        expect(persistedLog?.createdAt).toBeInstanceOf(Date);
        expect(persistedLog?.createdAt?.toISOString()).toBe(
          '2026-12-16T00:30:00.000Z',
        );
        expect(persistedLog?.createdAt?.toISOString().endsWith('Z')).toBe(true);
        expect(result.auditId).toBe(AUDIT_ROW_UUID);
      },
    );

    it('persists automated System actions with actorId: null (both explicit null and omitted)', async () => {
      const append = vi.fn(
        async (log: NewAuditLog): Promise<AuditLog> => ({
          auditId: AUDIT_ROW_UUID,
          actorId: log.actorId ?? null,
          actorRole: log.actorRole,
          actionType: log.actionType,
          targetEntity: log.targetEntity,
          targetId: log.targetId ?? null,
          reason: log.reason ?? null,
          oldValue: log.oldValue ?? null,
          newValue: log.newValue ?? null,
          createdAt: log.createdAt ?? FIXED_UTC_DATE,
        }),
      );
      const repo = { append } as unknown as AuditLogRepository;
      const service = new AuditService(repo, () => FIXED_UTC_DATE);

      await service.logAction({
        actorRole: AUDIT_ACTOR_ROLES.System,
        actorId: null,
        actionType: AUDIT_ACTION_TYPES.AccountBlock,
        targetEntity: AUDIT_TARGET_ENTITIES.User,
        targetId: TARGET_UUID,
        reason: 'Automated 10-minute velocity block applied',
      });

      await service.logAction({
        actorRole: AUDIT_ACTOR_ROLES.System,
        actionType: AUDIT_ACTION_TYPES.MoneyMovement,
        targetEntity: AUDIT_TARGET_ENTITIES.Payment,
        targetId: TARGET_UUID,
        reason: 'Scheduled requery settled payment',
      });

      expect(append).toHaveBeenCalledTimes(2);
      expect(append.mock.calls[0]?.[0]?.actorId).toBeNull();
      expect(append.mock.calls[0]?.[0]?.oldValue).toBeNull();
      expect(append.mock.calls[0]?.[0]?.newValue).toBeNull();
      expect(append.mock.calls[1]?.[0]?.actorId).toBeNull();
    });

    it('defensively clones clock Date and throws RangeError if clock returns an invalid Date', async () => {
      const clockDate = new Date('2026-12-16T01:00:00.000Z');
      const append = vi.fn(
        async (log: NewAuditLog): Promise<AuditLog> => ({
          auditId: AUDIT_ROW_UUID,
          actorId: log.actorId ?? null,
          actorRole: log.actorRole,
          actionType: log.actionType,
          targetEntity: log.targetEntity,
          targetId: log.targetId ?? null,
          reason: log.reason ?? null,
          oldValue: log.oldValue ?? null,
          newValue: log.newValue ?? null,
          createdAt: log.createdAt ?? clockDate,
        }),
      );
      const repo = { append } as unknown as AuditLogRepository;
      const service = new AuditService(repo, () => clockDate);

      await service.logAction({
        actorRole: AUDIT_ACTOR_ROLES.Admin,
        actorId: ACTOR_UUID,
        actionType: AUDIT_ACTION_TYPES.ConfigChange,
        targetEntity: AUDIT_TARGET_ENTITIES.SystemConfig,
        targetId: null,
        reason: 'Updated basic daily limit',
      });

      const persistedDate = append.mock.calls[0]?.[0]?.createdAt;
      clockDate.setUTCFullYear(1999);
      expect(persistedDate?.toISOString()).toBe('2026-12-16T01:00:00.000Z');

      const brokenService = new AuditService(
        repo,
        () => new Date('invalid-date'),
      );
      await expect(
        brokenService.logAction({
          actorRole: AUDIT_ACTOR_ROLES.Admin,
          actorId: ACTOR_UUID,
          actionType: AUDIT_ACTION_TYPES.ConfigChange,
          targetEntity: AUDIT_TARGET_ENTITIES.SystemConfig,
          targetId: null,
          reason: 'Should fail on invalid clock',
        }),
      ).rejects.toThrow(RangeError);
      expect(append).toHaveBeenCalledTimes(1);
    });

    it('creates valid audit logs without tx using the default UTC clock and with tx using tx.insert', async () => {
      const dbMock = createMockDrizzleExecutor();
      const txMock = createMockDrizzleExecutor();
      const repo = new AuditLogRepository(dbMock as unknown as DrizzleDb);
      const defaultClockService = new AuditService(repo);

      const before = Date.now();
      const withoutTx = await defaultClockService.logAction({
        actorRole: Role.Admin,
        actorId: ACTOR_UUID,
        actionType: AUDIT_ACTION_TYPES.VerificationUpgrade,
        targetEntity: AUDIT_TARGET_ENTITIES.User,
        targetId: TARGET_UUID,
        reason: 'Upgraded customer verification level to Verified',
        oldValue: { verificationLevel: 'Basic' },
        newValue: { verificationLevel: 'Verified' },
      });
      const after = Date.now();

      expect(dbMock.insert).toHaveBeenCalledTimes(1);
      expect(dbMock.insert).toHaveBeenCalledWith(auditLogs);
      expect(txMock.insert).not.toHaveBeenCalled();
      expect(withoutTx.createdAt).toBeInstanceOf(Date);
      expect(withoutTx.createdAt.getTime()).toBeGreaterThanOrEqual(before);
      expect(withoutTx.createdAt.getTime()).toBeLessThanOrEqual(after);
      expect(withoutTx.createdAt.toISOString().endsWith('Z')).toBe(true);
      expect(Object.isFrozen(withoutTx)).toBe(true);
      expect(withoutTx.oldValue).toEqual({ verificationLevel: 'Basic' });
      expect(withoutTx.newValue).toEqual({ verificationLevel: 'Verified' });

      const withTx = await defaultClockService.logAction(
        {
          actorRole: Role.Customer,
          actorId: ACTOR_UUID,
          actionType: AUDIT_ACTION_TYPES.MoneyMovement,
          targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
          targetId: TARGET_UUID,
          reason: 'Wallet hold placed inside payment transaction',
          oldValue: { availableBalance: '500.00', heldBalance: '0.00' },
          newValue: { availableBalance: '147.50', heldBalance: '352.50' },
        },
        txMock as unknown as DrizzleTx,
      );

      expect(txMock.insert).toHaveBeenCalledTimes(1);
      expect(txMock.insert).toHaveBeenCalledWith(auditLogs);
      expect(dbMock.insert).toHaveBeenCalledTimes(1);
      expect(Object.isFrozen(withTx)).toBe(true);
      expect(withTx.newValue).toEqual({
        availableBalance: '147.50',
        heldBalance: '352.50',
      });
    });

    it('handles System actor with and without tx and rejects invalid actorId combinations before persistence', async () => {
      const dbMock = createMockDrizzleExecutor();
      const txMock = createMockDrizzleExecutor();
      const repo = new AuditLogRepository(dbMock as unknown as DrizzleDb);
      const appendSpy = vi.spyOn(repo, 'append');
      const service = new AuditService(repo, () => FIXED_UTC_DATE);

      const sysWithTx = await service.logAction(
        {
          actorRole: AUDIT_ACTOR_ROLES.System,
          actionType: AUDIT_ACTION_TYPES.AccountBlock,
          targetEntity: AUDIT_TARGET_ENTITIES.User,
          targetId: TARGET_UUID,
          reason: 'Velocity limit exceeded (6 payment attempts in 60s)',
          oldValue: { isBlocked: false },
          newValue: { isBlocked: true },
        },
        txMock as unknown as DrizzleTx,
      );

      expect(sysWithTx.actorRole).toBe('System');
      expect(sysWithTx.actorId).toBeNull();
      expect(txMock.insert).toHaveBeenCalledTimes(1);

      let systemWithUuidErr: unknown;
      try {
        await service.logAction({
          actorRole: AUDIT_ACTOR_ROLES.System,
          actorId: ACTOR_UUID as unknown as null,
          actionType: AUDIT_ACTION_TYPES.MoneyMovement,
          targetEntity: AUDIT_TARGET_ENTITIES.Payment,
          targetId: TARGET_UUID,
          reason: 'Invalid System actorId must reject',
        });
      } catch (err) {
        systemWithUuidErr = err;
      }
      expect(systemWithUuidErr).toBeInstanceOf(ZodError);
      expect((systemWithUuidErr as ZodError).issues[0]?.path).toEqual([
        'actorId',
      ]);

      for (const role of [Role.Customer, Role.Agent, Role.Support, Role.Admin]) {
        let humanNullErr: unknown;
        try {
          await service.logAction({
            actorRole: role,
            actorId: null as unknown as string,
            actionType: AUDIT_ACTION_TYPES.MoneyMovement,
            targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
            targetId: TARGET_UUID,
            reason: 'Human role with null actorId must reject',
          });
        } catch (err) {
          humanNullErr = err;
        }
        expect(humanNullErr).toBeInstanceOf(ZodError);
        expect((humanNullErr as ZodError).issues[0]?.path).toEqual(['actorId']);
      }

      expect(appendSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('Rejection of missing or blank reason', () => {
    it.each([
      ['omitted (undefined)', undefined],
      ['null', null],
      ['empty string', ''],
      ['whitespace-only', '   \t\n  '],
    ])(
      'rejects %s reason (both without tx and with tx) without calling AuditLogRepository.append',
      async (_label, badReason) => {
        const dbMock = createMockDrizzleExecutor();
        const txMock = createMockDrizzleExecutor();
        const repo = new AuditLogRepository(dbMock as unknown as DrizzleDb);
        const appendSpy = vi.spyOn(repo, 'append');
        const service = new AuditService(repo, () => FIXED_UTC_DATE);

        const basePayload = {
          actorRole: Role.Admin,
          actorId: ACTOR_UUID,
          actionType: AUDIT_ACTION_TYPES.ConfigChange,
          targetEntity: AUDIT_TARGET_ENTITIES.SystemConfig,
          targetId: null,
          ...(badReason !== undefined ? { reason: badReason } : {}),
        } as unknown as Parameters<AuditService['logAction']>[0];

        let errWithoutTx: unknown;
        try {
          await service.logAction(basePayload);
        } catch (err) {
          errWithoutTx = err;
        }
        expect(errWithoutTx).toBeInstanceOf(ZodError);
        expect((errWithoutTx as ZodError).issues[0]?.path).toEqual(['reason']);

        let errWithTx: unknown;
        try {
          await service.logAction(basePayload, txMock as unknown as DrizzleTx);
        } catch (err) {
          errWithTx = err;
        }
        expect(errWithTx).toBeInstanceOf(ZodError);
        expect((errWithTx as ZodError).issues[0]?.path).toEqual(['reason']);

        expect(appendSpy).not.toHaveBeenCalled();
        expect(dbMock.insert).not.toHaveBeenCalled();
        expect(txMock.insert).not.toHaveBeenCalled();
      },
    );
  });

  describe('Sensitive data redaction before persistence', () => {
    it('strips and redacts sensitive fields from oldValue and newValue before calling AuditLogRepository.append', async () => {
      const append = vi.fn(
        async (log: NewAuditLog): Promise<AuditLog> => ({
          auditId: AUDIT_ROW_UUID,
          actorId: log.actorId ?? null,
          actorRole: log.actorRole,
          actionType: log.actionType,
          targetEntity: log.targetEntity,
          targetId: log.targetId ?? null,
          reason: log.reason ?? null,
          oldValue: log.oldValue ?? null,
          newValue: log.newValue ?? null,
          createdAt: log.createdAt ?? FIXED_UTC_DATE,
        }),
      );
      const repo = { append } as unknown as AuditLogRepository;
      const service = new AuditService(repo, () => FIXED_UTC_DATE);

      const jwt = `${Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url')}.${Buffer.from('{"sub":"u-1"}').toString('base64url')}.sig`;

      await service.logAction({
        actorRole: Role.Admin,
        actorId: ACTOR_UUID,
        actionType: AUDIT_ACTION_TYPES.ConfigChange,
        targetEntity: AUDIT_TARGET_ENTITIES.BillerAdapter,
        targetId: TARGET_UUID,
        reason: 'Updated ElectroCo adapter credentials',
        oldValue: {
          passwordHash:
            '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$RdescudvJCsgt3ub+b+dWRWJTmaaJObG',
          rawCardNumber: '4111111111111111',
          cardLast4: '1111',
          hmacSecret: 'old-secret',
          idempotencyKey: 'idem-old-1',
        },
        newValue: {
          password: 'PlainPassword123',
          jwtToken: jwt,
          ELECTROCO_SIGNING_SECRET: 'new-hmac-secret',
          authNote: `Bearer ${jwt} card 4532-0151-1283-0366`,
          requestPayloadHash: 'a'.repeat(64),
          availableBalance: '350.00',
        },
      });

      const persisted = append.mock.calls[0]?.[0];
      expect(persisted?.oldValue).toEqual({
        cardLast4: '1111',
        idempotencyKey: 'idem-old-1',
      });
      expect(persisted?.newValue).toEqual({
        authNote: `Bearer ${AUDIT_REDACTED_PLACEHOLDER} card ${AUDIT_REDACTED_PLACEHOLDER}`,
        requestPayloadHash: 'a'.repeat(64),
        availableBalance: '350.00',
      });
    });

    it('redacts secrets and high-liability PII across nested objects, arrays, and tx calls before persistence and return', async () => {
      const dbMock = createMockDrizzleExecutor();
      const txMock = createMockDrizzleExecutor();
      const repo = new AuditLogRepository(dbMock as unknown as DrizzleDb);
      const service = new AuditService(repo, () => FIXED_UTC_DATE);

      const jwt = `${Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url')}.${Buffer.from('{"sub":"u-1"}').toString('base64url')}.sig99`;
      const bcryptHash =
        '$2b$12$R9h/cIPz0gi.URNNX3kh2OPST9/PgBkqquzi.Ss7KIUgO2t0jWMUW';
      const pemKey =
        '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0\n-----END PRIVATE KEY-----';

      const returned = await service.logAction(
        {
          actorRole: Role.Support,
          actorId: ACTOR_UUID,
          actionType: AUDIT_ACTION_TYPES.AccountBlock,
          targetEntity: AUDIT_TARGET_ENTITIES.User,
          targetId: TARGET_UUID,
          reason: 'Blocked user after fraud alert',
          oldValue: {
            fullName: 'Sara Ahmed',
            phoneNumber: '+201001234567',
            nationalId: '29901011234567',
            ssn: '123-45-6789',
            passportNumber: 'A12345678',
            passwordHash: bcryptHash,
            referenceDigits: 4111111111111111,
            card: {
              number: '4532015112830366',
              cvv: '842',
              last4: '0366',
              brand: 'Visa',
            },
          },
          newValue: {
            isBlocked: true,
            dbUri: 'postgresql://paylink:TopSecretDbPass@db:5432/paylink',
            diagnosticBlob: pemKey,
            privateKey: pemKey,
            headers: {
              authorization: `Bearer ${jwt}`,
              'x-topupnet-signature': 'sha256=deadbeef',
              'x-electroco-timestamp': '1765840000',
            },
            events: [
              {
                note: `Inline password="Secret123!" card 5500 0055 5555 5559 key whsec_1234567890abcdef`,
                idempotencyKey: 'idem-fraud-1',
              },
            ],
          },
        },
        txMock as unknown as DrizzleTx,
      );

      const persistedRow = txMock.values.mock.calls[0]?.[0];
      const serialized = JSON.stringify({ persistedRow, returned });

      for (const secretOrPii of [
        '29901011234567',
        '123-45-6789',
        'A12345678',
        bcryptHash,
        '4111111111111111',
        '4532015112830366',
        '842',
        'TopSecretDbPass',
        'MIIEvQIBADANBgkqhkiG9w0',
        jwt,
        'deadbeef',
        'Secret123!',
        '5500 0055 5555 5559',
        'whsec_1234567890abcdef',
      ]) {
        expect(serialized).not.toContain(secretOrPii);
      }

      expect(returned.oldValue).toEqual({
        fullName: 'Sara Ahmed',
        phoneNumber: '+201001234567',
        referenceDigits: AUDIT_REDACTED_PLACEHOLDER,
        card: {
          last4: '0366',
          brand: 'Visa',
        },
      });
      expect(returned.newValue).toEqual({
        isBlocked: true,
        dbUri: `postgresql://paylink:${AUDIT_REDACTED_PLACEHOLDER}@db:5432/paylink`,
        diagnosticBlob: AUDIT_REDACTED_PLACEHOLDER,
        headers: {
          'x-electroco-timestamp': '1765840000',
        },
        events: [
          {
            note: `Inline password="${AUDIT_REDACTED_PLACEHOLDER}" card ${AUDIT_REDACTED_PLACEHOLDER} key ${AUDIT_REDACTED_PLACEHOLDER}`,
            idempotencyKey: 'idem-fraud-1',
          },
        ],
      });
    });
  });

  describe('Optional tx forwarding & atomic commit/rollback semantics', () => {
    it('forwards tx to AuditLogRepository -> tx.insert(auditLogs) when provided, and falls back to db.insert when omitted', async () => {
      const dbMock = createMockDrizzleExecutor();
      const txMock = createMockDrizzleExecutor();
      const repo = new AuditLogRepository(dbMock as unknown as DrizzleDb);
      const service = new AuditService(repo, () => FIXED_UTC_DATE);

      await service.logAction(
        {
          actorRole: Role.Customer,
          actorId: ACTOR_UUID,
          actionType: AUDIT_ACTION_TYPES.MoneyMovement,
          targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
          targetId: TARGET_UUID,
          reason: 'Atomic hold inside caller tx',
        },
        txMock as unknown as DrizzleTx,
      );

      expect(txMock.insert).toHaveBeenCalledTimes(1);
      expect(txMock.insert).toHaveBeenCalledWith(auditLogs);
      expect(dbMock.insert).not.toHaveBeenCalled();

      await service.logAction({
        actorRole: Role.Support,
        actorId: ACTOR_UUID,
        actionType: AUDIT_ACTION_TYPES.SupportLookup,
        targetEntity: AUDIT_TARGET_ENTITIES.Payment,
        targetId: TARGET_UUID,
        reason: 'Standalone support payment lookup',
      });

      expect(dbMock.insert).toHaveBeenCalledTimes(1);
      expect(dbMock.insert).toHaveBeenCalledWith(auditLogs);
    });

    it('commits atomically with caller mutation and rolls back both on caller error, validation failure, or DB failure', async () => {
      const committedOperations: Array<{ kind: string; payload: unknown }> =
        [];

      const makeSimulatedDb = () => {
        const transaction = async <T>(
          fn: (tx: DrizzleTx) => Promise<T>,
        ): Promise<T> => {
          const staged: Array<{ kind: string; payload: unknown }> = [];
          const txExec = createMockDrizzleExecutor((row) => {
            staged.push({ kind: 'audit', payload: row });
            return {
              auditId: AUDIT_ROW_UUID,
              actorId: row.actorId ?? null,
              actorRole: row.actorRole,
              actionType: row.actionType,
              targetEntity: row.targetEntity,
              targetId: row.targetId ?? null,
              reason: row.reason ?? null,
              oldValue: row.oldValue ?? null,
              newValue: row.newValue ?? null,
              createdAt: row.createdAt ?? FIXED_UTC_DATE,
            };
          });
          // Simulate caller domain write helper on tx
          const tx = Object.assign(txExec, {
            recordCallerMutation: (payload: unknown) => {
              staged.push({ kind: 'ledger', payload });
            },
          }) as unknown as DrizzleTx & {
            recordCallerMutation: (payload: unknown) => void;
          };

          const result = await fn(tx);
          committedOperations.push(...staged);
          return result;
        };

        return { transaction } as unknown as DrizzleDb;
      };

      const db = makeSimulatedDb();
      const repo = new AuditLogRepository(db);
      const service = new AuditService(repo, () => FIXED_UTC_DATE);

      // 1. Atomic commit: caller mutation + audit log commit together
      await db.transaction(async (tx) => {
        (
          tx as DrizzleTx & { recordCallerMutation: (p: unknown) => void }
        ).recordCallerMutation({ amount: '-352.50' });
        await service.logAction(
          {
            actorRole: Role.Customer,
            actorId: ACTOR_UUID,
            actionType: AUDIT_ACTION_TYPES.MoneyMovement,
            targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
            targetId: TARGET_UUID,
            reason: 'Payment hold placed',
          },
          tx,
        );
      });
      expect(committedOperations).toHaveLength(2);
      expect(committedOperations.map((op) => op.kind)).toEqual([
        'ledger',
        'audit',
      ]);

      // 2. Rollback when caller fails AFTER logAction succeeds inside same tx
      committedOperations.length = 0;
      await expect(
        db.transaction(async (tx) => {
          (
            tx as DrizzleTx & { recordCallerMutation: (p: unknown) => void }
          ).recordCallerMutation({ amount: '-100.00' });
          await service.logAction(
            {
              actorRole: Role.Customer,
              actorId: ACTOR_UUID,
              actionType: AUDIT_ACTION_TYPES.MoneyMovement,
              targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
              targetId: TARGET_UUID,
              reason: 'Hold before downstream failure',
            },
            tx,
          );
          throw new Error('Downstream constraint failure');
        }),
      ).rejects.toThrow('Downstream constraint failure');
      expect(committedOperations).toHaveLength(0);

      // 3. Rollback on invalid audit input (ZodError) before hitting DB
      const appendSpy = vi.spyOn(repo, 'append');
      await expect(
        db.transaction(async (tx) => {
          (
            tx as DrizzleTx & { recordCallerMutation: (p: unknown) => void }
          ).recordCallerMutation({ amount: '50.00' });
          await service.logAction(
            {
              actorRole: Role.Admin,
              actorId: ACTOR_UUID,
              actionType: AUDIT_ACTION_TYPES.ConfigChange,
              targetEntity: AUDIT_TARGET_ENTITIES.SystemConfig,
              targetId: null,
              reason: '   ', // invalid blank reason
            },
            tx,
          );
        }),
      ).rejects.toThrow(ZodError);
      expect(appendSpy).not.toHaveBeenCalled();
      expect(committedOperations).toHaveLength(0);

      // 4. Rollback when AuditLogRepository.append fails (never swallowed)
      appendSpy.mockRejectedValueOnce(new Error('DB write error'));
      await expect(
        db.transaction(async (tx) => {
          (
            tx as DrizzleTx & { recordCallerMutation: (p: unknown) => void }
          ).recordCallerMutation({ amount: '200.00' });
          await service.logAction(
            {
              actorRole: Role.Agent,
              actorId: ACTOR_UUID,
              actionType: AUDIT_ACTION_TYPES.MoneyMovement,
              targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
              targetId: TARGET_UUID,
              reason: 'Agent cash top-up',
            },
            tx,
          );
        }),
      ).rejects.toThrow('DB write error');
      expect(committedOperations).toHaveLength(0);
    });
  });

  describe('Append-only contract & NestJS DI via AuditModule', () => {
    it('exposes logAction only and has no update or delete mutation methods', () => {
      const proto = AuditService.prototype as unknown as Record<
        string,
        unknown
      >;
      expect(typeof proto.logAction).toBe('function');
      expect(proto.update).toBeUndefined();
      expect(proto.patch).toBeUndefined();
      expect(proto.modify).toBeUndefined();
      expect(proto.delete).toBeUndefined();
      expect(proto.remove).toBeUndefined();
      expect(proto.clear).toBeUndefined();
      expect(proto.truncate).toBeUndefined();
    });

    it('resolves and exports AuditService and AuditLogRepository via AuditModule DI with optional AUDIT_CLOCK override', async () => {
      const dbMock = createMockDrizzleExecutor();
      const injectedClock: AuditClock = () => FIXED_UTC_DATE;

      const moduleRef = await Test.createTestingModule({
        imports: [AuditModule],
      })
        .useMocker((token) => {
          if (token === getDrizzleToken()) {
            return dbMock as unknown as DrizzleDb;
          }
          if (token === AUDIT_CLOCK) {
            return injectedClock;
          }
          return undefined;
        })
        .compile();

      const auditService = moduleRef.get(AuditService);
      const auditRepo = moduleRef.get(AuditLogRepository);

      expect(auditService).toBeInstanceOf(AuditService);
      expect(auditRepo).toBeInstanceOf(AuditLogRepository);

      const saved = await auditService.logAction({
        actorRole: AUDIT_ACTOR_ROLES.System,
        actionType: AUDIT_ACTION_TYPES.ReconciliationResolution,
        targetEntity: AUDIT_TARGET_ENTITIES.Payment,
        targetId: TARGET_UUID,
        reason: 'Matched during nightly settlement reconciliation',
      });

      expect(dbMock.insert).toHaveBeenCalledWith(auditLogs);
      expect(saved.createdAt).toEqual(FIXED_UTC_DATE);
    });
  });
});
