export { AuditModule } from './audit.module.js';
export { AuditService } from './audit.service.js';
export { AuditLogRepository } from './repositories/audit-log.repository.js';

export {
  AUDIT_ACTION_TYPES,
  AUDIT_ACTOR_ROLES,
  AUDIT_CLOCK,
  AUDIT_REDACTED_PLACEHOLDER,
  AUDIT_SERVICE,
  AUDIT_TARGET_ENTITIES,
  AUDIT_USER_ROLES,
  MAX_AUDIT_ACTION_TYPE_LENGTH,
  MAX_AUDIT_ACTOR_ROLE_LENGTH,
  MAX_AUDIT_REASON_LENGTH,
  MAX_AUDIT_SNAPSHOT_DEPTH,
  MAX_AUDIT_TARGET_ENTITY_LENGTH,
  type AuditActorRole,
  type AuditUserRole,
  type KnownAuditActionType,
  type KnownAuditTargetEntity,
} from './constants/audit.constants.js';

export {
  auditActionTypeSchema,
  auditActorRoleSchema,
  auditReasonSchema,
  auditSnapshotSchema,
  auditTargetEntitySchema,
  auditUserRoleSchema,
  logActionInputSchema,
  systemLogActionInputSchema,
  userLogActionInputSchema,
  type AuditJsonPrimitive,
  type AuditJsonValue,
  type AuditSnapshot,
  type AuditTransaction,
  type LogActionInput,
  type ParsedLogActionInput,
  type SystemLogActionInput,
  type UserLogActionInput,
} from './dto/log-action.dto.js';

export type {
  AuditClock,
  IAppendOnlyAuditService,
  ImmutableAuditLog,
  ReadonlyAuditJsonValue,
  ReadonlyAuditSnapshot,
} from './interfaces/audit-service.interface.js';
