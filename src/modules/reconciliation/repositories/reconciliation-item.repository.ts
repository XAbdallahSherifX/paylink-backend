import { InjectDrizzle } from '@nestjs/drizzle';
import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import type { DbExecutor, DrizzleDb } from '../../../database/db.types.js';
import {
  reconciliationItems,
  type NewReconciliationItem,
  type ReconciliationItem,
} from '../../../database/schema/index.js';

@Injectable()
export class ReconciliationItemRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  async saveMany(
    items: NewReconciliationItem[],
    tx?: DbExecutor,
  ): Promise<ReconciliationItem[]> {
    if (items.length === 0) {
      return [];
    }
    const executor = tx ?? this.db;
    return executor.insert(reconciliationItems).values(items).returning();
  }

  async findByFileId(
    fileId: string,
    tx?: DbExecutor,
  ): Promise<ReconciliationItem[]> {
    const executor = tx ?? this.db;
    return executor
      .select()
      .from(reconciliationItems)
      .where(eq(reconciliationItems.fileId, fileId));
  }
}
