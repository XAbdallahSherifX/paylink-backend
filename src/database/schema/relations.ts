import { relations } from 'drizzle-orm';
import {
  ledgerEntries,
  platformAccounts,
  platformLedgerEntries,
  users,
  wallets,
  walletTopups,
} from './accounts-wallet.schema.js';
import { auditLogs } from './audit.schema.js';
import { billers, billerServices } from './biller-catalog.schema.js';
import { billerAdapters } from './biller-integration.schema.js';
import { promotions } from './fees-commissions.schema.js';
import { notifications } from './notifications.schema.js';
import {
  paymentAttempts,
  payments,
  refundRequests,
} from './payment-processing.schema.js';
import {
  reconciliationItems,
  settlementFiles,
} from './reconciliation.schema.js';

export const usersRelations = relations(users, ({ one, many }) => ({
  wallet: one(wallets),
  customerPayments: many(payments, { relationName: 'payment_customer' }),
  agentPayments: many(payments, { relationName: 'payment_agent' }),
  requestedRefunds: many(refundRequests, { relationName: 'refund_requester' }),
  reviewedRefunds: many(refundRequests, { relationName: 'refund_reviewer' }),
  auditLogs: many(auditLogs),
  notifications: many(notifications),
}));

export const walletsRelations = relations(wallets, ({ one, many }) => ({
  user: one(users, {
    fields: [wallets.userId],
    references: [users.userId],
  }),
  ledgerEntries: many(ledgerEntries),
  topups: many(walletTopups),
}));

export const ledgerEntriesRelations = relations(ledgerEntries, ({ one }) => ({
  wallet: one(wallets, {
    fields: [ledgerEntries.walletId],
    references: [wallets.walletId],
  }),
}));

export const walletTopupsRelations = relations(walletTopups, ({ one }) => ({
  wallet: one(wallets, {
    fields: [walletTopups.walletId],
    references: [wallets.walletId],
  }),
}));

export const platformAccountsRelations = relations(
  platformAccounts,
  ({ many }) => ({
    ledgerEntries: many(platformLedgerEntries),
  }),
);

export const platformLedgerEntriesRelations = relations(
  platformLedgerEntries,
  ({ one }) => ({
    account: one(platformAccounts, {
      fields: [platformLedgerEntries.accountId],
      references: [platformAccounts.accountId],
    }),
  }),
);

export const billersRelations = relations(billers, ({ one, many }) => ({
  adapter: one(billerAdapters),
  services: many(billerServices),
  promotions: many(promotions),
  settlementFiles: many(settlementFiles),
}));

export const billerAdaptersRelations = relations(billerAdapters, ({ one }) => ({
  biller: one(billers, {
    fields: [billerAdapters.billerId],
    references: [billers.billerId],
  }),
}));

export const billerServicesRelations = relations(
  billerServices,
  ({ one, many }) => ({
    biller: one(billers, {
      fields: [billerServices.billerId],
      references: [billers.billerId],
    }),
    payments: many(payments),
  }),
);

export const promotionsRelations = relations(promotions, ({ one }) => ({
  biller: one(billers, {
    fields: [promotions.billerId],
    references: [billers.billerId],
  }),
}));

export const paymentsRelations = relations(payments, ({ one, many }) => ({
  customer: one(users, {
    fields: [payments.customerId],
    references: [users.userId],
    relationName: 'payment_customer',
  }),
  agent: one(users, {
    fields: [payments.agentId],
    references: [users.userId],
    relationName: 'payment_agent',
  }),
  service: one(billerServices, {
    fields: [payments.serviceId],
    references: [billerServices.serviceId],
  }),
  attempts: many(paymentAttempts),
  refundRequest: one(refundRequests),
  notifications: many(notifications),
  reconciliationItem: one(reconciliationItems),
}));

export const paymentAttemptsRelations = relations(
  paymentAttempts,
  ({ one }) => ({
    payment: one(payments, {
      fields: [paymentAttempts.paymentId],
      references: [payments.paymentId],
    }),
  }),
);

export const refundRequestsRelations = relations(refundRequests, ({ one }) => ({
  payment: one(payments, {
    fields: [refundRequests.paymentId],
    references: [payments.paymentId],
  }),
  requestedBy: one(users, {
    fields: [refundRequests.requestedByUserId],
    references: [users.userId],
    relationName: 'refund_requester',
  }),
  reviewedBy: one(users, {
    fields: [refundRequests.reviewedBySupportId],
    references: [users.userId],
    relationName: 'refund_reviewer',
  }),
}));

export const notificationsRelations = relations(notifications, ({ one }) => ({
  user: one(users, {
    fields: [notifications.userId],
    references: [users.userId],
  }),
  payment: one(payments, {
    fields: [notifications.paymentId],
    references: [payments.paymentId],
  }),
}));

export const settlementFilesRelations = relations(
  settlementFiles,
  ({ one, many }) => ({
    biller: one(billers, {
      fields: [settlementFiles.billerId],
      references: [billers.billerId],
    }),
    items: many(reconciliationItems),
  }),
);

export const reconciliationItemsRelations = relations(
  reconciliationItems,
  ({ one }) => ({
    file: one(settlementFiles, {
      fields: [reconciliationItems.fileId],
      references: [settlementFiles.fileId],
    }),
    payment: one(payments, {
      fields: [reconciliationItems.paymentId],
      references: [payments.paymentId],
    }),
  }),
);

export const auditLogsRelations = relations(auditLogs, ({ one }) => ({
  actor: one(users, {
    fields: [auditLogs.actorId],
    references: [users.userId],
  }),
}));
