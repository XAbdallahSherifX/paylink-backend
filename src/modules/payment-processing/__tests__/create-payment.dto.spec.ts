import {
  BadRequestException,
  StandardSchemaValidationPipe,
} from '@nestjs/common';
import { MAX_CUSTOMER_IDENTIFIER_LENGTH } from '../dto/bill-inquiry.dto.js';
import {
  MAX_IDEMPOTENCY_KEY_LENGTH,
  createPaymentDtoSchema,
  type CreatePaymentDto,
  type CreatePaymentDtoInput,
} from '../dto/create-payment.dto.js';

describe('CreatePaymentDto Zod Schema', () => {
  const validBillerId = '00000000-0000-4000-8000-000000000001';
  const validServiceId = '00000000-0000-4000-8000-000000000002';

  function makeValidInput(
    overrides: Partial<CreatePaymentDtoInput> = {},
  ): CreatePaymentDtoInput {
    return {
      idempotencyKey: 'idem-20261217-0001',
      billerId: validBillerId,
      serviceId: validServiceId,
      customerIdentifier: 'MTR-1001',
      billAmount: '350.00',
      ...overrides,
    };
  }

  describe('valid payloads', () => {
    it('accepts valid Customer payload without customerMobileNumber and trims string fields', () => {
      const parsed = createPaymentDtoSchema.safeParse({
        idempotencyKey: '  IDK-0001  ',
        billerId: `  ${validBillerId}  `,
        serviceId: `  ${validServiceId}  `,
        customerIdentifier: '  MTR-1001 \t ',
        billAmount: '350.5',
      });

      expect(parsed.success).toBe(true);
      if (parsed.success) {
        const dto: CreatePaymentDto = parsed.data;
        expect(dto).toEqual({
          idempotencyKey: 'IDK-0001',
          billerId: validBillerId,
          serviceId: validServiceId,
          customerIdentifier: 'MTR-1001',
          billAmount: '350.50',
        });
      }
    });

    it('accepts valid Agent payload with optional E.164 Egyptian customerMobileNumber', () => {
      const parsed = createPaymentDtoSchema.safeParse(
        makeValidInput({
          billAmount: '350',
          customerMobileNumber: '  +201001234567  ',
        }),
      );

      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data).toEqual({
          idempotencyKey: 'idem-20261217-0001',
          billerId: validBillerId,
          serviceId: validServiceId,
          customerIdentifier: 'MTR-1001',
          billAmount: '350.00',
          customerMobileNumber: '+201001234567',
        });
      }
    });

    it.each([
      '+201001234567',
      '+201112345678',
      '+201223456789',
      '+201554321098',
    ])(
      'accepts valid Egyptian operator prefix %s for customerMobileNumber',
      (mobile) => {
        const parsed = createPaymentDtoSchema.safeParse(
          makeValidInput({ customerMobileNumber: mobile }),
        );
        expect(parsed.success).toBe(true);
      },
    );

    it.each([
      ['0.01', '0.01'],
      ['4.99', '4.99'],
      ['5', '5.00'],
      ['350.2', '350.20'],
      ['10000.01', '10000.01'],
      ['99999999999999999.99', '99999999999999999.99'],
    ])(
      'canonicalizes positive DECIMAL(19, 2) billAmount %s to %s',
      (rawAmount, canonical) => {
        const parsed = createPaymentDtoSchema.safeParse(
          makeValidInput({ billAmount: rawAmount }),
        );
        expect(parsed.success).toBe(true);
        if (parsed.success) {
          expect(parsed.data.billAmount).toBe(canonical);
        }
      },
    );

    it('accepts boundary-length idempotencyKey and customerIdentifier after trimming', () => {
      const maxIdem = 'K'.repeat(MAX_IDEMPOTENCY_KEY_LENGTH);
      const maxCustomer = 'C'.repeat(MAX_CUSTOMER_IDENTIFIER_LENGTH);

      const parsed = createPaymentDtoSchema.safeParse(
        makeValidInput({
          idempotencyKey: ` ${maxIdem} `,
          customerIdentifier: ` ${maxCustomer} `,
        }),
      );

      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.idempotencyKey).toBe(maxIdem);
        expect(parsed.data.customerIdentifier).toBe(maxCustomer);
      }
    });
  });

  describe('field-level validation errors', () => {
    it.each([
      {
        label: 'missing idempotencyKey',
        value: undefined,
        expectedMessage: 'Idempotency key must be a string',
      },
      {
        label: 'non-string idempotencyKey',
        value: 12345,
        expectedMessage: 'Idempotency key must be a string',
      },
      {
        label: 'empty string idempotencyKey',
        value: '',
        expectedMessage: 'Idempotency key must not be empty',
      },
      {
        label: 'whitespace-only idempotencyKey',
        value: '   \t\n ',
        expectedMessage: 'Idempotency key must not be empty',
      },
      {
        label: 'oversized idempotencyKey (>255)',
        value: 'K'.repeat(MAX_IDEMPOTENCY_KEY_LENGTH + 1),
        expectedMessage: `Idempotency key must not exceed ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
      },
      {
        label: 'idempotencyKey with control char',
        value: 'IDK-1\nINJECT',
        expectedMessage: 'Idempotency key must not contain control characters',
      },
    ])(
      'rejects invalid idempotencyKey ($label)',
      ({ value, expectedMessage }) => {
        const parsed = createPaymentDtoSchema.safeParse({
          ...makeValidInput(),
          idempotencyKey: value,
        });

        expect(parsed.success).toBe(false);
        if (!parsed.success) {
          expect(parsed.error.issues[0]?.path).toEqual(['idempotencyKey']);
          expect(parsed.error.issues[0]?.message).toBe(expectedMessage);
        }
      },
    );

    it.each([undefined, null, 123, '', '   ', 'ELECTROCO', 'not-a-uuid'])(
      'rejects invalid billerId %j',
      (badBillerId) => {
        const parsed = createPaymentDtoSchema.safeParse({
          ...makeValidInput(),
          billerId: badBillerId,
        });

        expect(parsed.success).toBe(false);
        if (!parsed.success) {
          expect(parsed.error.issues[0]?.path).toEqual(['billerId']);
          expect(parsed.error.issues[0]?.message).toBe(
            'Biller ID must be a valid UUID',
          );
        }
      },
    );

    it.each([undefined, null, 456, '', '   ', 'SVC-301', 'not-a-uuid'])(
      'rejects invalid serviceId %j',
      (badServiceId) => {
        const parsed = createPaymentDtoSchema.safeParse({
          ...makeValidInput(),
          serviceId: badServiceId,
        });

        expect(parsed.success).toBe(false);
        if (!parsed.success) {
          expect(parsed.error.issues[0]?.path).toEqual(['serviceId']);
          expect(parsed.error.issues[0]?.message).toBe(
            'Service ID must be a valid UUID',
          );
        }
      },
    );

    it.each([
      undefined,
      null,
      1001,
      '',
      '   ',
      'C'.repeat(MAX_CUSTOMER_IDENTIFIER_LENGTH + 1),
      'MTR-1001\x00',
    ])('rejects invalid customerIdentifier %j', (badIdentifier) => {
      const parsed = createPaymentDtoSchema.safeParse({
        ...makeValidInput(),
        customerIdentifier: badIdentifier,
      });

      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.path).toEqual(['customerIdentifier']);
      }
    });

    it.each([
      { label: 'JSON number (floating-point drift risk)', value: 350 },
      { label: 'JSON float', value: 350.25 },
      { label: 'zero integer string', value: '0' },
      { label: 'zero decimal string', value: '0.00' },
      { label: 'negative amount', value: '-10.00' },
      { label: 'more than 2 decimal places', value: '10.555' },
      { label: 'non-numeric string', value: 'abc' },
      { label: 'blank string', value: '   ' },
      { label: 'leading zeros', value: '005.00' },
      { label: 'scientific notation', value: '1e3' },
      { label: 'exceeds DECIMAL(19, 2)', value: '100000000000000000.00' },
      { label: 'null', value: null },
      { label: 'missing', value: undefined },
    ])('rejects invalid billAmount ($label)', ({ value }) => {
      const parsed = createPaymentDtoSchema.safeParse({
        ...makeValidInput(),
        billAmount: value,
      });

      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.path).toEqual(['billAmount']);
      }
    });

    it.each([
      { label: 'empty string', value: '' },
      { label: 'whitespace-only string', value: '   ' },
      { label: 'null', value: null },
      { label: 'numeric value', value: 201001234567 },
      { label: 'local Egyptian format without +20', value: '01001234567' },
      { label: 'invalid operator prefix (+2013...)', value: '+201301234567' },
      { label: 'non-Egyptian E.164', value: '+14155552671' },
      { label: 'too short', value: '+20100123456' },
      { label: 'too long', value: '+2010012345678' },
    ])('rejects invalid customerMobileNumber ($label)', ({ value }) => {
      const parsed = createPaymentDtoSchema.safeParse({
        ...makeValidInput(),
        customerMobileNumber: value,
      });

      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.path).toEqual(['customerMobileNumber']);
      }
    });

    it('rejects non-object payloads and unexpected extra fields', () => {
      for (const badPayload of [null, undefined, 'str', 42, []]) {
        expect(createPaymentDtoSchema.safeParse(badPayload).success).toBe(
          false,
        );
      }

      for (const extra of [
        { agentId: validBillerId },
        { serviceFee: '0.00' },
        { totalAmount: '350.00' },
        { status: 'Completed' },
      ]) {
        expect(
          createPaymentDtoSchema.safeParse({
            ...makeValidInput(),
            ...extra,
          }).success,
        ).toBe(false);
      }
    });
  });

  describe('NestJS StandardSchemaValidationPipe integration', () => {
    const pipe = new StandardSchemaValidationPipe();

    it('transforms valid payment payloads cleanly through StandardSchemaValidationPipe', async () => {
      const result = await pipe.transform(
        {
          idempotencyKey: '  IDK-PIPE-01  ',
          billerId: ` ${validBillerId} `,
          serviceId: ` ${validServiceId} `,
          customerIdentifier: '  MTR-1001  ',
          billAmount: '350.5',
          customerMobileNumber: '  +201001234567  ',
        },
        { type: 'body', schema: createPaymentDtoSchema },
      );

      expect(result).toEqual({
        idempotencyKey: 'IDK-PIPE-01',
        billerId: validBillerId,
        serviceId: validServiceId,
        customerIdentifier: 'MTR-1001',
        billAmount: '350.50',
        customerMobileNumber: '+201001234567',
      });
    });

    it('throws BadRequestException (HTTP 400) with field-level messages for invalid payloads', async () => {
      let caughtError: unknown;
      try {
        await pipe.transform(
          {
            idempotencyKey: '   ',
            billerId: 'bad-biller',
            serviceId: 'bad-service',
            customerIdentifier: '',
            billAmount: 350,
            customerMobileNumber: '',
          },
          { type: 'body', schema: createPaymentDtoSchema },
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
      expect(response.message).toHaveLength(6);
      expect(response.message[0]).toMatch(/^idempotencyKey: /);
      expect(response.message[1]).toMatch(/^billerId: /);
      expect(response.message[2]).toMatch(/^serviceId: /);
      expect(response.message[3]).toMatch(/^customerIdentifier: /);
      expect(response.message[4]).toMatch(/^billAmount: /);
      expect(response.message[5]).toMatch(/^customerMobileNumber: /);
    });
  });
});
