import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  pgTable,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { billers } from './biller-catalog.schema.js';

export const promotions = pgTable(
  'promotions',
  {
    promotionId: uuid('promotion_id').defaultRandom().primaryKey(),
    billerId: uuid('biller_id')
      .notNull()
      .references(() => billers.billerId, { onDelete: 'restrict' }),
    name: varchar('name', { length: 255 }).notNull(),
    startAt: timestamp('start_at', { withTimezone: true }).notNull(),
    endAt: timestamp('end_at', { withTimezone: true }).notNull(),
    isActive: boolean('is_active').notNull().default(true),
  },
  (t) => [
    check('promotions_end_after_start', sql`${t.endAt} > ${t.startAt}`),
    index('promotions_biller_window_idx').on(
      t.billerId,
      t.isActive,
      t.startAt,
      t.endAt,
    ),
  ],
);

export type Promotion = typeof promotions.$inferSelect;
export type NewPromotion = typeof promotions.$inferInsert;
