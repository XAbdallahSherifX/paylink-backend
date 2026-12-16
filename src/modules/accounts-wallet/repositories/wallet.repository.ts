import { InjectDrizzle } from '@nestjs/drizzle';
import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import type {
  DbExecutor,
  DrizzleDb,
  DrizzleTx,
} from '../../../database/db.types.js';
import {
  wallets,
  type NewWallet,
  type Wallet,
} from '../../../database/schema/index.js';

@Injectable()
export class WalletRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  async findById(walletId: string, tx?: DbExecutor): Promise<Wallet | null> {
    const executor = tx ?? this.db;
    const rows = await executor
      .select()
      .from(wallets)
      .where(eq(wallets.walletId, walletId))
      .limit(1);
    return rows[0] ?? null;
  }

  async findByUserId(userId: string, tx?: DbExecutor): Promise<Wallet | null> {
    const executor = tx ?? this.db;
    const rows = await executor
      .select()
      .from(wallets)
      .where(eq(wallets.userId, userId))
      .limit(1);
    return rows[0] ?? null;
  }

  /**
   * Acquires a pessimistic row-level lock (`SELECT ... FOR UPDATE`) on the target wallet.
   * Must be called inside an active database transaction (`tx`).
   */
  async findForUpdate(walletId: string, tx: DrizzleTx): Promise<Wallet | null> {
    if (!tx) {
      throw new Error(
        'WalletRepository.findForUpdate requires an active database transaction',
      );
    }
    const rows = await tx
      .select()
      .from(wallets)
      .where(eq(wallets.walletId, walletId))
      .for('update');
    return rows[0] ?? null;
  }

  async save(wallet: NewWallet, tx?: DbExecutor): Promise<Wallet> {
    const executor = tx ?? this.db;
    const [saved] = await executor
      .insert(wallets)
      .values(wallet)
      .onConflictDoUpdate({
        target: wallets.walletId,
        set: {
          currency: wallet.currency,
          availableBalance: wallet.availableBalance,
          heldBalance: wallet.heldBalance,
          updatedAt: new Date(),
        },
      })
      .returning();
    return saved;
  }
}
