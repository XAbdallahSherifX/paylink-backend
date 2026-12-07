import {
  boolean,
  index,
  jsonb,
  pgTable,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { billerCategoryEnum } from './enums.js';

export const billers = pgTable('billers', {
  billerId: uuid('biller_id').defaultRandom().primaryKey(),
  name: varchar('name', { length: 128 }).notNull().unique(),
  category: billerCategoryEnum('category').notNull(),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const billerServices = pgTable(
  'biller_services',
  {
    serviceId: uuid('service_id').defaultRandom().primaryKey(),
    billerId: uuid('biller_id')
      .notNull()
      .references(() => billers.billerId, { onDelete: 'restrict' }),
    serviceName: varchar('service_name', { length: 128 }).notNull(),
    requiredFieldsSchema: jsonb('required_fields_schema')
      .$type<Record<string, unknown>>()
      .notNull(),
    isActive: boolean('is_active').notNull().default(true),
  },
  (t) => [
    uniqueIndex('biller_services_biller_name_uidx').on(
      t.billerId,
      t.serviceName,
    ),
    index('biller_services_biller_idx').on(t.billerId),
  ],
);

export type Biller = typeof billers.$inferSelect;
export type NewBiller = typeof billers.$inferInsert;

export type BillerService = typeof billerServices.$inferSelect;
export type NewBillerService = typeof billerServices.$inferInsert;
