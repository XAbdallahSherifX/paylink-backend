import { Role } from '../../../common/enums/role.enum.js';

/**
 * Column and validation length limits aligned with `audit_logs`
 * (`src/database/schema/audit.schema.ts`).
 */
export const MAX_AUDIT_ACTOR_ROLE_LENGTH = 50;
export const MAX_AUDIT_ACTION_TYPE_LENGTH = 100;
export const MAX_AUDIT_TARGET_ENTITY_LENGTH = 100;
export const MAX_AUDIT_REASON_LENGTH = 1000;
export const MAX_AUDIT_SNAPSHOT_DEPTH = 20;

export const AUDIT_REDACTED_PLACEHOLDER = '[REDACTED]' as const;

/**
 * Optional DI token for injecting a deterministic UTC clock (`() => Date`)
 * into `AuditService` for testing. Defaults to `() => new Date()`.
 */
export const AUDIT_CLOCK = Symbol('AUDIT_CLOCK');

/**
 * Optional DI token for interface-based injection of `IAppendOnlyAuditService`
 * (aliased via `useExisting: AuditService` in `AuditModule`).
 */
export const AUDIT_SERVICE = Symbol('AUDIT_SERVICE');

/**
 * Valid actor roles permitted in `audit_logs.actor_role`:
 * all authenticated `Role` values plus `'System'` for automated background/callback actions.
 */
export const AUDIT_ACTOR_ROLES = {
  Customer: Role.Customer,
  Agent: Role.Agent,
  Support: Role.Support,
  Admin: Role.Admin,
  System: 'System',
} as const;

export type AuditActorRole =
  (typeof AUDIT_ACTOR_ROLES)[keyof typeof AUDIT_ACTOR_ROLES];

/**
 * Human/API actor roles that strictly require a non-null `actorId` UUID.
 */
export const AUDIT_USER_ROLES = [
  AUDIT_ACTOR_ROLES.Customer,
  AUDIT_ACTOR_ROLES.Agent,
  AUDIT_ACTOR_ROLES.Support,
  AUDIT_ACTOR_ROLES.Admin,
] as const;

export type AuditUserRole = (typeof AUDIT_USER_ROLES)[number];

/**
 * Canonical audit action types covering financial movements, administrative
 * configuration changes, support actions, and automated system workflows.
 */
export const AUDIT_ACTION_TYPES = {
  MoneyMovement: 'MoneyMovement',
  AccountBlock: 'AccountBlock',
  AccountUnblock: 'AccountUnblock',
  AccountCreation: 'AccountCreation',
  VerificationUpgrade: 'VerificationUpgrade',
  BillerCatalogChange: 'BillerCatalogChange',
  ConfigChange: 'ConfigChange',
  SupportLookup: 'SupportLookup',
  RefundApproval: 'RefundApproval',
  RefundRejection: 'RefundRejection',
  ReconciliationResolution: 'ReconciliationResolution',
  CallbackRejected: 'CallbackRejected',
} as const;

export type KnownAuditActionType =
  (typeof AUDIT_ACTION_TYPES)[keyof typeof AUDIT_ACTION_TYPES];

/**
 * Canonical target entity names recorded in `audit_logs.target_entity`.
 */
export const AUDIT_TARGET_ENTITIES = {
  User: 'user',
  Wallet: 'wallet',
  WalletTopUp: 'wallet_topup',
  LedgerEntry: 'ledger_entry',
  PlatformAccount: 'platform_account',
  PlatformLedgerEntry: 'platform_ledger_entry',
  Payment: 'payment',
  RefundRequest: 'refund_request',
  Biller: 'biller',
  BillerService: 'biller_service',
  BillerAdapter: 'biller_adapter',
  Promotion: 'promotion',
  SettlementFile: 'settlement_file',
  ReconciliationItem: 'reconciliation_item',
  SystemConfig: 'system_config',
} as const;

export type KnownAuditTargetEntity =
  (typeof AUDIT_TARGET_ENTITIES)[keyof typeof AUDIT_TARGET_ENTITIES];
