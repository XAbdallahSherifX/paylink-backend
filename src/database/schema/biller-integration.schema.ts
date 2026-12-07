import { boolean, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { billers } from './biller-catalog.schema.js';
import { billerAdapterTypeEnum } from './enums.js';

export const billerAdapters = pgTable('biller_adapters', {
  adapterId: uuid('adapter_id').defaultRandom().primaryKey(),
  billerId: uuid('biller_id')
    .notNull()
    .unique()
    .references(() => billers.billerId, { onDelete: 'cascade' }),
  adapterType: billerAdapterTypeEnum('adapter_type').notNull(),
  endpointUrl: text('endpoint_url').notNull(),
  isActive: boolean('is_active').notNull().default(true),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export type BillerAdapter = typeof billerAdapters.$inferSelect;
export type NewBillerAdapter = typeof billerAdapters.$inferInsert;
