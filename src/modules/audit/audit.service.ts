import { Inject, Injectable, Optional } from '@nestjs/common';
import type { NewAuditLog } from '../../database/schema/index.js';
import { AUDIT_CLOCK } from './constants/audit.constants.js';
import {
  logActionInputSchema,
  type AuditTransaction,
  type LogActionInput,
} from './dto/log-action.dto.js';
import type {
  AuditClock,
  IAppendOnlyAuditService,
  ImmutableAuditLog,
} from './interfaces/audit-service.interface.js';
import { AuditLogRepository } from './repositories/audit-log.repository.js';
import { deepFreezeAuditLog } from './utils/audit-immutability.util.js';

export type {
  AuditClock,
  IAppendOnlyAuditService,
  ImmutableAuditLog,
} from './interfaces/audit-service.interface.js';

/**
 * Shared append-only service for recording immutable audit log entries
 * atomically inside the caller's ACID database transaction.
 *
 * Exposes exclusively `logAction(input, tx?)` and uses ECMAScript private
 * fields so callers cannot access internal dependencies or invoke update/delete
 * operations at compile time or runtime.
 */
@Injectable()
export class AuditService implements IAppendOnlyAuditService {
  readonly #auditLogRepository: AuditLogRepository;
  readonly #clock: AuditClock;

  constructor(
    auditLogRepository: AuditLogRepository,
    @Optional() @Inject(AUDIT_CLOCK) clock?: AuditClock,
  ) {
    this.#auditLogRepository = auditLogRepository;
    this.#clock = clock ?? (() => new Date());
  }

  /**
   * Validates, redacts sensitive snapshot data, stamps an explicit UTC
   * timestamp, and appends an immutable audit record via `AuditLogRepository`,
   * forwarding the optional `tx` client so the audit write commits or rolls
   * back atomically with the caller's database mutation.
   */
  async logAction(
    input: LogActionInput,
    tx?: AuditTransaction,
  ): Promise<ImmutableAuditLog> {
    const parsed = logActionInputSchema.parse(input);
    const createdAt = this.#nowUtc();

    const record: NewAuditLog = {
      actorId: parsed.actorId,
      actorRole: parsed.actorRole,
      actionType: parsed.actionType,
      targetEntity: parsed.targetEntity,
      targetId: parsed.targetId,
      reason: parsed.reason,
      oldValue: parsed.oldValue,
      newValue: parsed.newValue,
      createdAt,
    };

    const persisted = await this.#auditLogRepository.append(record, tx);
    return deepFreezeAuditLog(persisted);
  }

  #nowUtc(): Date {
    const raw = this.#clock();
    if (!(raw instanceof Date) || Number.isNaN(raw.getTime())) {
      throw new RangeError('Audit clock must return a valid UTC Date instance');
    }
    return new Date(raw.getTime());
  }
}
