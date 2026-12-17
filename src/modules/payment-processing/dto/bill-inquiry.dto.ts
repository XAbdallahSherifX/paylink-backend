import { z } from 'zod';

/** Matches `payments.customer_identifier` (`varchar(255)`). */
export const MAX_CUSTOMER_IDENTIFIER_LENGTH = 255;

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
 * Validates incoming bill-inquiry request payloads against the Biller Catalog
 * UUID identifiers and the database customer-identifier constraints without
 * imposing utility-specific reference formats.
 *
 * Designed for direct use with NestJS `StandardSchemaValidationPipe`
 * (`@Body({ schema: billInquiryDtoSchema })`).
 */
export const billInquiryDtoSchema = z.strictObject({
  billerId: z.uuid({ error: 'Biller ID must be a valid UUID' }),
  serviceId: z.uuid({ error: 'Service ID must be a valid UUID' }),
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
});

export type BillInquiryDtoInput = z.input<typeof billInquiryDtoSchema>;
export type BillInquiryDto = z.output<typeof billInquiryDtoSchema>;
