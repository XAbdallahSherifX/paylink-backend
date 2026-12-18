import { Injectable } from '@nestjs/common';
import {
  settlementDateParamSchema,
  settlementFileRowSchema,
  type SettlementFileLine,
} from '../dto/reconciliation.dto.js';

export class SettlementFileParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SettlementFileParseError';
  }
}

export interface ParseSettlementFileInput {
  readonly content: string;
  readonly expectedSettlementDate: string;
  readonly format?: 'csv' | 'json';
}

export interface ParsedSettlementFile {
  readonly lines: readonly SettlementFileLine[];
  readonly settlementDate: string;
}

const REQUIRED_CSV_COLUMNS = [
  'payment_reference',
  'biller_reference',
  'bill_amount',
  'settlement_date',
] as const;

function normalizeHeaderName(raw: string): string {
  return raw
    .trim()
    .replace(/^\uFEFF/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
}

function splitCsvRow(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }

  if (inQuotes) {
    throw new SettlementFileParseError('Malformed CSV: unclosed quoted field');
  }

  fields.push(current);
  return fields;
}

@Injectable()
export class SettlementFileParser {
  parse(input: ParseSettlementFileInput): ParsedSettlementFile {
    const expectedDateResult = settlementDateParamSchema.safeParse(
      input.expectedSettlementDate,
    );
    if (!expectedDateResult.success) {
      throw new SettlementFileParseError(
        `Invalid expected settlementDate: ${expectedDateResult.error.issues[0]?.message ?? 'invalid date'}`,
      );
    }
    const expectedDate = expectedDateResult.data;

    const trimmed = input.content.trim();
    if (trimmed.length === 0) {
      throw new SettlementFileParseError('Settlement file content is empty');
    }

    const format =
      input.format ??
      (trimmed.startsWith('{') || trimmed.startsWith('[') ? 'json' : 'csv');

    const lines =
      format === 'json'
        ? this.parseJson(trimmed, expectedDate)
        : this.parseCsv(trimmed, expectedDate);

    return {
      lines,
      settlementDate: expectedDate,
    };
  }

  private parseCsv(
    content: string,
    expectedDate: string,
  ): readonly SettlementFileLine[] {
    const rawLines = content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    if (rawLines.length === 0) {
      throw new SettlementFileParseError('Settlement CSV file is empty');
    }

    const headerFields = splitCsvRow(rawLines[0]).map(normalizeHeaderName);
    const columnIndex = new Map<string, number>();
    headerFields.forEach((col, idx) => {
      if (col.length > 0) {
        columnIndex.set(col, idx);
      }
    });

    const missingColumns = REQUIRED_CSV_COLUMNS.filter(
      (col) => !columnIndex.has(col),
    );
    if (missingColumns.length > 0) {
      throw new SettlementFileParseError(
        `Malformed CSV settlement file: missing required column(s): ${missingColumns.join(', ')}`,
      );
    }

    const parsedLines: SettlementFileLine[] = [];

    for (let i = 1; i < rawLines.length; i += 1) {
      const lineNumber = i + 1;
      const values = splitCsvRow(rawLines[i]);
      if (values.length !== headerFields.length) {
        throw new SettlementFileParseError(
          `Malformed CSV at line ${lineNumber}: expected ${headerFields.length} columns, received ${values.length}`,
        );
      }

      const rawStatus = columnIndex.has('biller_status')
        ? values[columnIndex.get('biller_status')!]
        : 'SETTLED';

      const validated = this.validateRow(
        {
          lineNumber,
          paymentReference: values[columnIndex.get('payment_reference')!],
          billerReference: values[columnIndex.get('biller_reference')!],
          billAmount: values[columnIndex.get('bill_amount')!],
          settlementDate: values[columnIndex.get('settlement_date')!],
          billerStatus: rawStatus.trim().length > 0 ? rawStatus : 'SETTLED',
        },
        expectedDate,
      );

      parsedLines.push(validated);
    }

    return parsedLines;
  }

  private parseJson(
    content: string,
    expectedDate: string,
  ): readonly SettlementFileLine[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch (error) {
      throw new SettlementFileParseError(
        `Malformed JSON settlement file: ${error instanceof Error ? error.message : 'invalid JSON syntax'}`,
      );
    }

    let rawRows: unknown[];
    let fileLevelDate: string | undefined;

    if (Array.isArray(parsed)) {
      rawRows = parsed;
    } else if (parsed !== null && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>;
      const topDate = record.settlementDate ?? record.settlement_date;
      if (topDate !== undefined) {
        if (typeof topDate !== 'string') {
          throw new SettlementFileParseError(
            'Malformed JSON settlement file: settlementDate must be a YYYY-MM-DD string',
          );
        }
        const checkedTopDate = settlementDateParamSchema.safeParse(topDate);
        if (!checkedTopDate.success) {
          throw new SettlementFileParseError(
            `Malformed JSON settlement file: ${checkedTopDate.error.issues[0]?.message ?? 'invalid settlementDate'}`,
          );
        }
        if (checkedTopDate.data !== expectedDate) {
          throw new SettlementFileParseError(
            `Settlement date mismatch: file date "${checkedTopDate.data}" does not match expected "${expectedDate}"`,
          );
        }
        fileLevelDate = checkedTopDate.data;
      }

      const rowsCandidate = record.records ?? record.rows ?? record.lines;
      if (!Array.isArray(rowsCandidate)) {
        throw new SettlementFileParseError(
          'Malformed JSON settlement file: expected an array or an object with a records/rows/lines array',
        );
      }
      rawRows = rowsCandidate;
    } else {
      throw new SettlementFileParseError(
        'Malformed JSON settlement file: root value must be an array or object',
      );
    }

    return rawRows.map((entry, idx) => {
      const lineNumber = idx + 1;
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new SettlementFileParseError(
          `Malformed JSON row ${lineNumber}: expected an object`,
        );
      }
      const row = entry as Record<string, unknown>;
      const rawStatus = row.billerStatus ?? row.biller_status ?? 'SETTLED';
      return this.validateRow(
        {
          lineNumber,
          paymentReference: row.paymentReference ?? row.payment_reference,
          billerReference: row.billerReference ?? row.biller_reference,
          billAmount: row.billAmount ?? row.bill_amount,
          settlementDate:
            row.settlementDate ?? row.settlement_date ?? fileLevelDate,
          billerStatus: rawStatus,
        },
        expectedDate,
      );
    });
  }

  private validateRow(
    raw: Record<string, unknown>,
    expectedDate: string,
  ): SettlementFileLine {
    const result = settlementFileRowSchema.safeParse(raw);
    if (!result.success) {
      const issue = result.error.issues[0];
      const fieldPath = issue?.path?.join('.') || 'row';
      throw new SettlementFileParseError(
        `Invalid settlement row at line ${String(raw.lineNumber)} (${fieldPath}): ${issue?.message ?? 'schema validation failed'}`,
      );
    }

    if (result.data.settlementDate !== expectedDate) {
      throw new SettlementFileParseError(
        `Settlement date mismatch at line ${result.data.lineNumber}: row date "${result.data.settlementDate}" does not match expected "${expectedDate}"`,
      );
    }

    return result.data;
  }
}
