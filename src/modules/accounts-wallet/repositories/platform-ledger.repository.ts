import { InjectDrizzle } from '@nestjs/drizzle';
import { Injectable } from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { DbExecutor, DrizzleDb } from '../../../database/db.types.js';
import {
  platformAccounts,
  platformLedgerEntries,
  type NewPlatformLedgerEntry,
  type PlatformAccount,
  type PlatformAccountCode,
  type PlatformLedgerEntry,
  type PlatformLedgerEntryType,
} from '../../../database/schema/index.js';

/**
 * Append-only repository for PayLink platform ledger accounts and entries.
 * Sign convention (enforced by database CHECK constraint):
 * - Positive `amount`: `FeeIncome`
 * - Negative `amount`: `FeeReversal`
 */
@Injectable()
export class PlatformLedgerRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  async findAccountByCode(
    accountCode: PlatformAccountCode,
    tx?: DbExecutor,
  ): Promise<PlatformAccount | null> {
    const executor = tx ?? this.db;
    const rows = await executor
      .select()
      .from(platformAccounts)
      .where(eq(platformAccounts.accountCode, accountCode))
      .limit(1);
    return rows[0] ?? null;
  }

  async findAccountById(
    accountId: string,
    tx?: DbExecutor,
  ): Promise<PlatformAccount | null> {
    const executor = tx ?? this.db;
    const rows = await executor
      .select()
      .from(platformAccounts)
      .where(eq(platformAccounts.accountId, accountId))
      .limit(1);
    return rows[0] ?? null;
  }

  async append(
    entry: NewPlatformLedgerEntry,
    tx?: DbExecutor,
  ): Promise<PlatformLedgerEntry> {
    const executor = tx ?? this.db;
    const [inserted] = await executor
      .insert(platformLedgerEntries)
      .values(entry)
      .returning();
    return inserted;
  }

  async existsByTriggerAndType(
    accountId: string,
    triggerId: string,
    entryType: PlatformLedgerEntryType,
    tx?: DbExecutor,
  ): Promise<boolean> {
    const executor = tx ?? this.db;
    const rows = await executor
      .select({ entryId: platformLedgerEntries.entryId })
      .from(platformLedgerEntries)
      .where(
        and(
          eq(platformLedgerEntries.accountId, accountId),
          eq(platformLedgerEntries.triggerId, triggerId),
          eq(platformLedgerEntries.entryType, entryType),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  async computeBalance(
    accountCode: PlatformAccountCode,
    tx?: DbExecutor,
  ): Promise<string> {
    const executor = tx ?? this.db;
    const rows = await executor
      .select({
        balance: sql<string>`COALESCE(SUM(${platformLedgerEntries.amount}), 0)::numeric(19, 2)`,
      })
      .from(platformAccounts)
      .leftJoin(
        platformLedgerEntries,
        eq(platformLedgerEntries.accountId, platformAccounts.accountId),
      )
      .where(eq(platformAccounts.accountCode, accountCode));

    return rows[0]?.balance ?? '0.00';
  }

  async computeBalanceByAccountId(
    accountId: string,
    tx?: DbExecutor,
  ): Promise<string> {
    const executor = tx ?? this.db;
    const rows = await executor
      .select({
        balance: sql<string>`COALESCE(SUM(${platformLedgerEntries.amount}), 0)::numeric(19, 2)`,
      })
      .from(platformLedgerEntries)
      .where(eq(platformLedgerEntries.accountId, accountId));

    return rows[0]?.balance ?? '0.00';
  }

  async findEntriesByAccountId(
    accountId: string,
    page = 1,
    pageSize = 20,
    tx?: DbExecutor,
  ): Promise<PlatformLedgerEntry[]> {
    const executor = tx ?? this.db;
    const safePage = Math.max(1, page);
    const safePageSize = Math.max(1, pageSize);
    const offset = (safePage - 1) * safePageSize;

    return executor
      .select()
      .from(platformLedgerEntries)
      .where(eq(platformLedgerEntries.accountId, accountId))
      .orderBy(
        desc(platformLedgerEntries.createdAt),
        desc(platformLedgerEntries.entryId),
      )
      .limit(safePageSize)
      .offset(offset);
  }
}
