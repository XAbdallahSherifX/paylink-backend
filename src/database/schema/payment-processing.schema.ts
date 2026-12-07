import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { users } from './accounts-wallet.schema.js';
import { billerServices } from './biller-catalog.schema.js';
import {
  paymentAttemptOutcomeEnum,
  paymentStatusEnum,
  refundRequestStatusEnum,
} from './enums.js';

export const payments = pgTable(
  'payments',
  {
    paymentId: uuid('payment_id').defaultRandom().primaryKey(),
    idempotencyKey: varchar('idempotency_key', { length: 255 })
      .notNull()
      .unique(),
    paymentReference: varchar('payment_reference', { length: 64 })
      .notNull()
      .unique(),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => users.userId, { onDelete: 'restrict' }),
    agentId: uuid('agent_id').references(() => users.userId, {
      onDelete: 'restrict',
    }),
    serviceId: uuid('service_id')
      .notNull()
      .references(() => billerServices.serviceId, { onDelete: 'restrict' }),
    customerIdentifier: varchar('customer_identifier', {
      length: 255,
    }).notNull(),
    billAmount: numeric('bill_amount', { precision: 19, scale: 2 }).notNull(),
    serviceFee: numeric('service_fee', { precision: 19, scale: 2 })
      .notNull()
      .default('0.00'),
    totalAmount: numeric('total_amount', { precision: 19, scale: 2 }).notNull(),
    agentCommission: numeric('agent_commission', { precision: 19, scale: 2 })
      .notNull()
      .default('0.00'),
    status: paymentStatusEnum('status').notNull().default('Initiated'),
    failureReason: text('failure_reason'),
    retryCount: integer('retry_count').notNull().default(0),
    nextRetryAt: timestamp('next_retry_at', { withTimezone: true }),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check('payments_bill_amount_positive', sql`${t.billAmount} > 0`),
    check('payments_service_fee_non_negative', sql`${t.serviceFee} >= 0`),
    check('payments_total_amount_positive', sql`${t.totalAmount} > 0`),
    check(
      'payments_agent_commission_non_negative',
      sql`${t.agentCommission} >= 0`,
    ),
    index('payments_customer_created_idx').on(t.customerId, t.createdAt),
    index('payments_status_next_retry_idx').on(t.status, t.nextRetryAt),
    index('payments_service_created_idx').on(t.serviceId, t.createdAt),
  ],
);

export const paymentAttempts = pgTable(
  'payment_attempts',
  {
    attemptId: uuid('attempt_id').defaultRandom().primaryKey(),
    paymentId: uuid('payment_id')
      .notNull()
      .references(() => payments.paymentId, { onDelete: 'cascade' }),
    attemptNumber: integer('attempt_number').notNull(),
    requestPayloadHash: varchar('request_payload_hash', {
      length: 128,
    }).notNull(),
    billerTransactionId: varchar('biller_transaction_id', { length: 255 }),
    outcome: paymentAttemptOutcomeEnum('outcome').notNull(),
    errorCode: varchar('error_code', { length: 128 }),
    attemptedAt: timestamp('attempted_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex('payment_attempts_payment_num_uidx').on(
      t.paymentId,
      t.attemptNumber,
    ),
  ],
);

export const refundRequests = pgTable('refund_requests', {
  refundRequestId: uuid('refund_request_id').defaultRandom().primaryKey(),
  paymentId: uuid('payment_id')
    .notNull()
    .unique()
    .references(() => payments.paymentId, { onDelete: 'restrict' }),
  requestedByUserId: uuid('requested_by_user_id')
    .notNull()
    .references(() => users.userId, { onDelete: 'restrict' }),
  reviewedBySupportId: uuid('reviewed_by_support_id').references(
    () => users.userId,
    { onDelete: 'restrict' },
  ),
  reason: text('reason').notNull(),
  status: refundRequestStatusEnum('status').notNull().default('Pending'),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
});

export type Payment = typeof payments.$inferSelect;
export type NewPayment = typeof payments.$inferInsert;

export type PaymentAttempt = typeof paymentAttempts.$inferSelect;
export type NewPaymentAttempt = typeof paymentAttempts.$inferInsert;

export type RefundRequest = typeof refundRequests.$inferSelect;
export type NewRefundRequest = typeof refundRequests.$inferInsert;
