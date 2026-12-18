import { z } from 'zod';

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export const settlementDateParamSchema = z
  .string()
  .trim()
  .regex(ISO_DATE_REGEX, 'settlementDate must be a valid YYYY-MM-DD date')
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  }, 'settlementDate must be a real calendar date');

export const fileIdParamSchema = z.uuid('fileId must be a valid UUID');

export const runReconciliationDtoSchema = z.object({
  billerId: z.uuid('billerId must be a valid UUID'),
  settlementDate: settlementDateParamSchema,
  fileName: z
    .string()
    .trim()
    .min(1, 'fileName is required')
    .max(255, 'fileName must be at most 255 characters'),
  content: z.string().min(1, 'Settlement file content is required'),
  format: z.enum(['csv', 'json']).optional(),
});

export type RunReconciliationDto = z.infer<typeof runReconciliationDtoSchema>;

export interface SettlementFileLine {
  readonly lineNumber: number;
  readonly paymentReference: string;
  readonly billerReference: string;
  readonly billAmount: string;
  readonly settlementDate: string;
  readonly billerStatus: string;
}

export type ReconciliationDiscrepancyCategory =
  | 'Matched'
  | 'ResolvedConfirmed'
  | 'ResolvedNotReceived'
  | 'SettledButFailedInPayLink'
  | 'CompletedMissingInSettlement'
  | 'UnknownToPayLink'
  | 'AmountMismatch'
  | 'DuplicateLineInFile';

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
  readonly discrepancyType:
    | 'Matched'
    | 'MissingInPayLink'
    | 'MissingInBiller'
    | 'StatusMismatch'
    | 'AmountMismatch';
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
  readonly status: 'Uploaded' | 'Reconciled' | 'Missing' | 'Rejected';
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
