import type { AuditLog } from '../../../database/schema/index.js';
import type {
  ImmutableAuditLog,
  ReadonlyAuditJsonValue,
  ReadonlyAuditSnapshot,
} from '../interfaces/audit-service.interface.js';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function freezeCloneValue(
  value: unknown,
  ancestors: WeakSet<object>,
): ReadonlyAuditJsonValue {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      throw new RangeError('Cannot freeze circular reference in audit snapshot');
    }
    ancestors.add(value);
    const cloned = value.map((item) => freezeCloneValue(item, ancestors));
    ancestors.delete(value);
    return Object.freeze(cloned);
  }

  if (isPlainRecord(value)) {
    return freezeCloneRecord(value, ancestors);
  }

  return null;
}

function freezeCloneRecord(
  record: Record<string, unknown>,
  ancestors: WeakSet<object>,
): ReadonlyAuditSnapshot {
  if (ancestors.has(record)) {
    throw new RangeError('Cannot freeze circular reference in audit snapshot');
  }

  ancestors.add(record);
  const frozen: Record<string, ReadonlyAuditJsonValue> = {};

  for (const [key, entryValue] of Object.entries(record)) {
    if (entryValue === undefined) {
      continue;
    }
    Object.defineProperty(frozen, key, {
      value: freezeCloneValue(entryValue, ancestors),
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }

  ancestors.delete(record);
  return Object.freeze(frozen);
}

/**
 * Recursively clones and freezes an audit snapshot object so callers cannot
 * mutate persisted snapshot data in memory.
 */
export function deepFreezeSnapshot(
  snapshot: Record<string, unknown>,
): ReadonlyAuditSnapshot {
  return freezeCloneRecord(snapshot, new WeakSet<object>());
}

/**
 * Returns a deeply frozen defensive copy of an `AuditLog` record.
 */
export function deepFreezeAuditLog(log: AuditLog): ImmutableAuditLog {
  const createdAt =
    log.createdAt instanceof Date
      ? new Date(log.createdAt.getTime())
      : new Date(log.createdAt);

  return Object.freeze({
    auditId: log.auditId,
    actorId: log.actorId,
    actorRole: log.actorRole,
    actionType: log.actionType,
    targetEntity: log.targetEntity,
    targetId: log.targetId,
    reason: log.reason,
    oldValue: log.oldValue ? deepFreezeSnapshot(log.oldValue) : null,
    newValue: log.newValue ? deepFreezeSnapshot(log.newValue) : null,
    createdAt,
  });
}
