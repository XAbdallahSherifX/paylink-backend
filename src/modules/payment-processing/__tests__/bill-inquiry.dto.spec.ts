import {
  BadRequestException,
  StandardSchemaValidationPipe,
} from '@nestjs/common';
import {
  MAX_CUSTOMER_IDENTIFIER_LENGTH,
  billInquiryDtoSchema,
  type BillInquiryDto,
  type BillInquiryDtoInput,
} from '../dto/bill-inquiry.dto.js';

describe('BillInquiryDto Zod Schema', () => {
  const validBillerId = '00000000-0000-4000-8000-000000000001';
  const validServiceId = '00000000-0000-4000-8000-000000000002';

  describe('valid payloads', () => {
    it.each([
      {
        label: 'ElectroCo meter number',
        customerIdentifier: 'MTR-1001',
        expected: 'MTR-1001',
      },
      {
        label: 'AquaCo account number',
        customerIdentifier: 'WTR-2001',
        expected: 'WTR-2001',
      },
      {
        label: 'TopUpNet E.164 phone number',
        customerIdentifier: '+201001234567',
        expected: '+201001234567',
      },
      {
        label: 'local phone number or subscriber code',
        customerIdentifier: '02-23456789',
        expected: '02-23456789',
      },
      {
        label: 'trimmed surrounding whitespace',
        customerIdentifier: '  MTR-1002 \n\t ',
        expected: 'MTR-1002',
      },
      {
        label: 'internal spaces in reference identifier',
        customerIdentifier: 'ACC 2026 001',
        expected: 'ACC 2026 001',
      },
    ])(
      'accepts valid bill inquiry with $label',
      ({ customerIdentifier, expected }) => {
        const rawInput: BillInquiryDtoInput = {
          billerId: validBillerId,
          serviceId: validServiceId,
          customerIdentifier,
        };

        const parsed = billInquiryDtoSchema.safeParse(rawInput);

        expect(parsed.success).toBe(true);
        if (parsed.success) {
          const dto: BillInquiryDto = parsed.data;
          expect(dto).toEqual({
            billerId: validBillerId,
            serviceId: validServiceId,
            customerIdentifier: expected,
          });
        }
      },
    );

    it('accepts customerIdentifier at exact MAX_CUSTOMER_IDENTIFIER_LENGTH boundary after trimming', () => {
      const boundaryIdentifier = 'C'.repeat(MAX_CUSTOMER_IDENTIFIER_LENGTH);
      const parsed = billInquiryDtoSchema.safeParse({
        billerId: validBillerId,
        serviceId: validServiceId,
        customerIdentifier: `  ${boundaryIdentifier}  `,
      });

      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.customerIdentifier).toBe(boundaryIdentifier);
      }
    });
  });

  describe('field-level validation errors', () => {
    it.each([
      { label: 'missing billerId', value: undefined },
      { label: 'empty string', value: '' },
      { label: 'biller code instead of UUID', value: 'ELECTROCO' },
      { label: 'malformed UUID', value: 'not-a-uuid' },
      { label: 'UUID with whitespace', value: ` ${validBillerId} ` },
      { label: 'non-string billerId', value: 123 },
      { label: 'null billerId', value: null },
    ])('rejects invalid billerId ($label)', ({ value }) => {
      const parsed = billInquiryDtoSchema.safeParse({
        billerId: value,
        serviceId: validServiceId,
        customerIdentifier: 'MTR-1001',
      });

      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toHaveLength(1);
        expect(parsed.error.issues[0]?.path).toEqual(['billerId']);
        expect(parsed.error.issues[0]?.message).toBe(
          'Biller ID must be a valid UUID',
        );
      }
    });

    it.each([
      { label: 'missing serviceId', value: undefined },
      { label: 'empty string', value: '' },
      { label: 'service name instead of UUID', value: 'SVC-301' },
      { label: 'malformed UUID', value: 'not-a-uuid' },
      { label: 'UUID with whitespace', value: ` ${validServiceId} ` },
      { label: 'non-string serviceId', value: 456 },
      { label: 'null serviceId', value: null },
    ])('rejects invalid serviceId ($label)', ({ value }) => {
      const parsed = billInquiryDtoSchema.safeParse({
        billerId: validBillerId,
        serviceId: value,
        customerIdentifier: 'MTR-1001',
      });

      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toHaveLength(1);
        expect(parsed.error.issues[0]?.path).toEqual(['serviceId']);
        expect(parsed.error.issues[0]?.message).toBe(
          'Service ID must be a valid UUID',
        );
      }
    });

    it.each([
      {
        label: 'missing customerIdentifier',
        value: undefined,
        expectedMessage: 'Customer identifier must be a string',
      },
      {
        label: 'non-string customerIdentifier (number)',
        value: 1001,
        expectedMessage: 'Customer identifier must be a string',
      },
      {
        label: 'null customerIdentifier',
        value: null,
        expectedMessage: 'Customer identifier must be a string',
      },
      {
        label: 'empty string',
        value: '',
        expectedMessage: 'Customer identifier must not be empty',
      },
      {
        label: 'whitespace-only string',
        value: '   \t\n  ',
        expectedMessage: 'Customer identifier must not be empty',
      },
      {
        label: 'exceeds MAX_CUSTOMER_IDENTIFIER_LENGTH',
        value: 'C'.repeat(MAX_CUSTOMER_IDENTIFIER_LENGTH + 1),
        expectedMessage: `Customer identifier must not exceed ${MAX_CUSTOMER_IDENTIFIER_LENGTH} characters`,
      },
      {
        label: 'contains null byte control character',
        value: 'MTR-1001\x00',
        expectedMessage:
          'Customer identifier must not contain control characters',
      },
      {
        label: 'contains embedded newline control character',
        value: 'MTR-1001\nINJECTED',
        expectedMessage:
          'Customer identifier must not contain control characters',
      },
      {
        label: 'contains DEL control character',
        value: 'MTR-1001\x7f',
        expectedMessage:
          'Customer identifier must not contain control characters',
      },
    ])(
      'rejects invalid customerIdentifier ($label)',
      ({ value, expectedMessage }) => {
        const parsed = billInquiryDtoSchema.safeParse({
          billerId: validBillerId,
          serviceId: validServiceId,
          customerIdentifier: value,
        });

        expect(parsed.success).toBe(false);
        if (!parsed.success) {
          expect(parsed.error.issues).toHaveLength(1);
          expect(parsed.error.issues[0]?.path).toEqual(['customerIdentifier']);
          expect(parsed.error.issues[0]?.message).toBe(expectedMessage);
        }
      },
    );

    it('rejects non-object payloads and unknown properties', () => {
      for (const badPayload of [null, undefined, 'MTR-1001', 42, []]) {
        expect(billInquiryDtoSchema.safeParse(badPayload).success).toBe(false);
      }

      const withExtraField = billInquiryDtoSchema.safeParse({
        billerId: validBillerId,
        serviceId: validServiceId,
        customerIdentifier: 'MTR-1001',
        amount: '350.00',
      });
      expect(withExtraField.success).toBe(false);
    });
  });

  describe('NestJS StandardSchemaValidationPipe integration', () => {
    const pipe = new StandardSchemaValidationPipe();

    it('transforms valid inquiry bodies cleanly through StandardSchemaValidationPipe', async () => {
      const result = await pipe.transform(
        {
          billerId: validBillerId,
          serviceId: validServiceId,
          customerIdentifier: '  MTR-1001  ',
        },
        { type: 'body', schema: billInquiryDtoSchema },
      );

      expect(result).toEqual({
        billerId: validBillerId,
        serviceId: validServiceId,
        customerIdentifier: 'MTR-1001',
      });
    });

    it('throws BadRequestException (HTTP 400) with field-level messages for invalid payloads', async () => {
      let caughtError: unknown;
      try {
        await pipe.transform(
          {
            billerId: 'bad-biller',
            serviceId: 'bad-service',
            customerIdentifier: '   ',
          },
          { type: 'body', schema: billInquiryDtoSchema },
        );
      } catch (error) {
        caughtError = error;
      }

      expect(caughtError).toBeInstanceOf(BadRequestException);
      const badReq = caughtError as BadRequestException;
      expect(badReq.getStatus()).toBe(400);

      const response = badReq.getResponse() as {
        statusCode: number;
        message: string[];
      };
      expect(response.statusCode).toBe(400);
      expect(response.message).toEqual([
        'billerId: Biller ID must be a valid UUID',
        'serviceId: Service ID must be a valid UUID',
        'customerIdentifier: Customer identifier must not be empty',
      ]);
    });
  });
});
