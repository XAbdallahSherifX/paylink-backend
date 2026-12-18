import { InjectDrizzle } from '@nestjs/drizzle';
import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import type { DbExecutor, DrizzleDb } from '../../../database/db.types.js';
import {
  billers,
  billerServices,
  type Biller,
  type BillerService,
  type NewBiller,
} from '../../../database/schema/index.js';

export type BillerWithServices = Biller & { services: BillerService[] };

@Injectable()
export class BillerRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  async findActiveWithServices(
    tx?: DbExecutor,
  ): Promise<BillerWithServices[]> {
    const executor = tx ?? this.db;
    const rows = await executor.query.billers.findMany({
      where: eq(billers.isActive, true),
      with: {
        services: {
          where: eq(billerServices.isActive, true),
        },
      },
    });
    return rows.filter((biller) => biller.services.length > 0);
  }

  async findAllWithServices(
    tx?: DbExecutor,
  ): Promise<BillerWithServices[]> {
    const executor = tx ?? this.db;
    return executor.query.billers.findMany({
      with: {
        services: true,
      },
    });
  }

  async findById(billerId: string, tx?: DbExecutor): Promise<Biller | null> {
    const executor = tx ?? this.db;
    const rows = await executor
      .select()
      .from(billers)
      .where(eq(billers.billerId, billerId))
      .limit(1);
    return rows[0] ?? null;
  }

  async findByName(name: string, tx?: DbExecutor): Promise<Biller | null> {
    const executor = tx ?? this.db;
    const rows = await executor
      .select()
      .from(billers)
      .where(eq(billers.name, name))
      .limit(1);
    return rows[0] ?? null;
  }

  async save(biller: NewBiller, tx?: DbExecutor): Promise<Biller> {
    const executor = tx ?? this.db;
    const [saved] = await executor
      .insert(billers)
      .values(biller)
      .onConflictDoUpdate({
        target: billers.billerId,
        set: {
          name: biller.name,
          category: biller.category,
          isActive: biller.isActive,
        },
      })
      .returning();
    return saved;
  }
}
