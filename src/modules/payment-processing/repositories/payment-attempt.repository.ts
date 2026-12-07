import { InjectDrizzle } from '@nestjs/drizzle';
import { Injectable } from '@nestjs/common';
import { asc, eq } from 'drizzle-orm';
import type { DbExecutor, DrizzleDb } from '../../../database/db.types.js';
import {
  paymentAttempts,
  type NewPaymentAttempt,
  type PaymentAttempt,
} from '../../../database/schema/index.js';

@Injectable()
export class PaymentAttemptRepository {
  constructor(@InjectDrizzle() private readonly db: DrizzleDb) {}

  async save(
    attempt: NewPaymentAttempt,
    tx?: DbExecutor,
  ): Promise<PaymentAttempt> {
    const executor = tx ?? this.db;
    const [saved] = await executor
      .insert(paymentAttempts)
      .values(attempt)
      .onConflictDoUpdate({
        target: paymentAttempts.attemptId,
        set: {
          billerTransactionId: attempt.billerTransactionId,
          outcome: attempt.outcome,
          errorCode: attempt.errorCode,
          attemptedAt: attempt.attemptedAt,
        },
      })
      .returning();
    return saved;
  }

  async findByPaymentId(
    paymentId: string,
    tx?: DbExecutor,
  ): Promise<PaymentAttempt[]> {
    const executor = tx ?? this.db;
    return executor
      .select()
      .from(paymentAttempts)
      .where(eq(paymentAttempts.paymentId, paymentId))
      .orderBy(asc(paymentAttempts.attemptNumber));
  }
}
