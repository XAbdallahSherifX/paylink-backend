import { InjectDrizzle } from '@nestjs/drizzle';
import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import type { DbExecutor, DrizzleDb } from '../../../database/db.types.js';
import {
  refundRequests,
  type NewRefundRequest,
  type RefundRequest,
} from '../../../database/schema/index.js';

@Injectable()
export class RefundRequestRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  async findById(
    refundRequestId: string,
    tx?: DbExecutor,
  ): Promise<RefundRequest | null> {
    const executor = tx ?? this.db;
    const rows = await executor
      .select()
      .from(refundRequests)
      .where(eq(refundRequests.refundRequestId, refundRequestId))
      .limit(1);
    return rows[0] ?? null;
  }

  async findByPaymentId(
    paymentId: string,
    tx?: DbExecutor,
  ): Promise<RefundRequest | null> {
    const executor = tx ?? this.db;
    const rows = await executor
      .select()
      .from(refundRequests)
      .where(eq(refundRequests.paymentId, paymentId))
      .limit(1);
    return rows[0] ?? null;
  }

  async save(
    request: NewRefundRequest,
    tx?: DbExecutor,
  ): Promise<RefundRequest> {
    const executor = tx ?? this.db;
    const [saved] = await executor
      .insert(refundRequests)
      .values(request)
      .onConflictDoUpdate({
        target: refundRequests.refundRequestId,
        set: {
          reviewedBySupportId: request.reviewedBySupportId,
          reason: request.reason,
          status: request.status,
          resolvedAt: request.resolvedAt,
        },
      })
      .returning();
    return saved;
  }
}
