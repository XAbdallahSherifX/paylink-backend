import { BillerConfigurationError } from '../errors/biller-integration.errors.js';

export const REQUERY_SCHEDULE_CONFIG = Symbol('REQUERY_SCHEDULE_CONFIG');
export const REQUERY_CLOCK = Symbol('REQUERY_CLOCK');

export const DEFAULT_REQUERY_INTERVAL_MINUTES = [1, 5, 15] as const;

const MINUTE_MS = 60_000;

export interface RequeryScheduleConfig {
  /**
   * Retry offsets in minutes measured strictly from the initial `timeoutAt`
   * timestamp (default: `[1, 5, 15]`, up to 3 total re-query attempts).
   */
  readonly intervalsMinutes: readonly number[];
  readonly maxAttempts: number;
}

export type RequeryClock = () => Date;

export const DEFAULT_REQUERY_SCHEDULE_CONFIG: RequeryScheduleConfig = {
  intervalsMinutes: [...DEFAULT_REQUERY_INTERVAL_MINUTES],
  maxAttempts: DEFAULT_REQUERY_INTERVAL_MINUTES.length,
};

/**
 * Parses and validates `REQUERY_RETRY_INTERVALS_MINUTES` (comma-separated
 * strictly increasing positive minute offsets measured from `timeoutAt`).
 */
export function loadRequeryScheduleConfig(
  env: Record<string, string | undefined> = process.env,
): RequeryScheduleConfig {
  const raw = env.REQUERY_RETRY_INTERVALS_MINUTES?.trim();
  if (!raw) {
    return DEFAULT_REQUERY_SCHEDULE_CONFIG;
  }

  const parts = raw.split(',').map((part) => part.trim());
  if (parts.length === 0 || parts.some((part) => part.length === 0)) {
    throw new BillerConfigurationError(
      `Invalid REQUERY_RETRY_INTERVALS_MINUTES "${raw}": expected comma-separated positive numbers (e.g. "1,5,15")`,
    );
  }

  const intervals: number[] = [];
  for (const part of parts) {
    const parsed = Number(part);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new BillerConfigurationError(
        `Invalid REQUERY_RETRY_INTERVALS_MINUTES value "${part}": every interval must be a positive number`,
      );
    }
    if (
      intervals.length > 0 &&
      parsed <= intervals[intervals.length - 1]!
    ) {
      throw new BillerConfigurationError(
        `Invalid REQUERY_RETRY_INTERVALS_MINUTES "${raw}": intervals measured from timeoutAt must be strictly increasing`,
      );
    }
    intervals.push(parsed);
  }

  return {
    intervalsMinutes: intervals,
    maxAttempts: intervals.length,
  };
}

/**
 * Computes the timestamp for the first scheduled re-query attempt (`timeoutAt + 1m` by default).
 * Intended for Member 4 (`PaymentsService`) when transitioning a timed-out payment to `Unknown`.
 */
export function computeInitialRequeryAt(
  timeoutAt: Date,
  config: RequeryScheduleConfig = DEFAULT_REQUERY_SCHEDULE_CONFIG,
): Date {
  return new Date(timeoutAt.getTime() + config.intervalsMinutes[0]! * MINUTE_MS);
}

/**
 * Computes the next scheduled re-query timestamp measured from `timeoutAt`
 * after `completedRequeryAttempts` inconclusive attempts, or returns `null`
 * once all configured attempts have been exhausted (deferring to nightly reconciliation).
 */
export function computeNextRequeryAt(
  timeoutAt: Date,
  completedRequeryAttempts: number,
  config: RequeryScheduleConfig = DEFAULT_REQUERY_SCHEDULE_CONFIG,
): Date | null {
  if (completedRequeryAttempts >= config.maxAttempts) {
    return null;
  }
  const nextOffsetMinutes = config.intervalsMinutes[completedRequeryAttempts];
  if (nextOffsetMinutes === undefined) {
    return null;
  }
  return new Date(timeoutAt.getTime() + nextOffsetMinutes * MINUTE_MS);
}
