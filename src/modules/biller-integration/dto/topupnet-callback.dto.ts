import { z } from 'zod';
import { MAX_RAW_ERROR_CODE_LENGTH } from '../constants/biller-integration.constants.js';

export const TOPUPNET_CALLBACK_RESULTS = ['success', 'failed'] as const;
export type TopUpNetCallbackResult = (typeof TOPUPNET_CALLBACK_RESULTS)[number];

/** Matches `payments.payment_reference` (`varchar(64)`). */
export const MAX_CALLBACK_PAYMENT_REFERENCE_LENGTH = 64;

/** Matches `payment_attempts.biller_transaction_id` (`varchar(255)`). */
export const MAX_CALLBACK_BILLER_TRANSACTION_ID_LENGTH = 255;

/** Matches `payment_attempts.error_code` (`varchar(128)`). */
export const MAX_CALLBACK_ERROR_CODE_LENGTH = MAX_RAW_ERROR_CODE_LENGTH;

function hasNoControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return false;
    }
  }
  return true;
}

/**
 * Validates incoming asynchronous TopUpNet webhook callback payloads.
 * Designed for direct use with NestJS `StandardSchemaValidationPipe`
 * (`@Body({ schema: topUpNetCallbackDtoSchema })`).
 */
export const topUpNetCallbackDtoSchema = z.strictObject({
  paymentReference: z
    .string({ error: 'paymentReference must be a string' })
    .trim()
    .min(1, 'paymentReference must not be empty')
    .max(
      MAX_CALLBACK_PAYMENT_REFERENCE_LENGTH,
      `paymentReference must not exceed ${MAX_CALLBACK_PAYMENT_REFERENCE_LENGTH} characters`,
    )
    .refine(
      hasNoControlCharacters,
      'paymentReference must not contain control characters',
    ),
  result: z.enum(TOPUPNET_CALLBACK_RESULTS, {
    error: 'result must be either "success" or "failed"',
  }),
  billerTransactionId: z
    .string({ error: 'billerTransactionId must be a string' })
    .trim()
    .min(1, 'billerTransactionId must not be empty when provided')
    .max(
      MAX_CALLBACK_BILLER_TRANSACTION_ID_LENGTH,
      `billerTransactionId must not exceed ${MAX_CALLBACK_BILLER_TRANSACTION_ID_LENGTH} characters`,
    )
    .refine(
      hasNoControlCharacters,
      'billerTransactionId must not contain control characters',
    )
    .optional(),
  errorCode: z
    .string({ error: 'errorCode must be a string' })
    .trim()
    .min(1, 'errorCode must not be empty when provided')
    .max(
      MAX_CALLBACK_ERROR_CODE_LENGTH,
      `errorCode must not exceed ${MAX_CALLBACK_ERROR_CODE_LENGTH} characters`,
    )
    .refine(
      hasNoControlCharacters,
      'errorCode must not contain control characters',
    )
    .optional(),
});

export type TopUpNetCallbackDtoInput = z.input<
  typeof topUpNetCallbackDtoSchema
>;
export type TopUpNetCallbackDto = z.output<typeof topUpNetCallbackDtoSchema>;
