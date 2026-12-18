import { InjectDrizzle } from '@nestjs/drizzle';
import { Injectable } from '@nestjs/common';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import type { DbExecutor, DrizzleDb } from '../../../database/db.types.js';
import {
  ledgerEntries,
  type LedgerEntry,
  type LedgerEntryType,
  type NewLedgerEntry,
  type WalletTopupSource,
} from '../../../database/schema/index.js';

export type ComputedWalletBalances = {
  availableBalance: string;
  heldBalance: string;
};

export type UnifiedWalletHistoryRecordType = 'LedgerEntry' | 'RejectedPayment';

export interface UnifiedWalletHistoryRow {
  recordType: UnifiedWalletHistoryRecordType;
  entryId: string | null;
  triggerId: string;
  referenceCode: string;
  transactionType: LedgerEntryType | 'Payment';
  ledgerAmount: string | null;
  billerName: string | null;
  billAmount: string | null;
  serviceFee: string | null;
  totalAmount: string;
  status: string | null;
  failureReason: string | null;
  sourceType: WalletTopupSource | null;
  createdAt: Date;
}

const MAX_HISTORY_PAGE_SIZE = 100;

function toNullableString(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'bigint') {
    return String(value);
  }
  return null;
}

function toRequiredString(value: unknown, fieldName: string): string {
  const converted = toNullableString(value);
  if (converted === null) {
    throw new Error(`Expected string/numeric value for history column "${fieldName}"`);
  }
  return converted;
}

function clampHistoryPagination(
  page: number,
  pageSize: number,
): { page: number; pageSize: number; offset: number } {
  const safePage = Number.isFinite(page) ? Math.max(1, Math.floor(page)) : 1;
  const safePageSize = Number.isFinite(pageSize)
    ? Math.min(MAX_HISTORY_PAGE_SIZE, Math.max(1, Math.floor(pageSize)))
    : 20;
  return {
    page: safePage,
    pageSize: safePageSize,
    offset: (safePage - 1) * safePageSize,
  };
}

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

  async existsByTriggerAndType(
    walletId: string,
    triggerId: string,
    entryType: LedgerEntryType,
    tx?: DbExecutor,
  ): Promise<boolean> {
    const executor = tx ?? this.db;
    const rows = await executor
      .select({ entryId: ledgerEntries.entryId })
      .from(ledgerEntries)
      .where(
        and(
          eq(ledgerEntries.walletId, walletId),
          eq(ledgerEntries.triggerId, triggerId),
          eq(ledgerEntries.entryType, entryType),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  async findByWalletAndTrigger(
    walletId: string,
    triggerId: string,
    tx?: DbExecutor,
  ): Promise<LedgerEntry[]> {
    const executor = tx ?? this.db;
    return executor
      .select()
      .from(ledgerEntries)
      .where(
        and(
          eq(ledgerEntries.walletId, walletId),
          eq(ledgerEntries.triggerId, triggerId),
        ),
      )
      .orderBy(asc(ledgerEntries.createdAt), asc(ledgerEntries.entryId));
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
      .orderBy(desc(ledgerEntries.createdAt), desc(ledgerEntries.entryId))
      .limit(safePageSize)
      .offset(offset);
  }

  async findUnifiedHistoryByWalletId(
    walletId: string,
    userId: string,
    page = 1,
    pageSize = 20,
    tx?: DbExecutor,
  ): Promise<UnifiedWalletHistoryRow[]> {
    const executor = tx ?? this.db;
    const { pageSize: safePageSize, offset } = clampHistoryPagination(
      page,
      pageSize,
    );

    const result = await executor.execute(sql`
      WITH unified AS (
        SELECT
          'LedgerEntry'::text AS record_type,
          le.entry_id AS entry_id,
          le.entry_id AS sort_id,
          le.trigger_id AS trigger_id,
          le.reference_code::text AS reference_code,
          le.entry_type::text AS transaction_type,
          le.amount::numeric(19, 2) AS ledger_amount,
          b.name::text AS biller_name,
          p.bill_amount::numeric(19, 2) AS bill_amount,
          p.service_fee::numeric(19, 2) AS service_fee,
          CASE
            WHEN le.entry_type = 'Commission' THEN ABS(le.amount)
            ELSE COALESCE(p.total_amount, wt.amount, ABS(le.amount))
          END::numeric(19, 2) AS total_amount,
          COALESCE(p.status::text, wt.status::text) AS status,
          p.failure_reason::text AS failure_reason,
          wt.source_type::text AS source_type,
          le.created_at AS created_at
        FROM ledger_entries le
        LEFT JOIN wallet_topups wt
          ON le.entry_type = 'TopUp' AND wt.topup_id = le.trigger_id
        LEFT JOIN payments p
          ON le.entry_type <> 'TopUp' AND p.payment_id = le.trigger_id
        LEFT JOIN biller_services bs
          ON bs.service_id = p.service_id
        LEFT JOIN billers b
          ON b.biller_id = bs.biller_id
        WHERE le.wallet_id = ${walletId}::uuid

        UNION ALL

        SELECT
          'RejectedPayment'::text AS record_type,
          NULL::uuid AS entry_id,
          p.payment_id AS sort_id,
          p.payment_id AS trigger_id,
          p.payment_reference::text AS reference_code,
          'Payment'::text AS transaction_type,
          NULL::numeric(19, 2) AS ledger_amount,
          b.name::text AS biller_name,
          p.bill_amount::numeric(19, 2) AS bill_amount,
          p.service_fee::numeric(19, 2) AS service_fee,
          p.total_amount::numeric(19, 2) AS total_amount,
          p.status::text AS status,
          p.failure_reason::text AS failure_reason,
          NULL::text AS source_type,
          p.created_at AS created_at
        FROM payments p
        LEFT JOIN biller_services bs
          ON bs.service_id = p.service_id
        LEFT JOIN billers b
          ON b.biller_id = bs.biller_id
        WHERE p.status = 'Rejected'
          AND (
            (p.agent_id IS NULL AND p.customer_id = ${userId}::uuid)
            OR p.agent_id = ${userId}::uuid
          )
      )
      SELECT
        record_type,
        entry_id,
        trigger_id,
        reference_code,
        transaction_type,
        ledger_amount,
        biller_name,
        bill_amount,
        service_fee,
        total_amount,
        status,
        failure_reason,
        source_type,
        created_at
      FROM unified
      ORDER BY created_at DESC, sort_id DESC
      LIMIT ${safePageSize}
      OFFSET ${offset}
    `);

    return result.rows.map((row) => ({
      recordType: row.record_type as UnifiedWalletHistoryRecordType,
      entryId: toNullableString(row.entry_id),
      triggerId: toRequiredString(row.trigger_id, 'trigger_id'),
      referenceCode: toRequiredString(row.reference_code, 'reference_code'),
      transactionType: row.transaction_type as LedgerEntryType | 'Payment',
      ledgerAmount: toNullableString(row.ledger_amount),
      billerName: toNullableString(row.biller_name),
      billAmount: toNullableString(row.bill_amount),
      serviceFee: toNullableString(row.service_fee),
      totalAmount: toRequiredString(row.total_amount, 'total_amount'),
      status: toNullableString(row.status),
      failureReason: toNullableString(row.failure_reason),
      sourceType: toNullableString(
        row.source_type,
      ) as WalletTopupSource | null,
      createdAt:
        row.created_at instanceof Date
          ? row.created_at
          : new Date(toRequiredString(row.created_at, 'created_at')),
    }));
  }

  async countUnifiedHistoryByWalletId(
    walletId: string,
    userId: string,
    tx?: DbExecutor,
  ): Promise<number> {
    const executor = tx ?? this.db;
    const result = await executor.execute(sql`
      SELECT (
        (
          SELECT COUNT(*)::int
          FROM ledger_entries
          WHERE wallet_id = ${walletId}::uuid
        ) + (
          SELECT COUNT(*)::int
          FROM payments
          WHERE status = 'Rejected'
            AND (
              (agent_id IS NULL AND customer_id = ${userId}::uuid)
              OR agent_id = ${userId}::uuid
            )
        )
      ) AS total_count
    `);

    return Number(result.rows[0]?.total_count ?? 0);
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
