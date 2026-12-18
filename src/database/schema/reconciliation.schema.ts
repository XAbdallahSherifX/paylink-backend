import {
  boolean,
  date,
  index,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { billers } from './biller-catalog.schema.js';
import { discrepancyTypeEnum, settlementFileStatusEnum } from './enums.js';
import { payments } from './payment-processing.schema.js';

export const settlementFiles = pgTable(
  'settlement_files',
  {
    fileId: uuid('file_id').defaultRandom().primaryKey(),
    billerId: uuid('biller_id')
      .notNull()
      .references(() => billers.billerId, { onDelete: 'restrict' }),
    settlementDate: date('settlement_date', { mode: 'string' }).notNull(),
    fileName: varchar('file_name', { length: 255 }).notNull(),
    status: settlementFileStatusEnum('status').notNull().default('Uploaded'),
    errorMessage: text('error_message'),
    processedAt: timestamp('processed_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('settlement_files_biller_date_uidx').on(
      t.billerId,
      t.settlementDate,
    ),
  ],
);

export const reconciliationItems = pgTable(
  'reconciliation_items',
  {
    reconItemId: uuid('recon_item_id').defaultRandom().primaryKey(),
    fileId: uuid('file_id')
      .notNull()
      .references(() => settlementFiles.fileId, { onDelete: 'cascade' }),
    paymentId: uuid('payment_id')
      .unique()
      .references(() => payments.paymentId, { onDelete: 'restrict' }),
    paymentReference: varchar('payment_reference', { length: 64 }),
    billerReference: varchar('biller_reference', { length: 255 }).notNull(),
    billerAmount: numeric('biller_amount', { precision: 19, scale: 2 }),
    paylinkAmount: numeric('paylink_amount', { precision: 19, scale: 2 }),
    paylinkStatus: varchar('paylink_status', { length: 32 }),
    billerStatus: varchar('biller_status', { length: 32 }),
    discrepancyType: discrepancyTypeEnum('discrepancy_type').notNull(),
    category: varchar('category', { length: 64 }),
    description: text('description'),
    isResolved: boolean('is_resolved').notNull().default(false),
  },
  (t) => [index('reconciliation_items_file_idx').on(t.fileId)],
);

export type SettlementFile = typeof settlementFiles.$inferSelect;
export type NewSettlementFile = typeof settlementFiles.$inferInsert;

export type ReconciliationItem = typeof reconciliationItems.$inferSelect;
export type NewReconciliationItem = typeof reconciliationItems.$inferInsert;
