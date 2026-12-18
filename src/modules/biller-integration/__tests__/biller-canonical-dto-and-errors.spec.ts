import {
  BILLER_RESULT_STATUS,
  billerInquiryInputSchema,
  billerInquiryResultSchema,
  billerPaymentInputSchema,
  billerPaymentResultSchema,
  billerRequeryResultSchema,
  type BillerPaymentResult,
} from '../dto/biller-result.dto.js';
import {
  egpAmountSchema,
  positiveEgpAmountSchema,
  toCanonicalEgpAmount,
} from '../dto/egp-money.schema.js';
import {
  createBillerErrorMapper,
  mapHttpStatusToCanonicalError,
} from '../errors/biller-error-mapper.js';
import {
  CANONICAL_BILLER_ERROR_CODES,
  CANONICAL_ERROR_MESSAGES,
} from '../errors/biller-error.types.js';

describe('Canonical Biller DTOs, DECIMAL(19, 2) Money & Proprietary Error Mapping', () => {
  describe('EGP DECIMAL(19, 2) money schemas & conversion', () => {
    it('accepts valid 2-decimal DECIMAL(19, 2) strings and rejects numbers or malformed amounts', () => {
      expect(egpAmountSchema.safeParse('0.00').success).toBe(true);
      expect(egpAmountSchema.safeParse('125.50').success).toBe(true);
      expect(egpAmountSchema.safeParse('99999999999999999.99').success).toBe(true);

      // Must reject raw IEEE-754 numbers and non-exact strings
      expect(egpAmountSchema.safeParse(125.5).success).toBe(false);
      expect(egpAmountSchema.safeParse('125.5').success).toBe(false);
      expect(egpAmountSchema.safeParse('125').success).toBe(false);
      expect(egpAmountSchema.safeParse('10.005').success).toBe(false);
      expect(egpAmountSchema.safeParse('-1.00').success).toBe(false);
      // 18 integer digits exceeds DECIMAL(19, 2)
      expect(egpAmountSchema.safeParse('100000000000000000.00').success).toBe(
        false,
      );
    });

    it('enforces strictly positive amounts on positiveEgpAmountSchema', () => {
      expect(positiveEgpAmountSchema.safeParse('0.01').success).toBe(true);
      expect(positiveEgpAmountSchema.safeParse('350.00').success).toBe(true);
      expect(positiveEgpAmountSchema.safeParse('0.00').success).toBe(false);
      expect(positiveEgpAmountSchema.safeParse('-5.00').success).toBe(false);
    });

    it('converts values via money.util.ts with ROUND_HALF_UP and validates DECIMAL(19, 2) bounds', () => {
      expect(toCanonicalEgpAmount('10.005')).toBe('10.01');
      expect(toCanonicalEgpAmount('10.004')).toBe('10.00');
      expect(toCanonicalEgpAmount('350')).toBe('350.00');
      expect(toCanonicalEgpAmount('0')).toBe('0.00');

      expect(() => toCanonicalEgpAmount('-0.01')).toThrow(RangeError);
      expect(() => toCanonicalEgpAmount('100000000000000000.00')).toThrow(
        RangeError,
      );
      expect(() => toCanonicalEgpAmount(Number.NaN)).toThrow(RangeError);
      expect(() => toCanonicalEgpAmount(Number.POSITIVE_INFINITY)).toThrow(
        RangeError,
      );
    });
  });

  describe('Canonical input & result DTO schemas', () => {
    it('validates inquiry and payment inputs and enforces exact positive EGP strings', () => {
      const validInquiry = billerInquiryInputSchema.safeParse({
        billerId: 'biller-1',
        serviceId: 'service-1',
        customerIdentifier: 'MTR-100200',
      });
      expect(validInquiry.success).toBe(true);

      const validPayment = billerPaymentInputSchema.safeParse({
        paymentReference: 'PAY-20261213-0001',
        idempotencyKey: 'idem-0001',
        billerId: 'biller-1',
        serviceId: 'service-1',
        customerIdentifier: 'MTR-100200',
        amount: '250.75',
      });
      expect(validPayment.success).toBe(true);
      if (validPayment.success) {
        expect(validPayment.data.currency).toBe('EGP');
      }

      const floatPayment = billerPaymentInputSchema.safeParse({
        paymentReference: 'PAY-20261213-0002',
        idempotencyKey: 'idem-0002',
        billerId: 'biller-1',
        serviceId: 'service-1',
        customerIdentifier: 'MTR-100200',
        amount: 250.75,
      });
      expect(floatPayment.success).toBe(false);

      const zeroPayment = billerPaymentInputSchema.safeParse({
        paymentReference: 'PAY-20261213-0003',
        idempotencyKey: 'idem-0003',
        billerId: 'biller-1',
        serviceId: 'service-1',
        customerIdentifier: 'MTR-100200',
        amount: '0.00',
      });
      expect(zeroPayment.success).toBe(false);
    });

    it('validates all five canonical payment result statuses (Confirmed, Accepted, Refused, Timeout, TechnicalError)', () => {
      const now = new Date('2026-12-13T18:00:00.000Z');
      const samples: BillerPaymentResult[] = [
        {
          status: BILLER_RESULT_STATUS.Confirmed,
          paymentReference: 'PAY-1',
          billerTransactionId: 'ELC-TXN-99',
          amount: '150.00',
          currency: 'EGP',
          confirmedAt: now,
          receiptNumber: 'RCP-99',
        },
        {
          status: BILLER_RESULT_STATUS.Accepted,
          paymentReference: 'PAY-2',
          billerTransactionId: 'TUN-ACC-42',
          amount: '75.50',
          currency: 'EGP',
          acceptedAt: now,
        },
        {
          status: BILLER_RESULT_STATUS.Refused,
          paymentReference: 'PAY-3',
          billerTransactionId: null,
          canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.OVERPAYMENT_NOT_ALLOWED,
          customerSafeReason:
            CANONICAL_ERROR_MESSAGES[
              CANONICAL_BILLER_ERROR_CODES.OVERPAYMENT_NOT_ALLOWED
            ],
          rawBillerErrorCode: 'AQ_ERR_OVERPAY',
        },
        {
          status: BILLER_RESULT_STATUS.Timeout,
          paymentReference: 'PAY-4',
          canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT,
          customerSafeReason:
            CANONICAL_ERROR_MESSAGES[
              CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT
            ],
          rawBillerErrorCode: 'ETIMEDOUT',
          elapsedMs: 10_000,
        },
        {
          status: BILLER_RESULT_STATUS.TechnicalError,
          paymentReference: 'PAY-5',
          canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_UNAVAILABLE,
          customerSafeReason:
            CANONICAL_ERROR_MESSAGES[
              CANONICAL_BILLER_ERROR_CODES.BILLER_UNAVAILABLE
            ],
          rawBillerErrorCode: 'HTTP_503',
          httpStatus: 503,
        },
      ];

      for (const sample of samples) {
        expect(billerPaymentResultSchema.safeParse(sample).success).toBe(true);
      }
    });

    it('validates canonical inquiry and requery result DTOs including nullable amount on requery', () => {
      const confirmedInquiry = billerInquiryResultSchema.safeParse({
        status: BILLER_RESULT_STATUS.Confirmed,
        customerIdentifier: 'MTR-555',
        customerName: 'Ahmed Hassan',
        dueAmount: '420.00',
        currency: 'EGP',
        allowsOverpayment: false,
      });
      expect(confirmedInquiry.success).toBe(true);

      const pendingRequeryWithoutAmount = billerRequeryResultSchema.safeParse({
        status: BILLER_RESULT_STATUS.Accepted,
        paymentReference: 'PAY-ASYNC-1',
        billerTransactionId: 'TUN-123',
        amount: null,
        currency: 'EGP',
        acceptedAt: new Date(),
      });
      expect(pendingRequeryWithoutAmount.success).toBe(true);

      const notFoundRequery = billerRequeryResultSchema.safeParse({
        status: BILLER_RESULT_STATUS.NotFound,
        paymentReference: 'PAY-ASYNC-404',
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.PAYMENT_NOT_FOUND,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[
            CANONICAL_BILLER_ERROR_CODES.PAYMENT_NOT_FOUND
          ],
        rawBillerErrorCode: 'TUN_TOPUP_NOT_FOUND',
      });
      expect(notFoundRequery.success).toBe(true);

      const confirmedRequeryWithInvalidAmount =
        billerRequeryResultSchema.safeParse({
          status: BILLER_RESULT_STATUS.Confirmed,
          paymentReference: 'PAY-ASYNC-2',
          billerTransactionId: 'TUN-124',
          amount: '42.5', // must be exact 2 decimals
          currency: 'EGP',
          confirmedAt: new Date(),
        });
      expect(confirmedRequeryWithInvalidAmount.success).toBe(false);
    });
  });

  describe('Proprietary biller error mapping', () => {
    const mapper = createBillerErrorMapper({
      codeMap: {
        ERR_OVERPAY_402: CANONICAL_BILLER_ERROR_CODES.OVERPAYMENT_NOT_ALLOWED,
        METER_NOT_FOUND:
          CANONICAL_BILLER_ERROR_CODES.INVALID_CUSTOMER_IDENTIFIER,
        DUP_REFERENCE: CANONICAL_BILLER_ERROR_CODES.DUPLICATE_PAYMENT,
      },
    });

    it('maps known proprietary codes to customer-safe reasons while preserving rawBillerErrorCode', () => {
      const mapped = mapper.map('  ERR_OVERPAY_402  ');

      expect(mapped.canonicalCode).toBe(
        CANONICAL_BILLER_ERROR_CODES.OVERPAYMENT_NOT_ALLOWED,
      );
      expect(mapped.rawBillerErrorCode).toBe('ERR_OVERPAY_402');
      expect(mapped.customerSafeReason).toBe(
        CANONICAL_ERROR_MESSAGES[
          CANONICAL_BILLER_ERROR_CODES.OVERPAYMENT_NOT_ALLOWED
        ],
      );
      expect(mapped.customerSafeReason).not.toContain('ERR_OVERPAY_402');
    });

    it('matches proprietary codes case-insensitively while preserving the exact raw code casing', () => {
      const mapped = mapper.map('meter_not_found');

      expect(mapped.canonicalCode).toBe(
        CANONICAL_BILLER_ERROR_CODES.INVALID_CUSTOMER_IDENTIFIER,
      );
      expect(mapped.rawBillerErrorCode).toBe('meter_not_found');
    });

    it('falls back to a safe generic reason for unknown proprietary codes without leaking them', () => {
      const mapped = mapper.map('INTERNAL_ORA_00942_TABLE_LOCK');

      expect(mapped.canonicalCode).toBe(
        CANONICAL_BILLER_ERROR_CODES.BILLER_REFUSED,
      );
      expect(mapped.rawBillerErrorCode).toBe('INTERNAL_ORA_00942_TABLE_LOCK');
      expect(mapped.customerSafeReason).toBe(
        CANONICAL_ERROR_MESSAGES[CANONICAL_BILLER_ERROR_CODES.BILLER_REFUSED],
      );
      expect(mapped.customerSafeReason).not.toContain('INTERNAL_ORA_00942');
    });

    it('handles null/blank raw codes and truncates overly long raw error codes to 128 chars', () => {
      expect(mapper.map(null)).toEqual({
        canonicalCode: CANONICAL_BILLER_ERROR_CODES.BILLER_REFUSED,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[CANONICAL_BILLER_ERROR_CODES.BILLER_REFUSED],
        rawBillerErrorCode: null,
      });

      expect(mapper.map('   ').rawBillerErrorCode).toBeNull();

      const oversized = `ERR_${'X'.repeat(200)}`;
      const truncated = mapper.map(oversized);
      expect(truncated.rawBillerErrorCode).toHaveLength(128);
      expect(truncated.rawBillerErrorCode).toBe(oversized.slice(0, 128));
    });

    it('maps HTTP transport status codes to canonical errors while preserving raw status codes', () => {
      const unavailable = mapHttpStatusToCanonicalError(503);
      expect(unavailable.canonicalCode).toBe(
        CANONICAL_BILLER_ERROR_CODES.BILLER_UNAVAILABLE,
      );
      expect(unavailable.rawBillerErrorCode).toBe('HTTP_503');
      expect(unavailable.customerSafeReason).not.toContain('503');

      const timeout = mapHttpStatusToCanonicalError(408);
      expect(timeout.canonicalCode).toBe(
        CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT,
      );
      expect(timeout.rawBillerErrorCode).toBe('HTTP_408');

      const customRaw = mapHttpStatusToCanonicalError(500, 'UPSTREAM_PANIC');
      expect(customRaw.canonicalCode).toBe(
        CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR,
      );
      expect(customRaw.rawBillerErrorCode).toBe('UPSTREAM_PANIC');
    });
  });
});
