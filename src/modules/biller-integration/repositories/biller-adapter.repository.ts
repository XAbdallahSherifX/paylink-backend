import { InjectDrizzle } from '@nestjs/drizzle';
import { Injectable } from '@nestjs/common';
import { eq, or, sql } from 'drizzle-orm';
import type { DbExecutor, DrizzleDb } from '../../../database/db.types.js';
import {
  billerAdapters,
  billerCodes,
  billers,
  type BillerAdapter,
  type NewBillerAdapter,
} from '../../../database/schema/index.js';

export interface BillerAdapterRecordWithCode extends BillerAdapter {
  readonly billerCode: string;
  readonly billerName?: string;
  readonly billerIsActive: boolean;
}

@Injectable()
export class BillerAdapterRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  async findByBillerId(
    billerId: string,
    tx?: DbExecutor,
  ): Promise<BillerAdapter | null> {
    const executor = tx ?? this.db;
    const rows = await executor
      .select()
      .from(billerAdapters)
      .where(eq(billerAdapters.billerId, billerId))
      .limit(1);
    return rows[0] ?? null;
  }

  /**
   * Resolves a biller's adapter configuration by `billerId`, joining `billers`
   * and `biller_codes` so code-specific adapter creators (e.g. ElectroCo v2)
   * can be selected even when multiple billers share the same `adapterType`.
   */
  async findByBillerIdWithCode(
    billerId: string,
    tx?: DbExecutor,
  ): Promise<BillerAdapterRecordWithCode | null> {
    const trimmed = billerId.trim();
    if (trimmed.length === 0) {
      return null;
    }

    const executor = tx ?? this.db;
    const rows = await executor
      .select({
        adapterId: billerAdapters.adapterId,
        billerId: billerAdapters.billerId,
        adapterType: billerAdapters.adapterType,
        endpointUrl: billerAdapters.endpointUrl,
        isActive: billerAdapters.isActive,
        updatedAt: billerAdapters.updatedAt,
        billerCode: sql<string>`coalesce(${billerCodes.code}, ${billers.name})`,
        billerName: billers.name,
        billerIsActive: billers.isActive,
      })
      .from(billerAdapters)
      .innerJoin(billers, eq(billerAdapters.billerId, billers.billerId))
      .leftJoin(billerCodes, eq(billerAdapters.billerId, billerCodes.billerId))
      .where(eq(billerAdapters.billerId, trimmed))
      .limit(1);
    return rows[0] ?? null;
  }

  /**
   * Resolves a biller's adapter configuration by case-insensitive biller code
   * (`biller_codes.code` or fallback `billers.name`), returning the biller's
   * active flag alongside the adapter row.
   */
  async findByBillerCode(
    billerCode: string,
    tx?: DbExecutor,
  ): Promise<BillerAdapterRecordWithCode | null> {
    const normalized = billerCode.trim().toLowerCase();
    if (normalized.length === 0) {
      return null;
    }

    const executor = tx ?? this.db;
    const rows = await executor
      .select({
        adapterId: billerAdapters.adapterId,
        billerId: billerAdapters.billerId,
        adapterType: billerAdapters.adapterType,
        endpointUrl: billerAdapters.endpointUrl,
        isActive: billerAdapters.isActive,
        updatedAt: billerAdapters.updatedAt,
        billerCode: sql<string>`coalesce(${billerCodes.code}, ${billers.name})`,
        billerName: billers.name,
        billerIsActive: billers.isActive,
      })
      .from(billerAdapters)
      .innerJoin(billers, eq(billerAdapters.billerId, billers.billerId))
      .leftJoin(billerCodes, eq(billerAdapters.billerId, billerCodes.billerId))
      .where(
        or(
          eq(sql`lower(${billerCodes.code})`, normalized),
          eq(sql`lower(${billers.name})`, normalized),
        ),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  async save(
    adapter: NewBillerAdapter,
    tx?: DbExecutor,
  ): Promise<BillerAdapter> {
    const executor = tx ?? this.db;
    const [saved] = await executor
      .insert(billerAdapters)
      .values(adapter)
      .onConflictDoUpdate({
        target: billerAdapters.adapterId,
        set: {
          billerId: adapter.billerId,
          adapterType: adapter.adapterType,
          endpointUrl: adapter.endpointUrl,
          isActive: adapter.isActive,
          updatedAt: new Date(),
        },
      })
      .returning();
    return saved;
  }
}
