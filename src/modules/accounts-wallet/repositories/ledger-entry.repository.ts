import { InjectDrizzle } from '@nestjs/drizzle';
import { Injectable } from '@nestjs/common';
import { desc, eq, sql } from 'drizzle-orm';
import type { DbExecutor, DrizzleDb } from '../../../database/db.types.js';
import {
  ledgerEntries,
  type LedgerEntry,
  type NewLedgerEntry,
} from '../../../database/schema/index.js';

export type ComputedWalletBalances = {
  availableBalance: string;
  heldBalance: string;
};

/**
 * Append-only repository for wallet ledger entries.
 * Sign convention:
 * - Positive `amount`: TopUp, Release, Commission, Refund
 * - Negative `amount`: Hold, Debit, Fee
 */
@Injectable()
export class LedgerEntryRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  async append(entry: NewLedgerEntry, tx?: DbExecutor): Promise<LedgerEntry> {
    const executor = tx ?? this.db;
    const [inserted] = await executor
      .insert(ledgerEntries)
      .values(entry)
      .returning();
    return inserted;
  }

  async findByWalletId(
    walletId: string,
    page = 1,
    pageSize = 20,
    tx?: DbExecutor,
  ): Promise<LedgerEntry[]> {
    const executor = tx ?? this.db;
    const safePage = Math.max(1, page);
    const safePageSize = Math.max(1, pageSize);
    const offset = (safePage - 1) * safePageSize;

    return executor
      .select()
      .from(ledgerEntries)
      .where(eq(ledgerEntries.walletId, walletId))
      .orderBy(desc(ledgerEntries.createdAt))
      .limit(safePageSize)
      .offset(offset);
  }

  async computeBalances(
    walletId: string,
    tx?: DbExecutor,
  ): Promise<ComputedWalletBalances> {
    const executor = tx ?? this.db;
    const rows = await executor
      .select({
        availableBalance: sql<string>`COALESCE(SUM(CASE WHEN ${ledgerEntries.entryType} IN ('TopUp', 'Hold', 'Release', 'Commission', 'Refund') THEN ${ledgerEntries.amount} ELSE 0 END), 0)::numeric(19, 2)`,
        heldBalance: sql<string>`COALESCE(SUM(CASE WHEN ${ledgerEntries.entryType} IN ('Hold', 'Release') THEN -${ledgerEntries.amount} WHEN ${ledgerEntries.entryType} IN ('Debit', 'Fee') THEN ${ledgerEntries.amount} ELSE 0 END), 0)::numeric(19, 2)`,
      })
      .from(ledgerEntries)
      .where(eq(ledgerEntries.walletId, walletId));

    return (
      rows[0] ?? {
        availableBalance: '0.00',
        heldBalance: '0.00',
      }
    );
  }
}
