import type { AuditLog } from '../../../database/schema/index.js';
import type {
  AuditJsonPrimitive,
  AuditTransaction,
  LogActionInput,
} from '../dto/log-action.dto.js';

export type AuditClock = () => Date;

export type ReadonlyAuditJsonValue =
  | AuditJsonPrimitive
  | readonly ReadonlyAuditJsonValue[]
  | { readonly [key: string]: ReadonlyAuditJsonValue };

export type ReadonlyAuditSnapshot = Readonly<
  Record<string, ReadonlyAuditJsonValue>
>;

export type ImmutableAuditLog = Readonly<
  Omit<AuditLog, 'oldValue' | 'newValue'>
> & {
  readonly oldValue: ReadonlyAuditSnapshot | null;
  readonly newValue: ReadonlyAuditSnapshot | null;
};

/**
 * Strictly append-only contract for `AuditService`.
 * Exposes only `logAction` — never update, patch, or delete operations.
 */
export interface IAppendOnlyAuditService {
  logAction(
    input: LogActionInput,
    tx?: AuditTransaction,
  ): Promise<ImmutableAuditLog>;
}
