import { z } from 'zod';
import {
  compareMoney,
  isPositiveMoney,
  toMoney,
} from '../../../common/utils/money.util.js';
import type {
  DiscrepancyType,
  SettlementFileStatus,
} from '../../../database/schema/index.js';

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Maximum value representable in PostgreSQL `DECIMAL(19, 2)`.
 */
export const MAX_SETTLEMENT_EGP_AMOUNT = '99999999999999999.99';

/**
 * Strict exact 2-decimal EGP monetary string (e.g., "350.00", "0.50", "12500.75").
 * Rejects floats, negative numbers, leading zeros (like "005.00"), scientific notation,
 * or values with != 2 decimal places (like "350", "350.5", "350.555").
 */
export const EXACT_TWO_DECIMAL_EGP_REGEX = /^(?:0|[1-9]\d*)\.\d{2}$/;

const EXACT_EGP_ERROR =
  'billAmount must be a positive exact 2-decimal EGP string (e.g. "350.00")';

/**
 * Validates a real calendar date string in `YYYY-MM-DD` format (Africa/Cairo settlement date).
 */
export const settlementDateParamSchema = z
  .string({ error: 'settlementDate must be a YYYY-MM-DD date string' })
  .trim()
  .regex(ISO_DATE_REGEX, 'settlementDate must be a valid YYYY-MM-DD date')
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return (
      !Number.isNaN(parsed.getTime()) &&
      parsed.toISOString().slice(0, 10) === value
    );
  }, 'settlementDate must be a real calendar date');

/**
 * Validates a settlement file UUID path parameter.
 */
export const fileIdParamSchema = z.uuid('fileId must be a valid UUID');

/**
 * Validates a biller settlement amount as a strictly positive exact 2-decimal EGP string.
 */
export const settlementBillAmountSchema = z
  .string({ error: EXACT_EGP_ERROR })
  .trim()
  .superRefine((value, ctx) => {
    if (!EXACT_TWO_DECIMAL_EGP_REGEX.test(value)) {
      ctx.addIssue({
        code: 'custom',
        message: EXACT_EGP_ERROR,
      });
      return;
    }

    if (!isPositiveMoney(value)) {
      ctx.addIssue({
        code: 'custom',
        message: 'billAmount must be greater than 0.00 EGP',
      });
      return;
    }

    if (compareMoney(value, MAX_SETTLEMENT_EGP_AMOUNT) > 0) {
      ctx.addIssue({
        code: 'custom',
        message: `billAmount must not exceed ${MAX_SETTLEMENT_EGP_AMOUNT} EGP`,
      });
    }
  })
  .transform((value) => toMoney(value));

/**
 * Validates settlement file upload/ingestion metadata.
 */
export const settlementFileMetadataSchema = z.object({
  billerId: z.uuid('billerId must be a valid UUID'),
  settlementDate: settlementDateParamSchema,
  fileName: z
    .string({ error: 'fileName is required' })
    .trim()
    .min(1, 'fileName is required')
    .max(255, 'fileName must be at most 255 characters'),
});

export type SettlementFileMetadataDto = z.infer<
  typeof settlementFileMetadataSchema
>;

/**
 * Validates the full HTTP payload for ingesting & reconciling a biller settlement file.
 */
export const runReconciliationDtoSchema = settlementFileMetadataSchema.extend({
  content: z
    .string({ error: 'Settlement file content is required' })
    .min(1, 'Settlement file content is required'),
  format: z.enum(['csv', 'json']).optional(),
});

export type RunReconciliationDto = z.infer<typeof runReconciliationDtoSchema>;

/**
 * Validates a single parsed settlement row before matching against PaymentRepository.
 */
export const settlementFileRowSchema = z.object({
  lineNumber: z.number().int().positive('lineNumber must be a positive integer'),
  paymentReference: z
    .string({ error: 'paymentReference is required' })
    .trim()
    .min(1, 'paymentReference is required')
    .max(64, 'paymentReference must be at most 64 characters'),
  billerReference: z
    .string({ error: 'billerReference is required' })
    .trim()
    .min(1, 'billerReference is required')
    .max(255, 'billerReference must be at most 255 characters'),
  billAmount: settlementBillAmountSchema,
  settlementDate: settlementDateParamSchema,
  billerStatus: z
    .string({ error: 'billerStatus is required' })
    .trim()
    .min(1, 'billerStatus is required')
    .max(32, 'billerStatus must be at most 32 characters'),
});

export type SettlementFileLine = z.infer<typeof settlementFileRowSchema>;

export type ReconciliationDiscrepancyCategory =
  | 'Matched'
  | 'ResolvedConfirmed'
  | 'ResolvedNotReceived'
  | 'SettledButFailedInPayLink'
  | 'CompletedMissingInSettlement'
  | 'UnknownToPayLink'
  | 'AmountMismatch'
  | 'DuplicateInSettlement';

export interface ReconciliationItemReportDto {
  readonly reconItemId: string;
  readonly fileId: string;
  readonly paymentId: string | null;
  readonly paymentReference: string;
  readonly billerReference: string;
  readonly billerId: string;
  readonly billerName: string;
  readonly paylinkAmount: string | null;
  readonly billerAmount: string | null;
  readonly varianceAmount: string | null;
  readonly paylinkStatus: string | null;
  readonly billerStatus: string | null;
  readonly discrepancyType: DiscrepancyType;
  readonly category: ReconciliationDiscrepancyCategory;
  readonly description: string;
  readonly isResolved: boolean;
}

export interface ReconciliationFileReportDto {
  readonly fileId: string | null;
  readonly billerId: string;
  readonly billerName: string;
  readonly settlementDate: string;
  readonly fileName: string | null;
  readonly status: SettlementFileStatus;
  readonly processedAt: string | null;
  readonly idempotentReplay: boolean;
  readonly errorMessage: string | null;
  readonly summary: {
    readonly matchedCount: number;
    readonly matchedTotalAmount: string;
    readonly resolvedConfirmedCount: number;
    readonly resolvedNotReceivedCount: number;
    readonly discrepancyCount: number;
  };
  readonly matchedItems: readonly ReconciliationItemReportDto[];
  readonly resolvedUnknowns: readonly ReconciliationItemReportDto[];
  readonly discrepancies: readonly ReconciliationItemReportDto[];
}

export interface DailyReconciliationReportDto {
  readonly settlementDate: string;
  readonly summary: {
    readonly totalBillers: number;
    readonly reconciledBillers: number;
    readonly missingBillers: number;
    readonly rejectedFiles: number;
    readonly matchedCount: number;
    readonly matchedTotalAmount: string;
    readonly resolvedConfirmedCount: number;
    readonly resolvedNotReceivedCount: number;
    readonly discrepancyCount: number;
  };
  readonly billerReports: readonly ReconciliationFileReportDto[];
  readonly discrepancies: readonly ReconciliationItemReportDto[];
}
