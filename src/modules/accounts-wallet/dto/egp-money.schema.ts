import { z } from 'zod';
import {
  compareMoney,
  isPositiveMoney,
  toMoney,
} from '../../../common/utils/money.util.js';

/**
 * Maximum value representable in PostgreSQL `DECIMAL(19, 2)` (`NUMERIC(19, 2)`).
 */
export const MAX_EGP_DECIMAL_19_2 = '99999999999999999.99';

/**
 * Matches a strict non-negative EGP decimal string with up to 2 fractional digits
 * (e.g. "0", "0.00", "500", "500.5", "500.50"). Rejects numbers, leading zeros
 * like "005", negative signs, >2 decimal places, scientific notation, and non-finite strings.
 */
export const STRICT_NON_NEGATIVE_EGP_REGEX = /^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/;

const NON_NEGATIVE_EGP_ERROR =
  'Amount must be a non-negative EGP decimal string with at most two decimal places (e.g. "500.00")';

function buildEgpAmountSchema(requirePositive: boolean) {
  return z
    .string({ error: NON_NEGATIVE_EGP_ERROR })
    .superRefine((value, ctx) => {
      if (!STRICT_NON_NEGATIVE_EGP_REGEX.test(value)) {
        ctx.addIssue({
          code: 'custom',
          message: NON_NEGATIVE_EGP_ERROR,
        });
        return;
      }

      if (compareMoney(value, MAX_EGP_DECIMAL_19_2) > 0) {
        ctx.addIssue({
          code: 'custom',
          message: `Amount must not exceed ${MAX_EGP_DECIMAL_19_2} EGP`,
        });
        return;
      }

      if (requirePositive && !isPositiveMoney(value)) {
        ctx.addIssue({
          code: 'custom',
          message: 'Amount must be greater than 0.00 EGP',
        });
      }
    })
    .transform((value) => toMoney(value));
}

/**
 * Validates and canonicalizes a non-negative (`>= 0.00`) EGP decimal string
 * bounded by `DECIMAL(19, 2)` without ever silently truncating or rounding invalid input.
 */
export const nonNegativeEgpAmountSchema = buildEgpAmountSchema(false);

/**
 * Validates and canonicalizes a strictly positive (`> 0.00`) EGP decimal string
 * bounded by `DECIMAL(19, 2)`.
 */
export const positiveEgpAmountSchema = buildEgpAmountSchema(true);

export function parseStrictPositiveEgpString(
  value: unknown,
  fieldName = 'amount',
): string {
  const parsed = positiveEgpAmountSchema.safeParse(value);
  if (!parsed.success) {
    const reason = parsed.error.issues[0]?.message ?? 'Invalid EGP amount';
    throw new RangeError(`Invalid ${fieldName}: ${reason}`);
  }
  return parsed.data;
}
