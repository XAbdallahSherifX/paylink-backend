import { getDrizzleToken } from '@nestjs/drizzle';
import { Test } from '@nestjs/testing';
import { vi } from 'vitest';
import { Role } from '../../../common/enums/role.enum.js';
import type { DrizzleDb, DrizzleTx } from '../../../database/db.types.js';
import {
  auditLogs,
  type AuditLog,
  type NewAuditLog,
} from '../../../database/schema/index.js';
import { AuditModule } from '../audit.module.js';
import { AuditService } from '../audit.service.js';
import {
  AUDIT_ACTION_TYPES,
  AUDIT_ACTOR_ROLES,
  AUDIT_TARGET_ENTITIES,
} from '../constants/audit.constants.js';
import type {
  IAppendOnlyAuditService,
  ImmutableAuditLog,
} from '../interfaces/audit-service.interface.js';
import { AuditLogRepository } from '../repositories/audit-log.repository.js';
import {
  deepFreezeAuditLog,
  deepFreezeSnapshot,
} from '../utils/audit-immutability.util.js';

const ACTOR_UUID = '00000000-0000-4000-8000-000000000001';
const TARGET_UUID = '00000000-0000-4000-8000-000000000002';
const AUDIT_ROW_UUID_1 = '00000000-0000-4000-8000-000000000091';
const AUDIT_ROW_UUID_2 = '00000000-0000-4000-8000-000000000092';
const FIXED_UTC_DATE = new Date('2026-12-16T00:40:00.000Z');

const MUTATION_METHOD_PATTERN =
  /^(update|patch|upsert|edit|modify|set|replace|delete|remove|destroy|drop|purge|clear|truncate|reset|overwrite)/i;

function createAppendOnlyExecutorMock() {
  let seq = 0;
  const returning = vi.fn<() => Promise<AuditLog[]>>(async () => []);
  const values = vi.fn((row: NewAuditLog) => {
    seq += 1;
    const auditId = seq === 1 ? AUDIT_ROW_UUID_1 : AUDIT_ROW_UUID_2;
    returning.mockResolvedValueOnce([
      {
        auditId,
        actorId: row.actorId ?? null,
        actorRole: row.actorRole,
        actionType: row.actionType,
        targetEntity: row.targetEntity,
        targetId: row.targetId ?? null,
        reason: row.reason ?? null,
        oldValue: row.oldValue ?? null,
        newValue: row.newValue ?? null,
        createdAt: row.createdAt ?? FIXED_UTC_DATE,
      },
    ]);
    return { returning };
  });

  const insert = vi.fn((_table: unknown) => ({ values }));
  const update = vi.fn(() => {
    throw new Error('Forbidden: audit_logs cannot be updated');
  });
  const del = vi.fn(() => {
    throw new Error('Forbidden: audit_logs cannot be deleted');
  });

  return { insert, update, delete: del, values, returning };
}

describe('AuditService Immutability Enforcement', () => {
  describe('Strict public API surface & encapsulation', () => {
    it('exposes only logAction on AuditService.prototype with zero private helper leaks or mutating methods', () => {
      const protoMethods = Object.getOwnPropertyNames(
        AuditService.prototype,
      ).filter((name) => name !== 'constructor');

      expect(protoMethods).toEqual(['logAction']);
      for (const method of protoMethods) {
        expect(method).not.toMatch(MUTATION_METHOD_PATTERN);
      }
    });

    it('keeps internal repository and clock strictly encapsulated via ECMAScript private fields', () => {
      const dbMock = createAppendOnlyExecutorMock();
      const repo = new AuditLogRepository(dbMock as unknown as DrizzleDb);
      const service = new AuditService(repo, () => FIXED_UTC_DATE);

      expect(Object.getOwnPropertyNames(service)).toEqual([]);
    });

    it('ensures AuditLogRepository exposes only append and findByTarget with zero mutating/delete methods', () => {
      const repoMethods = Object.getOwnPropertyNames(
        AuditLogRepository.prototype,
      ).filter((name) => name !== 'constructor');

      expect(repoMethods).toEqual(['append', 'findByTarget']);
      for (const method of repoMethods) {
        expect(method).not.toMatch(MUTATION_METHOD_PATTERN);
      }
    });
  });

  describe('Append-only database execution', () => {
    it('invokes only insert(auditLogs) and never update or delete on db or tx, even for repeated targets', async () => {
      const dbMock = createAppendOnlyExecutorMock();
      const txMock = createAppendOnlyExecutorMock();
      const repo = new AuditLogRepository(dbMock as unknown as DrizzleDb);
      const service = new AuditService(repo, () => FIXED_UTC_DATE);

      const first = await service.logAction(
        {
          actorRole: Role.Admin,
          actorId: ACTOR_UUID,
          actionType: AUDIT_ACTION_TYPES.ConfigChange,
          targetEntity: AUDIT_TARGET_ENTITIES.SystemConfig,
          targetId: TARGET_UUID,
          reason: 'First fee update',
          oldValue: { fee: '2.50' },
          newValue: { fee: '3.00' },
        },
        txMock as unknown as DrizzleTx,
      );

      const second = await service.logAction(
        {
          actorRole: Role.Admin,
          actorId: ACTOR_UUID,
          actionType: AUDIT_ACTION_TYPES.ConfigChange,
          targetEntity: AUDIT_TARGET_ENTITIES.SystemConfig,
          targetId: TARGET_UUID,
          reason: 'Second fee update appends a new audit row',
          oldValue: { fee: '3.00' },
          newValue: { fee: '3.50' },
        },
        txMock as unknown as DrizzleTx,
      );

      expect(txMock.insert).toHaveBeenCalledTimes(2);
      expect(txMock.insert).toHaveBeenNthCalledWith(1, auditLogs);
      expect(txMock.insert).toHaveBeenNthCalledWith(2, auditLogs);
      expect(txMock.update).not.toHaveBeenCalled();
      expect(txMock.delete).not.toHaveBeenCalled();
      expect(dbMock.insert).not.toHaveBeenCalled();
      expect(dbMock.update).not.toHaveBeenCalled();
      expect(dbMock.delete).not.toHaveBeenCalled();
      expect(first.auditId).not.toBe(second.auditId);
    });
  });

  describe('Deep runtime immutability of returned ImmutableAuditLog', () => {
    it('returns a deeply frozen ImmutableAuditLog whose top-level fields and nested snapshots reject mutation', async () => {
      const rawOldValue = {
        status: 'Pending',
        nested: { tags: ['initial'] },
      };
      const rawNewValue = {
        status: 'Approved',
        items: [{ amount: '352.50' }],
      };
      const rawCreatedAt = new Date('2026-12-16T00:40:00.000Z');
      const repoRecord: AuditLog = {
        auditId: AUDIT_ROW_UUID_1,
        actorId: ACTOR_UUID,
        actorRole: Role.Support,
        actionType: AUDIT_ACTION_TYPES.RefundApproval,
        targetEntity: AUDIT_TARGET_ENTITIES.RefundRequest,
        targetId: TARGET_UUID,
        reason: 'Verified biller failure',
        oldValue: rawOldValue,
        newValue: rawNewValue,
        createdAt: rawCreatedAt,
      };

      const repo = {
        append: vi.fn(async () => repoRecord),
      } as unknown as AuditLogRepository;
      const service = new AuditService(repo, () => FIXED_UTC_DATE);

      const result = await service.logAction({
        actorRole: Role.Support,
        actorId: ACTOR_UUID,
        actionType: AUDIT_ACTION_TYPES.RefundApproval,
        targetEntity: AUDIT_TARGET_ENTITIES.RefundRequest,
        targetId: TARGET_UUID,
        reason: 'Verified biller failure',
        oldValue: rawOldValue,
        newValue: rawNewValue,
      });

      // Top-level and nested snapshots are deeply frozen
      expect(Object.isFrozen(result)).toBe(true);
      expect(Object.isFrozen(result.oldValue)).toBe(true);
      expect(Object.isFrozen(result.newValue)).toBe(true);
      expect(Object.isFrozen(result.oldValue?.nested)).toBe(true);
      const frozenNested = result.oldValue?.nested as
        | { tags: string[] }
        | undefined;
      expect(Object.isFrozen(frozenNested?.tags)).toBe(true);
      expect(Object.isFrozen(result.newValue?.items)).toBe(true);
      const frozenItems = result.newValue?.items as
        | readonly unknown[]
        | undefined;
      expect(Object.isFrozen(frozenItems?.[0])).toBe(true);

      // Runtime writes throw TypeError in strict mode
      expect(() => {
        (result as { reason: string }).reason = 'tampered';
      }).toThrow(TypeError);
      expect(() => {
        (result as { actorRole: string }).actorRole = 'Admin';
      }).toThrow(TypeError);
      expect(() => {
        (result as { oldValue: unknown }).oldValue = null;
      }).toThrow(TypeError);
      expect(() => {
        (result.oldValue as Record<string, unknown>).status = 'Tampered';
      }).toThrow(TypeError);
      expect(() => {
        frozenNested?.tags.push('tampered');
      }).toThrow(TypeError);

      // Post-return mutations on repo's raw objects do NOT affect frozen result
      rawOldValue.status = 'MutatedOutside';
      rawOldValue.nested.tags.push('mutated');
      rawCreatedAt.setUTCFullYear(1999);

      expect(result.oldValue?.status).toBe('Pending');
      expect(frozenNested?.tags).toEqual(['initial']);
      expect(result.createdAt.toISOString()).toBe('2026-12-16T00:40:00.000Z');
    });

    it('deepFreezeAuditLog and deepFreezeSnapshot handle null snapshots, null-proto objects, DAGs, and own __proto__', () => {
      const nullProto = Object.create(null) as Record<string, unknown>;
      nullProto.k = 'v';
      const sharedLeaf = { currency: 'EGP' };

      const input: Record<string, unknown> = {
        empty: {},
        sharedA: sharedLeaf,
        sharedB: sharedLeaf,
        nullProto,
      };
      Object.defineProperty(input, '__proto__', {
        value: { injected: true },
        enumerable: true,
        configurable: true,
        writable: true,
      });

      const frozenSnap = deepFreezeSnapshot(input);
      expect(Object.getPrototypeOf(frozenSnap)).toBe(Object.prototype);
      expect(Object.isFrozen(frozenSnap)).toBe(true);
      expect(Object.isFrozen(frozenSnap.sharedA)).toBe(true);
      expect(Object.isFrozen(frozenSnap.nullProto)).toBe(true);
      expect(
        Object.isFrozen(
          Object.getOwnPropertyDescriptor(frozenSnap, '__proto__')?.value,
        ),
      ).toBe(true);

      const frozenNullLog = deepFreezeAuditLog({
        auditId: AUDIT_ROW_UUID_1,
        actorId: null,
        actorRole: AUDIT_ACTOR_ROLES.System,
        actionType: AUDIT_ACTION_TYPES.MoneyMovement,
        targetEntity: AUDIT_TARGET_ENTITIES.Payment,
        targetId: TARGET_UUID,
        reason: 'Null snapshots check',
        oldValue: null,
        newValue: null,
        createdAt: FIXED_UTC_DATE,
      });

      expect(Object.isFrozen(frozenNullLog)).toBe(true);
      expect(frozenNullLog.oldValue).toBeNull();
      expect(frozenNullLog.newValue).toBeNull();
    });

    it('deepFreezeSnapshot handles embedded Date, undefined entries, circular references, and AuditLogRepository.findByTarget', async () => {
      const frozenWithDate = deepFreezeSnapshot({
        at: FIXED_UTC_DATE,
        omitted: undefined,
      });
      expect(frozenWithDate.at).toBe('2026-12-16T00:40:00.000Z');
      expect('omitted' in frozenWithDate).toBe(false);

      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      expect(() => deepFreezeSnapshot(cyclic)).toThrow(RangeError);

      const cyclicArr: unknown[] = [];
      cyclicArr.push(cyclicArr);
      expect(() => deepFreezeSnapshot({ list: cyclicArr })).toThrow(RangeError);

      const sampleRows: AuditLog[] = [
        {
          auditId: AUDIT_ROW_UUID_1,
          actorId: ACTOR_UUID,
          actorRole: Role.Admin,
          actionType: AUDIT_ACTION_TYPES.ConfigChange,
          targetEntity: AUDIT_TARGET_ENTITIES.SystemConfig,
          targetId: TARGET_UUID,
          reason: 'Read test',
          oldValue: null,
          newValue: null,
          createdAt: FIXED_UTC_DATE,
        },
      ];
      const makeSelectExec = () => {
        const orderBy = vi.fn().mockResolvedValue(sampleRows);
        const where = vi.fn().mockReturnValue({ orderBy });
        const from = vi.fn().mockReturnValue({ where });
        const select = vi.fn().mockReturnValue({ from });
        return { select, where, orderBy };
      };
      const dbExec = makeSelectExec();
      const txExec = makeSelectExec();
      const repo = new AuditLogRepository(dbExec as unknown as DrizzleDb);

      await expect(
        repo.findByTarget(AUDIT_TARGET_ENTITIES.SystemConfig, TARGET_UUID),
      ).resolves.toEqual(sampleRows);
      expect(dbExec.select).toHaveBeenCalledTimes(1);

      await expect(
        repo.findByTarget(
          AUDIT_TARGET_ENTITIES.SystemConfig,
          TARGET_UUID,
          txExec as unknown as DrizzleTx,
        ),
      ).resolves.toEqual(sampleRows);
      expect(txExec.select).toHaveBeenCalledTimes(1);
    });
  });

  describe('NestJS DI, spyability, and compile-time IAppendOnlyAuditService contract', () => {
    it('resolves AuditService via AuditModule DI, preserves vi.spyOn compatibility, and satisfies IAppendOnlyAuditService', async () => {
      const dbMock = createAppendOnlyExecutorMock();
      const moduleRef = await Test.createTestingModule({
        imports: [AuditModule],
      })
        .useMocker((token) => {
          if (token === getDrizzleToken()) {
            return dbMock as unknown as DrizzleDb;
          }
          return undefined;
        })
        .compile();

      const auditService = moduleRef.get(AuditService);
      const appendOnly: IAppendOnlyAuditService = auditService;
      const logActionSpy = vi.spyOn(auditService, 'logAction');

      const result: ImmutableAuditLog = await appendOnly.logAction({
        actorRole: Role.Customer,
        actorId: ACTOR_UUID,
        actionType: AUDIT_ACTION_TYPES.MoneyMovement,
        targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
        targetId: TARGET_UUID,
        reason: 'Customer wallet top-up',
      });

      // Compile-time check: ImmutableAuditLog remains assignable to Drizzle AuditLog
      const asDrizzleRow: AuditLog = result;
      expect(asDrizzleRow.auditId).toBe(AUDIT_ROW_UUID_1);
      expect(logActionSpy).toHaveBeenCalledTimes(1);
    });
  });
});
