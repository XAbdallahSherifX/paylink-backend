import { Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { eq, inArray } from 'drizzle-orm';
import type { DbExecutor, DrizzleDb } from '../../../database/db.types.js';
import { billerCodes, billerServiceLimits } from '../../../database/schema/index.js';

export interface ServiceLimits {
  minAmount: string;
  maxAmount: string;
  supportsLiveInquiry: boolean;
}

@Injectable()
export class CatalogMetaRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  async findCodes(billerIds: string[], tx?: DbExecutor): Promise<Map<string, string>> {
    if (billerIds.length === 0) return new Map();
    const rows = await (tx ?? this.db)
      .select()
      .from(billerCodes)
      .where(inArray(billerCodes.billerId, billerIds));
    return new Map(rows.map((r) => [r.billerId, r.code]));
  }

  async findBillerIdByCode(code: string, tx?: DbExecutor): Promise<string | null> {
    const rows = await (tx ?? this.db)
      .select()
      .from(billerCodes)
      .where(eq(billerCodes.code, code))
      .limit(1);
    return rows[0]?.billerId ?? null;
  }

  async saveCode(billerId: string, code: string, tx?: DbExecutor): Promise<void> {
    await (tx ?? this.db)
      .insert(billerCodes)
      .values({ billerId, code })
      .onConflictDoUpdate({ target: billerCodes.billerId, set: { code } });
  }

  async findLimits(serviceIds: string[], tx?: DbExecutor): Promise<Map<string, ServiceLimits>> {
    if (serviceIds.length === 0) return new Map();
    const rows = await (tx ?? this.db)
      .select()
      .from(billerServiceLimits)
      .where(inArray(billerServiceLimits.serviceId, serviceIds));
    return new Map(
      rows.map((r) => [
        r.serviceId,
        { minAmount: r.minAmount, maxAmount: r.maxAmount, supportsLiveInquiry: r.supportsLiveInquiry },
      ]),
    );
  }

  async saveLimits(serviceId: string, limits: ServiceLimits, tx?: DbExecutor): Promise<void> {
    await (tx ?? this.db)
      .insert(billerServiceLimits)
      .values({ serviceId, ...limits })
      .onConflictDoUpdate({ target: billerServiceLimits.serviceId, set: limits });
  }
}