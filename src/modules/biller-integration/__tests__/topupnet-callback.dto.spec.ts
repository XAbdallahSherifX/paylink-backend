import { BadRequestException, StandardSchemaValidationPipe } from '@nestjs/common';
import {
  MAX_CALLBACK_BILLER_TRANSACTION_ID_LENGTH,
  MAX_CALLBACK_ERROR_CODE_LENGTH,
  MAX_CALLBACK_PAYMENT_REFERENCE_LENGTH,
  TOPUPNET_CALLBACK_RESULTS,
  topUpNetCallbackDtoSchema,
  type TopUpNetCallbackDto,
} from '../dto/topupnet-callback.dto.js';

describe('TopUpNet Callback Zod DTO Schema', () => {
  describe('valid payloads', () => {
    it('accepts a valid success callback with billerTransactionId and trims whitespace', () => {
      const parsed = topUpNetCallbackDtoSchema.safeParse({
        paymentReference: '  PAY-20261217-0001  ',
        result: 'success',
        billerTransactionId: '  TUN-TXN-20261217-01  ',
      });

      expect(parsed.success).toBe(true);
      if (parsed.success) {
        const dto: TopUpNetCallbackDto = parsed.data;
        expect(dto).toEqual({
          paymentReference: 'PAY-20261217-0001',
          result: 'success',
          billerTransactionId: 'TUN-TXN-20261217-01',
        });
      }
    });

    it('accepts a valid success callback when optional billerTransactionId and errorCode are omitted', () => {
      const parsed = topUpNetCallbackDtoSchema.safeParse({
        paymentReference: 'PAY-20261217-0002',
        result: 'success',
      });

      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data).toEqual({
          paymentReference: 'PAY-20261217-0002',
          result: 'success',
        });
      }
    });

    it('accepts a valid failed callback with optional errorCode and billerTransactionId', () => {
      const parsed = topUpNetCallbackDtoSchema.safeParse({
        paymentReference: 'PAY-20261217-0003',
        result: 'failed',
        billerTransactionId: 'TUN-TXN-FAIL-01',
        errorCode: '  TUN_LINE_SUSPENDED  ',
      });

      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data).toEqual({
          paymentReference: 'PAY-20261217-0003',
          result: 'failed',
          billerTransactionId: 'TUN-TXN-FAIL-01',
          errorCode: 'TUN_LINE_SUSPENDED',
        });
      }
    });

    it('accepts a valid failed callback when optional errorCode and billerTransactionId are omitted', () => {
      const parsed = topUpNetCallbackDtoSchema.safeParse({
        paymentReference: 'PAY-20261217-0004',
        result: 'failed',
      });

      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data).toEqual({
          paymentReference: 'PAY-20261217-0004',
          result: 'failed',
        });
      }
    });

    it('accepts boundary-length strings matching database column limits', () => {
      const parsed = topUpNetCallbackDtoSchema.safeParse({
        paymentReference: 'P'.repeat(MAX_CALLBACK_PAYMENT_REFERENCE_LENGTH),
        result: 'failed',
        billerTransactionId: 'T'.repeat(
          MAX_CALLBACK_BILLER_TRANSACTION_ID_LENGTH,
        ),
        errorCode: 'E'.repeat(MAX_CALLBACK_ERROR_CODE_LENGTH),
      });

      expect(parsed.success).toBe(true);
      expect(TOPUPNET_CALLBACK_RESULTS).toEqual(['success', 'failed']);
    });
  });

  describe('invalid payloads (bad payload -> 400)', () => {
    it.each([
      {
        label: 'missing paymentReference',
        payload: { result: 'success' },
      },
      {
        label: 'blank paymentReference',
        payload: { paymentReference: '   ', result: 'success' },
      },
      {
        label: 'non-string paymentReference',
        payload: { paymentReference: 12345, result: 'success' },
      },
      {
        label: 'paymentReference exceeding 64 characters',
        payload: {
          paymentReference: 'P'.repeat(
            MAX_CALLBACK_PAYMENT_REFERENCE_LENGTH + 1,
          ),
          result: 'success',
        },
      },
      {
        label: 'paymentReference containing control characters',
        payload: {
          paymentReference: 'PAY-2026\r\nINJECTED',
          result: 'success',
        },
      },
      {
        label: 'missing result',
        payload: { paymentReference: 'PAY-1' },
      },
      {
        label: 'result outside "success" | "failed" (pending)',
        payload: { paymentReference: 'PAY-1', result: 'pending' },
      },
      {
        label: 'uppercase SUCCESS (must strictly match "success" | "failed")',
        payload: { paymentReference: 'PAY-1', result: 'SUCCESS' },
      },
      {
        label: 'uppercase FAILED (must strictly match "success" | "failed")',
        payload: { paymentReference: 'PAY-1', result: 'FAILED' },
      },
      {
        label: 'result with wrong type (boolean)',
        payload: { paymentReference: 'PAY-1', result: true },
      },
      {
        label: 'blank billerTransactionId when provided',
        payload: {
          paymentReference: 'PAY-1',
          result: 'success',
          billerTransactionId: '   ',
        },
      },
      {
        label: 'null billerTransactionId',
        payload: {
          paymentReference: 'PAY-1',
          result: 'success',
          billerTransactionId: null,
        },
      },
      {
        label: 'billerTransactionId exceeding 255 characters',
        payload: {
          paymentReference: 'PAY-1',
          result: 'success',
          billerTransactionId: 'T'.repeat(
            MAX_CALLBACK_BILLER_TRANSACTION_ID_LENGTH + 1,
          ),
        },
      },
      {
        label: 'billerTransactionId containing control characters',
        payload: {
          paymentReference: 'PAY-1',
          result: 'success',
          billerTransactionId: 'TUN-1\x00BAD',
        },
      },
      {
        label: 'blank errorCode when provided',
        payload: {
          paymentReference: 'PAY-1',
          result: 'failed',
          errorCode: '   ',
        },
      },
      {
        label: 'null errorCode',
        payload: {
          paymentReference: 'PAY-1',
          result: 'failed',
          errorCode: null,
        },
      },
      {
        label: 'errorCode exceeding 128 characters',
        payload: {
          paymentReference: 'PAY-1',
          result: 'failed',
          errorCode: 'E'.repeat(MAX_CALLBACK_ERROR_CODE_LENGTH + 1),
        },
      },
      {
        label: 'errorCode containing control characters',
        payload: {
          paymentReference: 'PAY-1',
          result: 'failed',
          errorCode: 'ERR\nLOG_FORGE',
        },
      },
      {
        label: 'unexpected extra properties (strict object enforcement)',
        payload: {
          paymentReference: 'PAY-1',
          result: 'success',
          amount: '999.00',
        },
      },
      {
        label: 'non-object payload (null)',
        payload: null,
      },
      {
        label: 'non-object payload (array)',
        payload: ['PAY-1', 'success'],
      },
    ])('rejects $label', ({ payload }) => {
      const parsed = topUpNetCallbackDtoSchema.safeParse(payload);
      expect(parsed.success).toBe(false);
    });
  });

  describe('NestJS StandardSchemaValidationPipe integration', () => {
    const pipe = new StandardSchemaValidationPipe();

    it('transforms valid payloads cleanly through StandardSchemaValidationPipe', async () => {
      const result = await pipe.transform(
        {
          paymentReference: '  PAY-PIPE-1  ',
          result: 'success',
          billerTransactionId: '  TUN-PIPE-1  ',
        },
        {
          type: 'body',
          schema: topUpNetCallbackDtoSchema,
        },
      );

      expect(result).toEqual({
        paymentReference: 'PAY-PIPE-1',
        result: 'success',
        billerTransactionId: 'TUN-PIPE-1',
      });
    });

    it('throws BadRequestException (HTTP 400) for invalid callback payloads', async () => {
      await expect(
        pipe.transform(
          {
            paymentReference: 'PAY-PIPE-2',
            result: 'confirmed',
          },
          {
            type: 'body',
            schema: topUpNetCallbackDtoSchema,
          },
        ),
      ).rejects.toThrow(BadRequestException);
    });
  });
});
