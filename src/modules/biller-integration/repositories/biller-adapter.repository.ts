import { InjectDrizzle } from '@nestjs/drizzle';
import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import type { DbExecutor, DrizzleDb } from '../../../database/db.types.js';
import {
  billerAdapters,
  type BillerAdapter,
  type NewBillerAdapter,
} from '../../../database/schema/index.js';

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
