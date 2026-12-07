import { InjectDrizzle } from '@nestjs/drizzle';
import { Injectable } from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import type { DbExecutor, DrizzleDb } from '../../../database/db.types.js';
import {
  auditLogs,
  type AuditLog,
  type NewAuditLog,
} from '../../../database/schema/index.js';

/**
 * Append-only repository for immutable audit logs.
 */
@Injectable()
export class AuditLogRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  async append(log: NewAuditLog, tx?: DbExecutor): Promise<AuditLog> {
    const executor = tx ?? this.db;
    const [inserted] = await executor
      .insert(auditLogs)
      .values(log)
      .returning();
    return inserted;
  }

  async findByTarget(
    targetEntity: string,
    targetId: string,
    tx?: DbExecutor,
  ): Promise<AuditLog[]> {
    const executor = tx ?? this.db;
    return executor
      .select()
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.targetEntity, targetEntity),
          eq(auditLogs.targetId, targetId),
        ),
      )
      .orderBy(desc(auditLogs.createdAt));
  }
}
