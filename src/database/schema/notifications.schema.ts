import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { users } from './accounts-wallet.schema.js';
import {
  notificationChannelEnum,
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
    channel: notificationChannelEnum('channel').notNull(),
    recipientAddress: varchar('recipient_address', { length: 255 }).notNull(),
    messageBody: text('message_body').notNull(),
    status: notificationStatusEnum('status').notNull().default('Pending'),
    retryCount: integer('retry_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check(
      'notifications_retry_count_range',
      sql`${t.retryCount} >= 0 AND ${t.retryCount} <= 3`,
    ),
    index('notifications_status_retry_idx').on(t.status, t.retryCount),
  ],
);

export type Notification = typeof notifications.$inferSelect;
export type NewNotification = typeof notifications.$inferInsert;
