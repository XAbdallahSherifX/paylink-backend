import { InjectDrizzle } from '@nestjs/drizzle';
import { Injectable } from '@nestjs/common';
import { and, count, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import type {
  DbExecutor,
  DrizzleDb,
  DrizzleTx,
} from '../../../database/db.types.js';
import {
  billerServices,
  payments,
  type NewPayment,
  type Payment,
} from '../../../database/schema/index.js';

@Injectable()
export class PaymentRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  async findById(
    paymentId: string,
    tx?: DbExecutor,
  ): Promise<Payment | null> {
    const executor = tx ?? this.db;
    const rows = await executor
      .select()
      .from(payments)
      .where(eq(payments.paymentId, paymentId))
      .limit(1);
    return rows[0] ?? null;
  }

  /**
   * Acquires a pessimistic row-level lock (`SELECT ... FOR UPDATE`) on the target payment.
   * Must be called inside an active database transaction (`tx`).
   */
  async findForUpdate(
    paymentId: string,
    tx: DrizzleTx,
  ): Promise<Payment | null> {
    const rows = await tx
      .select()
      .from(payments)
      .where(eq(payments.paymentId, paymentId))
      .for('update');
    return rows[0] ?? null;
  }

  async findByIdempotencyKey(
    key: string,
    tx?: DbExecutor,
  ): Promise<Payment | null> {
    const executor = tx ?? this.db;
    const rows = await executor
      .select()
      .from(payments)
      .where(eq(payments.idempotencyKey, key))
      .limit(1);
    return rows[0] ?? null;
  }

  async findByReference(
    paymentReference: string,
    tx?: DbExecutor,
  ): Promise<Payment | null> {
    const executor = tx ?? this.db;
    const normalized = paymentReference.trim().toLowerCase();
    const rows = await executor
      .select()
      .from(payments)
      .where(eq(sql`lower(${payments.paymentReference})`, normalized))
      .limit(1);
    return rows[0] ?? null;
  }

  async sumDailyAmount(
    customerId: string,
    cairoDate: string,
    tx?: DbExecutor,
  ): Promise<string> {
    const executor = tx ?? this.db;
    const rows = await executor
      .select({
        total: sql<string>`COALESCE(SUM(${payments.billAmount}), 0)::numeric(19, 2)`,
      })
      .from(payments)
      .where(
        and(
          eq(payments.customerId, customerId),
          inArray(payments.status, [
            'FundsHeld',
            'SentToBiller',
            'Unknown',
            'Completed',
          ]),
          sql`(${payments.createdAt} AT TIME ZONE 'Africa/Cairo')::date = ${cairoDate}::date`,
        ),
      );
    return rows[0]?.total ?? '0.00';
  }

  async countRecentAttempts(
    customerId: string,
    since: Date,
    tx?: DbExecutor,
  ): Promise<number> {
    const executor = tx ?? this.db;
    const rows = await executor
      .select({ total: count() })
      .from(payments)
      .where(
        and(
          eq(payments.customerId, customerId),
          gte(payments.createdAt, since),
        ),
      );
    return Number(rows[0]?.total ?? 0);
  }

  async findDueRetries(now: Date, tx?: DbExecutor): Promise<Payment[]> {
    const executor = tx ?? this.db;
    return executor
      .select()
      .from(payments)
      .where(
        and(
          eq(payments.status, 'Unknown'),
          lte(payments.nextRetryAt, now),
        ),
      );
  }

  async findByBillerAndCairoDate(
    billerId: string,
    cairoDate: string,
    tx?: DbExecutor,
  ): Promise<Payment[]> {
    const executor = tx ?? this.db;
    const rows = await executor
      .select({ payment: payments })
      .from(payments)
      .innerJoin(
        billerServices,
        eq(payments.serviceId, billerServices.serviceId),
      )
      .where(
        and(
          eq(billerServices.billerId, billerId),
          sql`(${payments.createdAt} AT TIME ZONE 'Africa/Cairo')::date = ${cairoDate}::date`,
        ),
      );
    return rows.map((row) => row.payment);
  }

  async save(payment: NewPayment, tx?: DbExecutor): Promise<Payment> {
    const executor = tx ?? this.db;
    const [saved] = await executor
      .insert(payments)
      .values(payment)
      .onConflictDoUpdate({
        target: payments.paymentId,
        set: {
          status: payment.status,
          failureReason: payment.failureReason,
          retryCount: payment.retryCount,
          nextRetryAt: payment.nextRetryAt,
          version: payment.version,
          updatedAt: new Date(),
        },
      })
      .returning();
    return saved;
  }

  async updateWithVersion(
    paymentId: string,
    expectedVersion: number,
    patch: Partial<Omit<NewPayment, 'paymentId' | 'version'>>,
    tx?: DbExecutor,
  ): Promise<Payment | null> {
    const executor = tx ?? this.db;
    const rows = await executor
      .update(payments)
      .set({
        ...patch,
        version: expectedVersion + 1,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(payments.paymentId, paymentId),
          eq(payments.version, expectedVersion),
        ),
      )
      .returning();
    return rows[0] ?? null;
  }
}
