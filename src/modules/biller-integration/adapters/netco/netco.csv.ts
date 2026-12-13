import {
  positiveEgpAmountSchema,
  toCanonicalEgpAmount,
} from '../../dto/egp-money.schema.js';
import { BillerResponseParseError } from '../../errors/biller-integration.errors.js';
import type { StagedNetCoPayment } from './netco.store.js';

export const NETCO_OUTBOUND_CSV_HEADER = [
  'payment_reference',
  'idempotency_key',
  'subscriber_account',
  'amount_egp',
  'currency',
  'staged_at',
] as const;

export interface ParsedNetCoResultRow {
  readonly lineNumber: number;
  readonly paymentReference: string;
  readonly outcome: 'Confirmed' | 'Refused';
  readonly billerTransactionId: string | null;
  readonly amount: string | null;
  readonly rawErrorCode: string | null;
  readonly processedAt: Date;
  readonly receiptNumber: string | null;
}

export interface NetCoCsvRowError {
  readonly lineNumber: number;
  readonly paymentReference: string | null;
  readonly reason: string;
}

export interface ParsedNetCoResultCsv {
  readonly totalRows: number;
  readonly rows: ParsedNetCoResultRow[];
  readonly rowErrors: NetCoCsvRowError[];
}

const CONFIRMED_CSV_STATUSES = new Set([
  'CONFIRMED',
  'PAID',
  'SUCCESS',
  'COMPLETED',
]);
const REFUSED_CSV_STATUSES = new Set([
  'REFUSED',
  'FAILED',
  'REJECTED',
  'DECLINED',
  'ERROR',
]);

/**
 * Escapes a single CSV field per RFC 4180.
 */
export function escapeCsvField(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/**
 * Generates an RFC-4180 daily outbound batch CSV for staged NetCo payments.
 * Validates every row's EGP amount as an exact positive DECIMAL(19, 2) string.
 */
export function generateNetCoBatchCsv(
  entries: readonly StagedNetCoPayment[],
): string {
  const lines: string[] = [NETCO_OUTBOUND_CSV_HEADER.join(',')];

  for (const entry of entries) {
    const validatedAmount = positiveEgpAmountSchema.parse(entry.amount);
    const row = [
      entry.paymentReference,
      entry.idempotencyKey,
      entry.customerIdentifier,
      validatedAmount,
      entry.currency,
      entry.stagedAt.toISOString(),
    ].map(escapeCsvField);
    lines.push(row.join(','));
  }

  return `${lines.join('\n')}\n`;
}

/**
 * RFC-4180 compliant CSV tokenizer supporting UTF-8 BOM, CRLF/LF endings,
 * quoted fields with escaped `""`, and embedded commas/newlines.
 */
function parseCsvRecords(
  rawContent: string,
): Array<{ lineNumber: number; fields: string[] }> {
  const content = rawContent.startsWith('\uFEFF')
    ? rawContent.slice(1)
    : rawContent;

  const records: Array<{ lineNumber: number; fields: string[] }> = [];
  let fields: string[] = [];
  let current = '';
  let inQuotes = false;
  let lineNumber = 1;
  let recordStartLine = 1;

  for (let i = 0; i < content.length; i++) {
    const ch = content[i]!;

    if (inQuotes) {
      if (ch === '"') {
        if (content[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === '\n') {
          lineNumber++;
        }
        current += ch;
      }
      continue;
    }

    if (ch === '"') {
      if (current.length > 0) {
        throw new BillerResponseParseError(
          `Unexpected quote inside unquoted CSV field on line ${lineNumber}`,
          'NETCO_MALFORMED_CSV',
        );
      }
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(current);
      current = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && content[i + 1] === '\n') {
        i++;
      }
      fields.push(current);
      if (fields.some((f) => f.trim().length > 0)) {
        records.push({ lineNumber: recordStartLine, fields });
      }
      fields = [];
      current = '';
      lineNumber++;
      recordStartLine = lineNumber;
    } else {
      current += ch;
    }
  }

  if (inQuotes) {
    throw new BillerResponseParseError(
      'Unterminated quoted field in NetCo result CSV',
      'NETCO_MALFORMED_CSV',
    );
  }

  fields.push(current);
  if (fields.some((f) => f.trim().length > 0)) {
    records.push({ lineNumber: recordStartLine, fields });
  }

  return records;
}

function resolveColumnIndex(
  headerMap: Map<string, number>,
  aliases: readonly string[],
): number {
  for (const alias of aliases) {
    const idx = headerMap.get(alias);
    if (idx !== undefined) {
      return idx;
    }
  }
  return -1;
}

function readCell(fields: string[], index: number): string | null {
  if (index < 0 || index >= fields.length) {
    return null;
  }
  const trimmed = fields[index]!.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Parses a next-morning NetCo result CSV into typed Confirmed / Refused rows.
 * Throws `BillerResponseParseError` if the CSV itself is malformed or missing
 * required headers; isolates individual malformed data rows into `rowErrors`
 * so valid rows in the same batch are still finalized.
 */
export function parseNetCoResultCsv(csvContent: string): ParsedNetCoResultCsv {
  const records = parseCsvRecords(csvContent);
  if (records.length === 0) {
    throw new BillerResponseParseError(
      'NetCo result CSV is empty',
      'NETCO_EMPTY_CSV',
    );
  }

  const headerRecord = records[0]!;
  const headerMap = new Map<string, number>();
  headerRecord.fields.forEach((rawHeader, idx) => {
    headerMap.set(rawHeader.trim().toLowerCase(), idx);
  });

  const paymentRefIdx = resolveColumnIndex(headerMap, [
    'payment_reference',
    'paymentreference',
    'reference',
  ]);
  const statusIdx = resolveColumnIndex(headerMap, ['status', 'result_status']);

  if (paymentRefIdx === -1 || statusIdx === -1) {
    throw new BillerResponseParseError(
      'NetCo result CSV missing required header columns (payment_reference, status)',
      'NETCO_MISSING_CSV_HEADERS',
    );
  }

  const txnIdIdx = resolveColumnIndex(headerMap, [
    'biller_transaction_id',
    'netco_transaction_id',
    'transaction_id',
  ]);
  const amountIdx = resolveColumnIndex(headerMap, ['amount_egp', 'amount']);
  const errorCodeIdx = resolveColumnIndex(headerMap, [
    'error_code',
    'rejection_code',
    'reason_code',
  ]);
  const processedAtIdx = resolveColumnIndex(headerMap, [
    'processed_at',
    'confirmed_at',
    'settled_at',
  ]);
  const receiptIdx = resolveColumnIndex(headerMap, [
    'receipt_number',
    'receipt_no',
  ]);

  const dataRecords = records.slice(1);
  const rows: ParsedNetCoResultRow[] = [];
  const rowErrors: NetCoCsvRowError[] = [];

  for (const record of dataRecords) {
    const paymentReference = readCell(record.fields, paymentRefIdx);
    const rawStatus = readCell(record.fields, statusIdx)?.toUpperCase() ?? null;

    if (!paymentReference) {
      rowErrors.push({
        lineNumber: record.lineNumber,
        paymentReference: null,
        reason: 'Missing payment_reference',
      });
      continue;
    }

    if (!rawStatus) {
      rowErrors.push({
        lineNumber: record.lineNumber,
        paymentReference,
        reason: 'Missing status',
      });
      continue;
    }

    const billerTransactionId = readCell(record.fields, txnIdIdx);
    const rawAmount = readCell(record.fields, amountIdx);
    const rawErrorCode = readCell(record.fields, errorCodeIdx);
    const rawProcessedAt = readCell(record.fields, processedAtIdx);
    const receiptNumber = readCell(record.fields, receiptIdx);

    let normalizedAmount: string | null = null;
    if (rawAmount !== null) {
      try {
        normalizedAmount = toCanonicalEgpAmount(rawAmount);
      } catch {
        rowErrors.push({
          lineNumber: record.lineNumber,
          paymentReference,
          reason: `Invalid monetary amount "${rawAmount}"`,
        });
        continue;
      }
    }

    let processedAt = new Date();
    if (rawProcessedAt !== null) {
      const parsedDate = new Date(rawProcessedAt);
      if (Number.isNaN(parsedDate.getTime())) {
        rowErrors.push({
          lineNumber: record.lineNumber,
          paymentReference,
          reason: `Invalid processed_at timestamp "${rawProcessedAt}"`,
        });
        continue;
      }
      processedAt = parsedDate;
    }

    if (CONFIRMED_CSV_STATUSES.has(rawStatus)) {
      if (!billerTransactionId) {
        rowErrors.push({
          lineNumber: record.lineNumber,
          paymentReference,
          reason: 'Confirmed row missing biller_transaction_id',
        });
        continue;
      }
      if (
        normalizedAmount === null ||
        !positiveEgpAmountSchema.safeParse(normalizedAmount).success
      ) {
        rowErrors.push({
          lineNumber: record.lineNumber,
          paymentReference,
          reason: 'Confirmed row missing valid positive EGP amount',
        });
        continue;
      }

      rows.push({
        lineNumber: record.lineNumber,
        paymentReference,
        outcome: 'Confirmed',
        billerTransactionId,
        amount: normalizedAmount,
        rawErrorCode: null,
        processedAt,
        receiptNumber,
      });
      continue;
    }

    if (REFUSED_CSV_STATUSES.has(rawStatus)) {
      rows.push({
        lineNumber: record.lineNumber,
        paymentReference,
        outcome: 'Refused',
        billerTransactionId,
        amount: normalizedAmount,
        rawErrorCode,
        processedAt,
        receiptNumber,
      });
      continue;
    }

    rowErrors.push({
      lineNumber: record.lineNumber,
      paymentReference,
      reason: `Unrecognized NetCo result status "${rawStatus}"`,
    });
  }

  return {
    totalRows: dataRecords.length,
    rows,
    rowErrors,
  };
}
