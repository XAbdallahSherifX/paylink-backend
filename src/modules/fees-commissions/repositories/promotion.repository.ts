import { InjectDrizzle } from '@nestjs/drizzle';
import { Injectable } from '@nestjs/common';
import { and, eq, gte, lte } from 'drizzle-orm';
import type { DbExecutor, DrizzleDb } from '../../../database/db.types.js';
import {
  promotions,
  type NewPromotion,
  type Promotion,
} from '../../../database/schema/index.js';

@Injectable()
export class PromotionRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  async findActiveForBiller(
    billerId: string,
    at: Date,
    tx?: DbExecutor,
  ): Promise<Promotion | null> {
    const executor = tx ?? this.db;
    const rows = await executor
      .select()
      .from(promotions)
      .where(
        and(
          eq(promotions.billerId, billerId),
          eq(promotions.isActive, true),
          lte(promotions.startAt, at),
          gte(promotions.endAt, at),
        ),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  async findById(
    promotionId: string,
    tx?: DbExecutor,
  ): Promise<Promotion | null> {
    const executor = tx ?? this.db;
    const rows = await executor
      .select()
      .from(promotions)
      .where(eq(promotions.promotionId, promotionId))
      .limit(1);
    return rows[0] ?? null;
  }

  async save(promotion: NewPromotion, tx?: DbExecutor): Promise<Promotion> {
    const executor = tx ?? this.db;
    const [saved] = await executor
      .insert(promotions)
      .values(promotion)
      .onConflictDoUpdate({
        target: promotions.promotionId,
        set: {
          billerId: promotion.billerId,
          name: promotion.name,
          startAt: promotion.startAt,
          endAt: promotion.endAt,
          isActive: promotion.isActive,
        },
      })
      .returning();
    return saved;
  }
}
