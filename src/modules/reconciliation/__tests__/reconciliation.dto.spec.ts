import { describe, expect, it } from 'vitest';
import {
  fileIdParamSchema,
  runReconciliationDtoSchema,
  settlementBillAmountSchema,
  settlementDateParamSchema,
  settlementFileMetadataSchema,
  settlementFileRowSchema,
} from '../dto/reconciliation.dto.js';

const VALID_UUID = '00000000-0000-4000-8000-000000001101';

describe('Reconciliation Zod DTO Schemas', () => {
  describe('settlementDateParamSchema', () => {
    it('accepts valid YYYY-MM-DD calendar dates and trims whitespace', () => {
      expect(settlementDateParamSchema.parse('2026-11-23')).toBe('2026-11-23');
      expect(settlementDateParamSchema.parse('  2024-02-29  ')).toBe(
        '2024-02-29',
      );
    });

    it.each([
      '2026-13-01',
      '2026-02-29', // non-leap year
      '2026-04-31',
      '23-11-2026',
      '2026/11/23',
      '2026-11-23T00:00:00Z',
      '',
      'not-a-date',
    ])('rejects invalid date %s', (badDate) => {
      const result = settlementDateParamSchema.safeParse(badDate);
      expect(result.success).toBe(false);
    });
  });

  describe('fileIdParamSchema', () => {
    it('accepts a valid UUID and rejects non-UUID strings', () => {
      expect(fileIdParamSchema.parse(VALID_UUID)).toBe(VALID_UUID);
      expect(fileIdParamSchema.safeParse('not-a-uuid').success).toBe(false);
    });
  });

  describe('settlementFileMetadataSchema & runReconciliationDtoSchema', () => {
    it('accepts valid ingestion metadata and trims fileName', () => {
      const parsed = settlementFileMetadataSchema.parse({
        billerId: VALID_UUID,
        settlementDate: '2026-11-23',
        fileName: '  electroco-2026-11-23.csv  ',
      });

      expect(parsed).toEqual({
        billerId: VALID_UUID,
        settlementDate: '2026-11-23',
        fileName: 'electroco-2026-11-23.csv',
      });
    });

    it('accepts valid runReconciliationDtoSchema payload with optional format', () => {
      const parsed = runReconciliationDtoSchema.parse({
        billerId: VALID_UUID,
        settlementDate: '2026-11-23',
        fileName: 'electroco-2026-11-23.csv',
        content: 'payment_reference,biller_reference,bill_amount,settlement_date,biller_status\nPAY-1,ELC-1,100.00,2026-11-23,SETTLED',
        format: 'csv',
      });

      expect(parsed.format).toBe('csv');
      expect(parsed.billerId).toBe(VALID_UUID);
    });

    it('rejects invalid billerId, blank fileName, overlong fileName, and empty content', () => {
      expect(
        settlementFileMetadataSchema.safeParse({
          billerId: 'bad-id',
          settlementDate: '2026-11-23',
          fileName: 'file.csv',
        }).success,
      ).toBe(false);

      expect(
        settlementFileMetadataSchema.safeParse({
          billerId: VALID_UUID,
          settlementDate: '2026-11-23',
          fileName: '   ',
        }).success,
      ).toBe(false);

      expect(
        settlementFileMetadataSchema.safeParse({
          billerId: VALID_UUID,
          settlementDate: '2026-11-23',
          fileName: `${'a'.repeat(256)}.csv`,
        }).success,
      ).toBe(false);

      expect(
        runReconciliationDtoSchema.safeParse({
          billerId: VALID_UUID,
          settlementDate: '2026-11-23',
          fileName: 'file.csv',
          content: '',
        }).success,
      ).toBe(false);
    });
  });

  describe('settlementBillAmountSchema (exact 2-decimal EGP)', () => {
    it.each(['0.01', '0.50', '5.00', '350.00', '123456.78'])(
      'accepts valid exact 2-decimal EGP string %s',
      (amount) => {
        expect(settlementBillAmountSchema.parse(amount)).toBe(amount);
      },
    );

    it.each([
      '0.00', // zero
      '-10.00', // negative
      '350', // missing decimals
      '350.5', // 1 decimal place
      '350.555', // 3 decimal places
      '005.00', // leading zero
      '1e2', // scientific notation
      'abc', // non-numeric
      '', // empty
      100, // number instead of exact string
    ])('rejects invalid billAmount %s', (badAmount) => {
      expect(settlementBillAmountSchema.safeParse(badAmount).success).toBe(
        false,
      );
    });
  });

  describe('settlementFileRowSchema', () => {
    it('accepts a valid parsed settlement row and trims string fields', () => {
      const row = settlementFileRowSchema.parse({
        lineNumber: 2,
        paymentReference: '  PAY-20261123-0001  ',
        billerReference: '  ELC-101  ',
        billAmount: ' 350.00 ',
        settlementDate: '2026-11-23',
        billerStatus: ' SETTLED ',
      });

      expect(row).toEqual({
        lineNumber: 2,
        paymentReference: 'PAY-20261123-0001',
        billerReference: 'ELC-101',
        billAmount: '350.00',
        settlementDate: '2026-11-23',
        billerStatus: 'SETTLED',
      });
    });

    it('rejects row with blank paymentReference, invalid billAmount, or non-positive lineNumber', () => {
      expect(
        settlementFileRowSchema.safeParse({
          lineNumber: 2,
          paymentReference: '   ',
          billerReference: 'ELC-101',
          billAmount: '350.00',
          settlementDate: '2026-11-23',
          billerStatus: 'SETTLED',
        }).success,
      ).toBe(false);

      expect(
        settlementFileRowSchema.safeParse({
          lineNumber: 2,
          paymentReference: 'PAY-20261123-0001',
          billerReference: 'ELC-101',
          billAmount: '350.5',
          settlementDate: '2026-11-23',
          billerStatus: 'SETTLED',
        }).success,
      ).toBe(false);

      expect(
        settlementFileRowSchema.safeParse({
          lineNumber: 0,
          paymentReference: 'PAY-20261123-0001',
          billerReference: 'ELC-101',
          billAmount: '350.00',
          settlementDate: '2026-11-23',
          billerStatus: 'SETTLED',
        }).success,
      ).toBe(false);
    });
  });
});
