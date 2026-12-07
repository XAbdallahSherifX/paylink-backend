import { InjectDrizzle } from '@nestjs/drizzle';
import { Injectable } from '@nestjs/common';
import { desc, eq } from 'drizzle-orm';
import type { DbExecutor, DrizzleDb } from '../../../database/db.types.js';
import {
  walletTopups,
  type NewWalletTopUp,
  type WalletTopUp,
} from '../../../database/schema/index.js';

@Injectable()
export class WalletTopUpRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  async save(topUp: NewWalletTopUp, tx?: DbExecutor): Promise<WalletTopUp> {
    const executor = tx ?? this.db;
    const [saved] = await executor
      .insert(walletTopups)
      .values(topUp)
      .onConflictDoUpdate({
        target: walletTopups.topupId,
        set: {
          status: topUp.status,
          externalReference: topUp.externalReference,
        },
      })
      .returning();
    return saved;
  }

  async findByWalletId(
    walletId: string,
    tx?: DbExecutor,
  ): Promise<WalletTopUp[]> {
    const executor = tx ?? this.db;
    return executor
      .select()
      .from(walletTopups)
      .where(eq(walletTopups.walletId, walletId))
      .orderBy(desc(walletTopups.createdAt));
  }
}
