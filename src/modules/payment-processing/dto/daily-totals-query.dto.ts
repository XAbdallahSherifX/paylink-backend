import { z } from 'zod';
import { toCairoCalendarDate } from '../../fraud-checks/rules/daily-limit.rule.js';

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function isValidIsoCalendarDate(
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
 * Validates `GET /admin/reports/daily-totals?date=YYYY-MM-DD` (FR-28).
 * Enforces an exact real calendar date in `YYYY-MM-DD` format on or before the
 * current `Africa/Cairo` calendar date.
 */
export const dailyTotalsQuerySchema = z.object({
  date: z
    .string({
      error:
        'date query parameter is required and must be a valid YYYY-MM-DD calendar date',
    })
    .trim()
    .superRefine((value, ctx) => {
      const match = ISO_DATE_PATTERN.exec(value);
      if (!match) {
        ctx.addIssue({
          code: 'custom',
          message:
            'date must be a valid YYYY-MM-DD calendar date on or before the current Africa/Cairo date',
        });
        return;
      }

      const [, year, month, day] = match;
      if (!isValidIsoCalendarDate(year, month, day)) {
        ctx.addIssue({
          code: 'custom',
          message:
            'date must be a valid YYYY-MM-DD calendar date on or before the current Africa/Cairo date',
        });
        return;
      }

      const todayCairo = toCairoCalendarDate(new Date());
      if (value > todayCairo) {
        ctx.addIssue({
          code: 'custom',
          message: `date cannot be in the future relative to the current Africa/Cairo date (${todayCairo})`,
        });
      }
    }),
});

export type DailyTotalsQueryDto = z.infer<typeof dailyTotalsQuerySchema>;
