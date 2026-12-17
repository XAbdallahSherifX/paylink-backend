import { InjectDrizzle } from '@nestjs/drizzle';
import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import type { DbExecutor, DrizzleDb } from '../../../database/db.types.js';
import {
  billerFeeRules,
  type BillerFeeRule,
  type NewBillerFeeRule,
} from '../../../database/schema/index.js';

@Injectable()
export class FeeRuleRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  async findByBillerId(billerId: string, tx?: DbExecutor): Promise<BillerFeeRule | null> {
    const rows = await (tx ?? this.db)
      .select()
      .from(billerFeeRules)
      .where(eq(billerFeeRules.billerId, billerId))
      .limit(1);
    return rows[0] ?? null;
  }

  async upsert(rule: NewBillerFeeRule, tx?: DbExecutor): Promise<BillerFeeRule> {
    const [saved] = await (tx ?? this.db)
      .insert(billerFeeRules)
      .values(rule)
      .onConflictDoUpdate({
        target: billerFeeRules.billerId,
        set: { strategyType: rule.strategyType, config: rule.config, updatedAt: new Date() },
      })
      .returning();
    return saved;
  }
}