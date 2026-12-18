import { InjectDrizzle } from '@nestjs/drizzle';
import { Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import type { DbExecutor, DrizzleDb } from '../../../database/db.types.js';
import {
  settlementFiles,
  type NewSettlementFile,
  type SettlementFile,
} from '../../../database/schema/index.js';

@Injectable()
export class SettlementFileRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  async findByBillerAndDate(
    billerId: string,
    settlementDate: string | Date,
    tx?: DbExecutor,
  ): Promise<SettlementFile | null> {
    const executor = tx ?? this.db;
    const normalizedDate =
      settlementDate instanceof Date
        ? settlementDate.toISOString().slice(0, 10)
        : settlementDate;
    const rows = await executor
      .select()
      .from(settlementFiles)
      .where(
        and(
          eq(settlementFiles.billerId, billerId),
          eq(settlementFiles.settlementDate, normalizedDate),
        ),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  async findById(
    fileId: string,
    tx?: DbExecutor,
  ): Promise<SettlementFile | null> {
    const executor = tx ?? this.db;
    const rows = await executor
      .select()
      .from(settlementFiles)
      .where(eq(settlementFiles.fileId, fileId))
      .limit(1);
    return rows[0] ?? null;
  }

  async findByDate(
    settlementDate: string | Date,
    tx?: DbExecutor,
  ): Promise<SettlementFile[]> {
    const executor = tx ?? this.db;
    const normalizedDate =
      settlementDate instanceof Date
        ? settlementDate.toISOString().slice(0, 10)
        : settlementDate;
    return executor
      .select()
      .from(settlementFiles)
      .where(eq(settlementFiles.settlementDate, normalizedDate));
  }

  async save(
    file: NewSettlementFile,
    tx?: DbExecutor,
  ): Promise<SettlementFile> {
    const executor = tx ?? this.db;
    const [saved] = await executor
      .insert(settlementFiles)
      .values(file)
      .onConflictDoUpdate({
        target: settlementFiles.fileId,
        set: {
          fileName: file.fileName,
          status: file.status,
          errorMessage: file.errorMessage,
          processedAt: file.processedAt,
        },
      })
      .returning();
    return saved;
  }
}
