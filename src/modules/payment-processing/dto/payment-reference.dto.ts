import { z } from 'zod';

const PAYLINK_REFERENCE_PATTERN = /^PAY-(\d{4})(\d{2})(\d{2})-(\d{4})$/i;

function isValidCalendarYyyyMmDd(
  yearStr: string,
  monthStr: string,
  dayStr: string,
): boolean {
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);

  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }

  const utcDate = new Date(Date.UTC(year, month - 1, day));
  return (
    utcDate.getUTCFullYear() === year &&
    utcDate.getUTCMonth() === month - 1 &&
    utcDate.getUTCDate() === day
  );
}

/**
 * Validates and normalizes an exact PayLink payment reference (`PAY-YYYYMMDD-NNNN`),
 * trimmed and case-insensitive (FR-20). Rejects blank strings, wildcards, partial
 * references, invalid calendar dates, top-up references, and external biller IDs.
 */
export const paymentReferenceParamSchema = z
  .string()
  .trim()
  .superRefine((value, ctx) => {
    const match = PAYLINK_REFERENCE_PATTERN.exec(value);
    if (!match) {
      ctx.addIssue({
        code: 'custom',
        message:
          'Payment reference must match exact PayLink format PAY-YYYYMMDD-NNNN',
      });
      return;
    }

    const [, year, month, day] = match;
    if (!isValidCalendarYyyyMmDd(year, month, day)) {
      ctx.addIssue({
        code: 'custom',
        message:
          'Payment reference must contain a valid calendar date in PAY-YYYYMMDD-NNNN format',
      });
    }
  })
  .transform((value) => value.toUpperCase());

export type PaymentReferenceParam = z.infer<typeof paymentReferenceParamSchema>;
