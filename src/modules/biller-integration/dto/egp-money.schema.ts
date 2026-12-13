import type { Decimal } from 'decimal.js';
import { z } from 'zod';
import {
  isNegativeMoney,
  isPositiveMoney,
  toMoney,
} from '../../../common/utils/money.util.js';

/**
 * Matches an exact non-negative DECIMAL(19, 2) monetary string:
 * up to 17 integer digits and exactly 2 fractional digits.
 */
const EGP_DECIMAL_19_2_REGEX = /^\d{1,17}\.\d{2}$/;

/**
 * Validates an exact non-negative EGP DECIMAL(19, 2) string.
 * Rejects JavaScript numbers to prevent IEEE-754 floating-point drift.
 */
export const egpAmountSchema = z
  .string()
  .regex(
    EGP_DECIMAL_19_2_REGEX,
    'EGP amount must be an exact non-negative DECIMAL(19, 2) string (e.g. "125.50")',
  );

/**
 * Validates an exact strictly positive (> 0.00) EGP DECIMAL(19, 2) string.
 */
export const positiveEgpAmountSchema = egpAmountSchema.refine(
  (value) => isPositiveMoney(value),
  'EGP amount must be strictly greater than 0.00',
);

/**
 * Converts a wire-level decimal value to a canonical non-negative DECIMAL(19, 2)
 * EGP string via `money.util.ts` (ROUND_HALF_UP), validating bounds without
 * IEEE-754 floating-point arithmetic.
 */
export function toCanonicalEgpAmount(value: Decimal.Value): string {
  const normalized = toMoney(value);
  if (isNegativeMoney(normalized)) {
    throw new RangeError(
      `Canonical EGP amount cannot be negative: ${normalized}`,
    );
  }
  if (!EGP_DECIMAL_19_2_REGEX.test(normalized)) {
    throw new RangeError(
      `Canonical EGP amount exceeds DECIMAL(19, 2) bounds: ${normalized}`,
    );
  }
  return normalized;
}
