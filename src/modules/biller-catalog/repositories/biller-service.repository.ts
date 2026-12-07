import { InjectDrizzle } from '@nestjs/drizzle';
import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import type { DbExecutor, DrizzleDb } from '../../../database/db.types.js';
import {
  billerServices,
  type BillerService,
  type NewBillerService,
} from '../../../database/schema/index.js';

@Injectable()
export class BillerServiceRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  async findById(
    serviceId: string,
    tx?: DbExecutor,
  ): Promise<BillerService | null> {
    const executor = tx ?? this.db;
    const rows = await executor
      .select()
      .from(billerServices)
      .where(eq(billerServices.serviceId, serviceId))
      .limit(1);
    return rows[0] ?? null;
  }

  async findByBillerId(
    billerId: string,
    tx?: DbExecutor,
  ): Promise<BillerService[]> {
    const executor = tx ?? this.db;
    return executor
      .select()
      .from(billerServices)
      .where(eq(billerServices.billerId, billerId));
  }

  async save(
    service: NewBillerService,
    tx?: DbExecutor,
  ): Promise<BillerService> {
    const executor = tx ?? this.db;
    const [saved] = await executor
      .insert(billerServices)
      .values(service)
      .onConflictDoUpdate({
        target: billerServices.serviceId,
        set: {
          billerId: service.billerId,
          serviceName: service.serviceName,
          requiredFieldsSchema: service.requiredFieldsSchema,
          isActive: service.isActive,
        },
      })
      .returning();
    return saved;
  }
}
