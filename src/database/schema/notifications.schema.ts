import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { users } from './accounts-wallet.schema.js';
import {
  notificationChannelEnum,
  notificationOutcomeEnum,
  notificationStatusEnum,
} from './enums.js';
import { payments } from './payment-processing.schema.js';

export const notifications = pgTable(
  'notifications',
  {
    notificationId: uuid('notification_id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.userId, { onDelete: 'restrict' }),
    paymentId: uuid('payment_id').references(() => payments.paymentId, {
      onDelete: 'set null',
    }),
    paymentReference: varchar('payment_reference', { length: 128 })
      .notNull()
      .default(sql`'LEGACY-' || gen_random_uuid()::text`),
    outcome: notificationOutcomeEnum('outcome').notNull().default('Completed'),
    channel: notificationChannelEnum('channel').notNull(),
    recipientAddress: varchar('recipient_address', { length: 255 }).notNull(),
    messageBody: text('message_body').notNull(),
    status: notificationStatusEnum('status').notNull().default('Pending'),
    retryCount: integer('retry_count').notNull().default(0),
    lastError: text('last_error'),
    nextRetryAt: timestamp('next_retry_at', { withTimezone: true }),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check(
      'notifications_retry_count_range',
      sql`${t.retryCount} >= 0 AND ${t.retryCount} <= 3`,
    ),
    uniqueIndex('notifications_payment_ref_channel_outcome_uidx').on(
      t.paymentReference,
      t.channel,
      t.outcome,
    ),
    index('notifications_pending_retries_idx').on(
      t.status,
      t.retryCount,
      t.nextRetryAt,
    ),
  ],
);

export type Notification = typeof notifications.$inferSelect;
export type NewNotification = typeof notifications.$inferInsert;
