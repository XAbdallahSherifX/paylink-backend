import { z } from 'zod';
import { positiveEgpAmountSchema } from '../../accounts-wallet/dto/egp-money.schema.js';
import { egyptianMobileSchema } from '../../auth/dto/login.dto.js';
import { MAX_CUSTOMER_IDENTIFIER_LENGTH } from './bill-inquiry.dto.js';

/** Matches `payments.idempotency_key` (`varchar(255)`). */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

function hasNoControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return false;
    }
  }
  return true;
}

/**
 * Validates incoming bill-payment submission payloads (`POST /payments`) for
 * both Customer and Agent flows.
 *
 * Reuses PayLink's exact DECIMAL(19, 2) string validator (`positiveEgpAmountSchema`)
 * to prevent floating-point drift and `egyptianMobileSchema` for optional
 * walk-in Agent SMS receipt delivery. Single-payment business limits
 * (5.00–10,000.00 EGP) remain enforced by `FraudChecksService` so out-of-bounds
 * requests follow the `Initiated -> Rejected` lifecycle.
 *
 * Designed for direct use with NestJS `StandardSchemaValidationPipe`
 * (`@Body({ schema: createPaymentDtoSchema })`).
 */
export const createPaymentDtoSchema = z.strictObject({
  idempotencyKey: z
    .string({ error: 'Idempotency key must be a string' })
    .trim()
    .min(1, 'Idempotency key must not be empty')
    .max(
      MAX_IDEMPOTENCY_KEY_LENGTH,
      `Idempotency key must not exceed ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
    )
    .refine(
      hasNoControlCharacters,
      'Idempotency key must not contain control characters',
    ),
  billerId: z
    .string({ error: 'Biller ID must be a valid UUID' })
    .trim()
    .pipe(z.uuid('Biller ID must be a valid UUID')),
  serviceId: z
    .string({ error: 'Service ID must be a valid UUID' })
    .trim()
    .pipe(z.uuid('Service ID must be a valid UUID')),
  customerIdentifier: z
    .string({ error: 'Customer identifier must be a string' })
    .trim()
    .min(1, 'Customer identifier must not be empty')
    .max(
      MAX_CUSTOMER_IDENTIFIER_LENGTH,
      `Customer identifier must not exceed ${MAX_CUSTOMER_IDENTIFIER_LENGTH} characters`,
    )
    .refine(
      hasNoControlCharacters,
      'Customer identifier must not contain control characters',
    ),
  billAmount: positiveEgpAmountSchema,
  customerMobileNumber: egyptianMobileSchema.optional(),
});

export type CreatePaymentDtoInput = z.input<typeof createPaymentDtoSchema>;
export type CreatePaymentDto = z.output<typeof createPaymentDtoSchema>;
