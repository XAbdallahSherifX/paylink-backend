import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  numeric,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import {
  ledgerEntryTypeEnum,
  userRoleEnum,
  verificationLevelEnum,
  walletTopupSourceEnum,
  walletTopupStatusEnum,
} from './enums.js';

export const users = pgTable('users', {
  userId: uuid('user_id').defaultRandom().primaryKey(),
  fullName: varchar('full_name', { length: 255 }).notNull(),
  phoneNumber: varchar('phone_number', { length: 32 }).notNull().unique(),
  email: varchar('email', { length: 255 }).notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  role: userRoleEnum('role').notNull().default('Customer'),
  verificationLevel: verificationLevelEnum('verification_level')
    .notNull()
    .default('Basic'),
  isBlocked: boolean('is_blocked').notNull().default(false),
  blockedUntil: timestamp('blocked_until', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const wallets = pgTable(
  'wallets',
  {
    walletId: uuid('wallet_id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .unique()
      .references(() => users.userId, { onDelete: 'restrict' }),
    currency: varchar('currency', { length: 3 }).notNull().default('EGP'),
    availableBalance: numeric('available_balance', { precision: 19, scale: 2 })
      .notNull()
      .default('0.00'),
    heldBalance: numeric('held_balance', { precision: 19, scale: 2 })
      .notNull()
      .default('0.00'),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check(
      'wallets_available_balance_non_negative',
      sql`${t.availableBalance} >= 0`,
    ),
    check('wallets_held_balance_non_negative', sql`${t.heldBalance} >= 0`),
  ],
);

export const ledgerEntries = pgTable(
  'ledger_entries',
  {
    entryId: uuid('entry_id').defaultRandom().primaryKey(),
    walletId: uuid('wallet_id')
      .notNull()
      .references(() => wallets.walletId, { onDelete: 'restrict' }),
    triggerId: uuid('trigger_id').notNull(),
    entryType: ledgerEntryTypeEnum('entry_type').notNull(),
    amount: numeric('amount', { precision: 19, scale: 2 }).notNull(),
    referenceCode: varchar('reference_code', { length: 128 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index('ledger_entries_wallet_created_idx').on(t.walletId, t.createdAt),
    index('ledger_entries_trigger_idx').on(t.triggerId),
  ],
);

export const walletTopups = pgTable(
  'wallet_topups',
  {
    topupId: uuid('topup_id').defaultRandom().primaryKey(),
    walletId: uuid('wallet_id')
      .notNull()
      .references(() => wallets.walletId, { onDelete: 'restrict' }),
    sourceType: walletTopupSourceEnum('source_type').notNull(),
    amount: numeric('amount', { precision: 19, scale: 2 }).notNull(),
    status: walletTopupStatusEnum('status').notNull(),
    externalReference: varchar('external_reference', { length: 255 }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check('wallet_topups_amount_positive', sql`${t.amount} > 0`),
    index('wallet_topups_wallet_created_idx').on(t.walletId, t.createdAt),
  ],
);

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;

export type Wallet = typeof wallets.$inferSelect;
export type NewWallet = typeof wallets.$inferInsert;

export type LedgerEntry = typeof ledgerEntries.$inferSelect;
export type NewLedgerEntry = typeof ledgerEntries.$inferInsert;

export type WalletTopUp = typeof walletTopups.$inferSelect;
export type NewWalletTopUp = typeof walletTopups.$inferInsert;
