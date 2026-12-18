import { pgEnum } from 'drizzle-orm/pg-core';

export const userRoleEnum = pgEnum('user_role', [
  'Customer',
  'Agent',
  'Support',
  'Admin',
]);
export type UserRole = (typeof userRoleEnum.enumValues)[number];

export const verificationLevelEnum = pgEnum('verification_level', [
  'Basic',
  'Verified',
]);
export type VerificationLevel =
  (typeof verificationLevelEnum.enumValues)[number];

export const ledgerEntryTypeEnum = pgEnum('ledger_entry_type', [
  'TopUp',
  'Hold',
  'Release',
  'Debit',
  'Fee',
  'Commission',
  'Refund',
]);
export type LedgerEntryType = (typeof ledgerEntryTypeEnum.enumValues)[number];

export const platformAccountCodeEnum = pgEnum('platform_account_code', [
  'FEE_INCOME',
]);
export type PlatformAccountCode =
  (typeof platformAccountCodeEnum.enumValues)[number];

export const platformLedgerEntryTypeEnum = pgEnum(
  'platform_ledger_entry_type',
  ['FeeIncome', 'FeeReversal'],
);
export type PlatformLedgerEntryType =
  (typeof platformLedgerEntryTypeEnum.enumValues)[number];

export const walletTopupSourceEnum = pgEnum('wallet_topup_source', [
  'SimulatedCard',
  'AgentCash',
]);
export type WalletTopupSource =
  (typeof walletTopupSourceEnum.enumValues)[number];

export const walletTopupStatusEnum = pgEnum('wallet_topup_status', [
  'Completed',
  'Failed',
]);
export type WalletTopupStatus =
  (typeof walletTopupStatusEnum.enumValues)[number];

export const billerCategoryEnum = pgEnum('biller_category', [
  'Electricity',
  'Water',
  'Mobile',
  'Internet',
]);
export type BillerCategory = (typeof billerCategoryEnum.enumValues)[number];

export const billerAdapterTypeEnum = pgEnum('biller_adapter_type', [
  'REST_JSON',
  'SOAP_XML',
  'ASYNC_REST',
  'BATCH_CSV',
]);
export type BillerAdapterType =
  (typeof billerAdapterTypeEnum.enumValues)[number];

export const paymentStatusEnum = pgEnum('payment_status', [
  'Initiated',
  'FundsHeld',
  'SentToBiller',
  'Completed',
  'Failed',
  'Unknown',
  'Refunded',
  'Rejected',
]);
export type PaymentStatus = (typeof paymentStatusEnum.enumValues)[number];

export const paymentAttemptOutcomeEnum = pgEnum('payment_attempt_outcome', [
  'Accepted',
  'Confirmed',
  'Refused',
  'Timeout',
]);
export type PaymentAttemptOutcome =
  (typeof paymentAttemptOutcomeEnum.enumValues)[number];

export const refundRequestStatusEnum = pgEnum('refund_request_status', [
  'Pending',
  'Approved',
  'Rejected',
]);
export type RefundRequestStatus =
  (typeof refundRequestStatusEnum.enumValues)[number];

export const notificationChannelEnum = pgEnum('notification_channel', [
  'SMS',
  'Email',
  'Push',
]);
export type NotificationChannel =
  (typeof notificationChannelEnum.enumValues)[number];

export const notificationStatusEnum = pgEnum('notification_status', [
  'Pending',
  'Delivered',
  'Undelivered',
]);
export type NotificationStatus =
  (typeof notificationStatusEnum.enumValues)[number];

export const notificationOutcomeEnum = pgEnum('notification_outcome', [
  'Completed',
  'Failed',
]);
export type NotificationOutcome =
  (typeof notificationOutcomeEnum.enumValues)[number];

export const settlementFileStatusEnum = pgEnum('settlement_file_status', [
  'Uploaded',
  'Reconciled',
  'Missing',
  'Rejected',
]);
export type SettlementFileStatus =
  (typeof settlementFileStatusEnum.enumValues)[number];

export const discrepancyTypeEnum = pgEnum('discrepancy_type', [
  'Matched',
  'MissingInPayLink',
  'MissingInBiller',
  'StatusMismatch',
  'AmountMismatch',
  'DuplicateInFile',
]);
export type DiscrepancyType = (typeof discrepancyTypeEnum.enumValues)[number];

export type AuditActionType =
  'MoneyMovement' | 'AccountBlock' | 'RefundApproval' | (string & {});


