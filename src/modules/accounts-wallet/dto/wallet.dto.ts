import { z } from 'zod';
import type {
  LedgerEntry,
  LedgerEntryType,
  PlatformLedgerEntry,
  WalletTopupSource,
} from '../../../database/schema/index.js';
import {
  AUDIT_ACTOR_ROLES,
  type AuditUserRole,
} from '../../audit/constants/audit.constants.js';
import { isValidLuhn } from '../../audit/utils/audit-redactor.util.js';
import type { ComputedWalletBalances } from '../repositories/ledger-entry.repository.js';
import { positiveEgpAmountSchema } from './egp-money.schema.js';

export const DEFAULT_WALLET_HISTORY_PAGE = 1;
export const DEFAULT_WALLET_HISTORY_PAGE_SIZE = 20;
export const MAX_WALLET_HISTORY_PAGE_SIZE = 100;

/**
 * Maximum supported 1-based page number for wallet transaction history.
 * Combined with `MAX_WALLET_HISTORY_PAGE_SIZE` (100), this bounds the
 * computed SQL `OFFSET = (page - 1) * pageSize` to at most 99,999,900,
 * safely within JavaScript safe integers and PostgreSQL `BIGINT` bounds.
 */
export const MAX_WALLET_HISTORY_PAGE = 1_000_000;

const MAX_SAFE_INTEGER_DIGIT_LENGTH = String(Number.MAX_SAFE_INTEGER).length;

function parsePositiveIntegerQuery(
  fieldName: string,
  defaultValue: number,
  maxValue: number,
) {
  return z
    .union([z.number(), z.string()])
    .optional()
    .transform((value, ctx) => {
      if (value === undefined) {
        return defaultValue;
      }

      let parsed: number;
      if (typeof value === 'string') {
        const trimmed = value.trim();
        if (
          trimmed.length === 0 ||
          trimmed.length > MAX_SAFE_INTEGER_DIGIT_LENGTH ||
          !/^[1-9]\d*$/.test(trimmed)
        ) {
          ctx.addIssue({
            code: 'custom',
            message: `${fieldName} must be a positive safe integer`,
          });
          return z.NEVER;
        }
        parsed = Number(trimmed);
      } else {
        parsed = value;
      }

      if (!Number.isSafeInteger(parsed)) {
        ctx.addIssue({
          code: 'custom',
          message: `${fieldName} must be a positive safe integer`,
        });
        return z.NEVER;
      }

      if (parsed < 1) {
        ctx.addIssue({
          code: 'custom',
          message: `${fieldName} must be at least 1`,
        });
        return z.NEVER;
      }

      if (parsed > maxValue) {
        ctx.addIssue({
          code: 'custom',
          message: `${fieldName} must not exceed ${maxValue}`,
        });
        return z.NEVER;
      }

      return parsed;
    });
}

export const walletTransactionsQuerySchema = z.strictObject({
  page: parsePositiveIntegerQuery(
    'page',
    DEFAULT_WALLET_HISTORY_PAGE,
    MAX_WALLET_HISTORY_PAGE,
  ),
  pageSize: parsePositiveIntegerQuery(
    'pageSize',
    DEFAULT_WALLET_HISTORY_PAGE_SIZE,
    MAX_WALLET_HISTORY_PAGE_SIZE,
  ),
});

export const cardNumberInputSchema = z
  .string({ error: 'Card number must be a string' })
  .transform((value) => value.trim().replace(/[ -]+/g, ''))
  .refine(
    (digits) => /^\d{13,19}$/.test(digits),
    'Card number must contain 13 to 19 digits',
  )
  .refine(
    (digits) => isValidLuhn(digits),
    'Card number failed Luhn checksum validation',
  );

export const cardTopUpDtoSchema = z.strictObject({
  amount: positiveEgpAmountSchema,
  cardNumber: cardNumberInputSchema,
  expiryMonth: z
    .number({ error: 'Expiry month must be an integer between 1 and 12' })
    .int('Expiry month must be an integer between 1 and 12')
    .min(1, 'Expiry month must be between 1 and 12')
    .max(12, 'Expiry month must be between 1 and 12'),
  expiryYear: z
    .number({ error: 'Expiry year must be an integer between 2000 and 2100' })
    .int('Expiry year must be an integer between 2000 and 2100')
    .min(2000, 'Expiry year must be between 2000 and 2100')
    .max(2100, 'Expiry year must be between 2000 and 2100'),
  cvv: z
    .string({ error: 'CVV must be a string' })
    .trim()
    .regex(/^\d{3,4}$/, 'CVV must be 3 or 4 digits'),
});

export const agentCashTopUpDtoSchema = z.strictObject({
  targetUserId: z.uuid('Target user ID must be a valid UUID'),
  amount: positiveEgpAmountSchema,
  externalReference: z
    .string({ error: 'External reference must be a string' })
    .trim()
    .min(1, 'External reference must not be empty')
    .max(255, 'External reference must not exceed 255 characters')
    .optional(),
});

export type WalletTransactionsQueryInput = z.input<
  typeof walletTransactionsQuerySchema
>;
export type WalletTransactionsQueryDto = z.output<
  typeof walletTransactionsQuerySchema
>;

export type CardTopUpDtoInput = z.input<typeof cardTopUpDtoSchema>;
export type CardTopUpDto = z.output<typeof cardTopUpDtoSchema>;

export type AgentCashTopUpDtoInput = z.input<typeof agentCashTopUpDtoSchema>;
export type AgentCashTopUpDto = z.output<typeof agentCashTopUpDtoSchema>;

export interface WalletBalanceDto {
  walletId: string;
  currency: string;
  availableBalance: string;
  heldBalance: string;
}

export interface WalletPaginationMetaDto {
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

export interface WalletTransactionHistoryItemDto {
  recordType: 'LedgerEntry' | 'RejectedPayment';
  entryId: string | null;
  triggerId: string;
  referenceCode: string;
  transactionType: LedgerEntryType | 'Payment';
  ledgerAmount: string | null;
  billerName: string | null;
  billAmount: string | null;
  serviceFee: string | null;
  totalAmount: string;
  status: string | null;
  failureReason: string | null;
  sourceType: WalletTopupSource | null;
  createdAt: string;
}

export interface PaginatedWalletHistoryDto {
  walletId: string;
  currency: string;
  items: WalletTransactionHistoryItemDto[];
  pagination: WalletPaginationMetaDto;
}

export interface CardTopUpResponseDto {
  topUpId: string;
  walletId: string;
  currency: string;
  sourceType: 'SimulatedCard';
  status: 'Completed';
  amount: string;
  fee: '0.00';
  commission: '0.00';
  cardLast4: string;
  referenceCode: string;
  externalReference: string;
  availableBalance: string;
  heldBalance: string;
  createdAt: string;
}

export interface AgentCashTopUpResponseDto {
  topUpId: string;
  walletId: string;
  customerId: string;
  agentId: string;
  currency: string;
  sourceType: 'AgentCash';
  status: 'Completed';
  amount: string;
  fee: '0.00';
  commission: '0.00';
  referenceCode: string;
  externalReference: string;
  availableBalance: string;
  heldBalance: string;
  createdAt: string;
}

export type LedgerAuditActor =
  | { actorRole: AuditUserRole; actorId: string }
  | { actorRole: typeof AUDIT_ACTOR_ROLES.System; actorId?: null };

export interface LedgerOperationOptions {
  referenceCode?: string;
  actor?: LedgerAuditActor;
  reason?: string;
}

export interface FinalizeChargeResult {
  debitEntry: LedgerEntry;
  feeEntry: LedgerEntry | null;
  platformFeeEntry: PlatformLedgerEntry | null;
  balances: ComputedWalletBalances;
}
