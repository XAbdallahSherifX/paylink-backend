import { z } from 'zod';

export const CANONICAL_BILLER_ERROR_CODES = {
  INVALID_CUSTOMER_IDENTIFIER: 'INVALID_CUSTOMER_IDENTIFIER',
  ACCOUNT_INACTIVE_OR_SUSPENDED: 'ACCOUNT_INACTIVE_OR_SUSPENDED',
  NO_DUE_BALANCE: 'NO_DUE_BALANCE',
  OVERPAYMENT_NOT_ALLOWED: 'OVERPAYMENT_NOT_ALLOWED',
  UNDERPAYMENT_NOT_ALLOWED: 'UNDERPAYMENT_NOT_ALLOWED',
  INVALID_AMOUNT: 'INVALID_AMOUNT',
  DUPLICATE_PAYMENT: 'DUPLICATE_PAYMENT',
  PAYMENT_NOT_FOUND: 'PAYMENT_NOT_FOUND',
  INQUIRY_NOT_SUPPORTED: 'INQUIRY_NOT_SUPPORTED',
  BILLER_REFUSED: 'BILLER_REFUSED',
  BILLER_TIMEOUT: 'BILLER_TIMEOUT',
  BILLER_UNAVAILABLE: 'BILLER_UNAVAILABLE',
  INVALID_BILLER_RESPONSE: 'INVALID_BILLER_RESPONSE',
  TECHNICAL_ERROR: 'TECHNICAL_ERROR',
} as const;

export type CanonicalBillerErrorCode =
  (typeof CANONICAL_BILLER_ERROR_CODES)[keyof typeof CANONICAL_BILLER_ERROR_CODES];

export const canonicalBillerErrorCodeSchema = z.enum([
  CANONICAL_BILLER_ERROR_CODES.INVALID_CUSTOMER_IDENTIFIER,
  CANONICAL_BILLER_ERROR_CODES.ACCOUNT_INACTIVE_OR_SUSPENDED,
  CANONICAL_BILLER_ERROR_CODES.NO_DUE_BALANCE,
  CANONICAL_BILLER_ERROR_CODES.OVERPAYMENT_NOT_ALLOWED,
  CANONICAL_BILLER_ERROR_CODES.UNDERPAYMENT_NOT_ALLOWED,
  CANONICAL_BILLER_ERROR_CODES.INVALID_AMOUNT,
  CANONICAL_BILLER_ERROR_CODES.DUPLICATE_PAYMENT,
  CANONICAL_BILLER_ERROR_CODES.PAYMENT_NOT_FOUND,
  CANONICAL_BILLER_ERROR_CODES.INQUIRY_NOT_SUPPORTED,
  CANONICAL_BILLER_ERROR_CODES.BILLER_REFUSED,
  CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT,
  CANONICAL_BILLER_ERROR_CODES.BILLER_UNAVAILABLE,
  CANONICAL_BILLER_ERROR_CODES.INVALID_BILLER_RESPONSE,
  CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR,
]);

/**
 * Customer-safe messages shown to PayLink users.
 * Guaranteed free of proprietary biller error codes, raw protocol payloads,
 * HTTP status codes, or internal infrastructure details.
 */
export const CANONICAL_ERROR_MESSAGES: Readonly<
  Record<CanonicalBillerErrorCode, string>
> = {
  [CANONICAL_BILLER_ERROR_CODES.INVALID_CUSTOMER_IDENTIFIER]:
    'The provided account or meter number could not be found.',
  [CANONICAL_BILLER_ERROR_CODES.ACCOUNT_INACTIVE_OR_SUSPENDED]:
    'This biller account is currently inactive or suspended.',
  [CANONICAL_BILLER_ERROR_CODES.NO_DUE_BALANCE]:
    'There is no outstanding balance due for this account.',
  [CANONICAL_BILLER_ERROR_CODES.OVERPAYMENT_NOT_ALLOWED]:
    'Payment amount exceeds the outstanding bill balance.',
  [CANONICAL_BILLER_ERROR_CODES.UNDERPAYMENT_NOT_ALLOWED]:
    'Payment amount is below the minimum required bill amount.',
  [CANONICAL_BILLER_ERROR_CODES.INVALID_AMOUNT]:
    'The payment amount is not valid for this service.',
  [CANONICAL_BILLER_ERROR_CODES.DUPLICATE_PAYMENT]:
    'This payment reference has already been processed by the biller.',
  [CANONICAL_BILLER_ERROR_CODES.PAYMENT_NOT_FOUND]:
    'No matching payment record was found with the biller.',
  [CANONICAL_BILLER_ERROR_CODES.INQUIRY_NOT_SUPPORTED]:
    'Live bill inquiry is not supported for this biller.',
  [CANONICAL_BILLER_ERROR_CODES.BILLER_REFUSED]:
    'The biller declined this transaction. Please verify your details and try again.',
  [CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT]:
    'The biller did not respond in time. Your payment status is being verified.',
  [CANONICAL_BILLER_ERROR_CODES.BILLER_UNAVAILABLE]:
    'The biller service is temporarily unavailable. Please try again later.',
  [CANONICAL_BILLER_ERROR_CODES.INVALID_BILLER_RESPONSE]:
    'We received an unexpected response from the biller. Please try again later.',
  [CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR]:
    'A technical issue occurred while communicating with the biller. Please try again later.',
};

export interface MappedBillerError {
  readonly canonicalCode: CanonicalBillerErrorCode;
  readonly customerSafeReason: string;
  readonly rawBillerErrorCode: string | null;
}
