import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  jsonb,
  numeric,
  pgTable,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { billers, billerServices } from './biller-catalog.schema.js';

export const billerFeeRules = pgTable('biller_fee_rules', {
  ruleId: uuid('rule_id').defaultRandom().primaryKey(),
  billerId: uuid('biller_id')
    .notNull()
    .unique()
    .references(() => billers.billerId, { onDelete: 'restrict' }),
  strategyType: varchar('strategy_type', { length: 16 }).notNull(), // FIXED | PERCENTAGE | TIERED
  config: jsonb('config').$type<Record<string, unknown>>().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/** Unique machine code (e.g. GASCO); `billers.name` stays the display name. */
export const billerCodes = pgTable('biller_codes', {
  billerId: uuid('biller_id')
    .primaryKey()
    .references(() => billers.billerId, { onDelete: 'restrict' }),
  code: varchar('code', { length: 32 }).notNull().unique(),
});

/** Per-service amount bounds and live-inquiry flag. */
export const billerServiceLimits = pgTable(
  'biller_service_limits',
  {
    serviceId: uuid('service_id')
      .primaryKey()
      .references(() => billerServices.serviceId, { onDelete: 'restrict' }),
    minAmount: numeric('min_amount', { precision: 12, scale: 2 }).notNull(),
    maxAmount: numeric('max_amount', { precision: 12, scale: 2 }).notNull(),
    supportsLiveInquiry: boolean('supports_live_inquiry').notNull().default(false),
  },
  (t) => [
    check(
      'biller_service_limits_bounds',
      sql`${t.minAmount} >= 5.00 AND ${t.maxAmount} <= 10000.00 AND ${t.minAmount} <= ${t.maxAmount}`,
    ),
  ],
);

export type BillerFeeRule = typeof billerFeeRules.$inferSelect;
export type NewBillerFeeRule = typeof billerFeeRules.$inferInsert;