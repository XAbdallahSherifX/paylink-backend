import { z } from 'zod';
import type { DbExecutor } from '../../../database/db.types.js';
import {
  AUDIT_ACTOR_ROLES,
  AUDIT_USER_ROLES,
  MAX_AUDIT_ACTION_TYPE_LENGTH,
  MAX_AUDIT_REASON_LENGTH,
  MAX_AUDIT_SNAPSHOT_DEPTH,
  MAX_AUDIT_TARGET_ENTITY_LENGTH,
} from '../constants/audit.constants.js';
import {
  redactAuditSnapshot,
  redactAuditString,
} from '../utils/audit-redactor.util.js';

export type AuditJsonPrimitive = string | number | boolean | null;
export type AuditJsonValue =
  | AuditJsonPrimitive
  | AuditJsonValue[]
  | { [key: string]: AuditJsonValue };
export type AuditSnapshot = Record<string, AuditJsonValue>;

/**
 * Optional Drizzle database executor/transaction handle passed to
 * `AuditService.logAction(input, tx?)` so audit entries commit atomically
 * inside the caller's ACID transaction.
 */
export type AuditTransaction = DbExecutor;

const ACTION_TYPE_FORMAT_REGEX = /^[A-Za-z][A-Za-z0-9_.:-]*$/;
const TARGET_ENTITY_FORMAT_REGEX = /^[A-Za-z][A-Za-z0-9_.-]*$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function addSnapshotIssue(
  ctx: z.RefinementCtx,
  path: (string | number)[],
  message: string,
): void {
  ctx.addIssue({
    code: 'custom',
    path,
    message,
  });
}

function validateSnapshotValue(
  value: unknown,
  path: (string | number)[],
  depth: number,
  ancestors: WeakSet<object>,
  ctx: z.RefinementCtx,
): void {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    return;
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      addSnapshotIssue(
        ctx,
        path,
        'Snapshot numbers must be finite (NaN and Infinity are not JSON-serializable)',
      );
    }
    return;
  }

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      addSnapshotIssue(ctx, path, 'Snapshot Date values must be valid dates');
    }
    return;
  }

  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      addSnapshotIssue(ctx, path, 'Circular reference detected in snapshot');
      return;
    }
    if (depth > MAX_AUDIT_SNAPSHOT_DEPTH) {
      addSnapshotIssue(
        ctx,
        path,
        `Snapshot exceeds maximum nesting depth of ${MAX_AUDIT_SNAPSHOT_DEPTH}`,
      );
      return;
    }
    ancestors.add(value);
    for (let index = 0; index < value.length; index += 1) {
      const item = value[index];
      if (item === undefined) {
        addSnapshotIssue(
          ctx,
          [...path, index],
          'Snapshot arrays cannot contain undefined elements',
        );
        continue;
      }
      validateSnapshotValue(item, [...path, index], depth + 1, ancestors, ctx);
    }
    ancestors.delete(value);
    return;
  }

  if (isPlainObject(value)) {
    if (ancestors.has(value)) {
      addSnapshotIssue(ctx, path, 'Circular reference detected in snapshot');
      return;
    }
    if (depth > MAX_AUDIT_SNAPSHOT_DEPTH) {
      addSnapshotIssue(
        ctx,
        path,
        `Snapshot exceeds maximum nesting depth of ${MAX_AUDIT_SNAPSHOT_DEPTH}`,
      );
      return;
    }
    ancestors.add(value);
    for (const [key, entryValue] of Object.entries(value)) {
      if (entryValue === undefined) {
        continue;
      }
      validateSnapshotValue(
        entryValue,
        [...path, key],
        depth + 1,
        ancestors,
        ctx,
      );
    }
    ancestors.delete(value);
    return;
  }

  addSnapshotIssue(
    ctx,
    path,
    'Snapshot values must be JSON-serializable primitives, arrays, plain objects, or valid Dates',
  );
}

function validateSnapshotRecord(
  record: Record<string, unknown>,
  ctx: z.RefinementCtx,
): void {
  const ancestors = new WeakSet<object>();
  ancestors.add(record);
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) {
      continue;
    }
    validateSnapshotValue(value, [key], 1, ancestors, ctx);
  }
  ancestors.delete(record);
}

function cloneAndNormalizeSnapshotValue(value: unknown): AuditJsonValue {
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
    return value.map((item) => cloneAndNormalizeSnapshotValue(item));
  }

  return cloneAndNormalizeSnapshotRecord(value as Record<string, unknown>);
}

function cloneAndNormalizeSnapshotRecord(
  record: Record<string, unknown>,
): AuditSnapshot {
  const cloned: AuditSnapshot = {};
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) {
      continue;
    }
    // Use defineProperty so keys like "__proto__" remain plain data properties.
    Object.defineProperty(cloned, key, {
      value: cloneAndNormalizeSnapshotValue(value),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return cloned;
}

export const auditUserRoleSchema = z.enum(AUDIT_USER_ROLES);

export const auditActorRoleSchema = z.enum([
  AUDIT_ACTOR_ROLES.Customer,
  AUDIT_ACTOR_ROLES.Agent,
  AUDIT_ACTOR_ROLES.Support,
  AUDIT_ACTOR_ROLES.Admin,
  AUDIT_ACTOR_ROLES.System,
]);

export const auditActionTypeSchema = z
  .string()
  .trim()
  .min(1, 'actionType must not be empty')
  .max(
    MAX_AUDIT_ACTION_TYPE_LENGTH,
    `actionType must not exceed ${MAX_AUDIT_ACTION_TYPE_LENGTH} characters`,
  )
  .regex(
    ACTION_TYPE_FORMAT_REGEX,
    'actionType must start with a letter and contain only letters, digits, "_", ".", ":", or "-"',
  );

export const auditTargetEntitySchema = z
  .string()
  .trim()
  .min(1, 'targetEntity must not be empty')
  .max(
    MAX_AUDIT_TARGET_ENTITY_LENGTH,
    `targetEntity must not exceed ${MAX_AUDIT_TARGET_ENTITY_LENGTH} characters`,
  )
  .regex(
    TARGET_ENTITY_FORMAT_REGEX,
    'targetEntity must start with a letter and contain only letters, digits, "_", ".", or "-"',
  );

export const auditReasonSchema = z
  .string()
  .trim()
  .min(1, 'reason is mandatory and must not be empty')
  .max(
    MAX_AUDIT_REASON_LENGTH,
    `reason must not exceed ${MAX_AUDIT_REASON_LENGTH} characters`,
  )
  .transform((reason) => redactAuditString(reason));

/**
 * Validates, defensively deep-clones, and redacts sensitive data from JSONB
 * snapshot payloads (`oldValue` / `newValue`) prior to persistence.
 */
export const auditSnapshotSchema = z
  .custom<Record<string, unknown>>(
    isPlainObject,
    'Snapshot must be a plain JSON-serializable object',
  )
  .superRefine((record, ctx) => validateSnapshotRecord(record, ctx))
  .transform(
    (record): AuditSnapshot =>
      redactAuditSnapshot(cloneAndNormalizeSnapshotRecord(record)),
  );

const sharedLogActionFields = {
  actionType: auditActionTypeSchema,
  targetEntity: auditTargetEntitySchema,
  targetId: z.uuid('targetId must be a valid UUID').nullable(),
  reason: auditReasonSchema,
  oldValue: auditSnapshotSchema
    .nullable()
    .optional()
    .transform((value): AuditSnapshot | null => value ?? null),
  newValue: auditSnapshotSchema
    .nullable()
    .optional()
    .transform((value): AuditSnapshot | null => value ?? null),
};

export const userLogActionInputSchema = z.strictObject({
  actorRole: auditUserRoleSchema,
  actorId: z.uuid('actorId must be a valid UUID'),
  ...sharedLogActionFields,
});

export const systemLogActionInputSchema = z.strictObject({
  actorRole: z.literal(AUDIT_ACTOR_ROLES.System),
  actorId: z
    .null('actorId must be null for automated System actions')
    .optional()
    .transform(() => null),
  ...sharedLogActionFields,
});

/**
 * Strict discriminated-union input schema for `AuditService.logAction(input, tx?)`.
 * Enforces a valid UUID `actorId` for human/API roles and `null` (or omitted -> `null`)
 * for automated `System` actions, plus mandatory non-empty `reason` and deep-cloned,
 * sensitive-data-redacted JSON-safe `oldValue` / `newValue` snapshots.
 */
export const logActionInputSchema = z.discriminatedUnion('actorRole', [
  userLogActionInputSchema,
  systemLogActionInputSchema,
]);

export type UserLogActionInput = z.input<typeof userLogActionInputSchema>;
export type SystemLogActionInput = z.input<typeof systemLogActionInputSchema>;
export type LogActionInput = z.input<typeof logActionInputSchema>;
export type ParsedLogActionInput = z.output<typeof logActionInputSchema>;
