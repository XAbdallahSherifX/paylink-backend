import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import {
  ledgerEntryTypeEnum,
  platformAccountCodeEnum,
  platformLedgerEntryTypeEnum,
  userRoleEnum,
  verificationLevelEnum,
  walletTopupSourceEnum,
  walletTopupStatusEnum,
} from './enums.js';

export const users = pgTable(
  'users',
  {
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
  },
  (t) => [uniqueIndex('users_email_lower_uidx').on(sql`lower(${t.email})`)],
);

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

export const platformAccounts = pgTable('platform_accounts', {
  accountId: uuid('account_id').defaultRandom().primaryKey(),
  accountCode: platformAccountCodeEnum('account_code').notNull().unique(),
  currency: varchar('currency', { length: 3 }).notNull().default('EGP'),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const platformLedgerEntries = pgTable(
  'platform_ledger_entries',
  {
    entryId: uuid('entry_id').defaultRandom().primaryKey(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => platformAccounts.accountId, { onDelete: 'restrict' }),
    triggerId: uuid('trigger_id').notNull(),
    entryType: platformLedgerEntryTypeEnum('entry_type').notNull(),
    amount: numeric('amount', { precision: 19, scale: 2 }).notNull(),
    referenceCode: varchar('reference_code', { length: 128 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check(
      'platform_ledger_entries_amount_sign_check',
      sql`(${t.entryType} = 'FeeIncome' AND ${t.amount} > 0) OR (${t.entryType} = 'FeeReversal' AND ${t.amount} < 0)`,
    ),
    uniqueIndex('platform_ledger_entries_account_trigger_type_uidx').on(
      t.accountId,
      t.triggerId,
      t.entryType,
    ),
    index('platform_ledger_entries_account_created_idx').on(
      t.accountId,
      t.createdAt,
    ),
    index('platform_ledger_entries_trigger_idx').on(t.triggerId),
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

export type PlatformAccount = typeof platformAccounts.$inferSelect;
export type NewPlatformAccount = typeof platformAccounts.$inferInsert;

export type PlatformLedgerEntry = typeof platformLedgerEntries.$inferSelect;
export type NewPlatformLedgerEntry = typeof platformLedgerEntries.$inferInsert;
