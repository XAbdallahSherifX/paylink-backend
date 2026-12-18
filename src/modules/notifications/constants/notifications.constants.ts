export const NOTIFICATION_MAX_RETRIES = 3 as const;

export const DEFAULT_NOTIFICATION_RETRY_DELAYS_MS = [
  60_000,
  300_000,
  900_000,
] as const;

export const NOTIFICATION_RETRY_DELAYS_MINUTES_ENV_KEY =
  'NOTIFICATION_RETRY_DELAYS_MINUTES' as const;

const MINUTE_MS = 60_000;

export function loadNotificationRetryDelaysMs(
  env: Record<string, string | undefined> = process.env,
): readonly number[] {
  const raw = env[NOTIFICATION_RETRY_DELAYS_MINUTES_ENV_KEY]?.trim();
  if (!raw) {
    return DEFAULT_NOTIFICATION_RETRY_DELAYS_MS;
  }

  const parts = raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  if (parts.length === 0) {
    throw new Error(
      `Invalid ${NOTIFICATION_RETRY_DELAYS_MINUTES_ENV_KEY} "${raw}": must contain at least one positive minute interval`,
    );
  }

  return parts.map((part) => {
    const minutes = Number(part);
    if (!Number.isFinite(minutes) || minutes <= 0) {
      throw new Error(
        `Invalid ${NOTIFICATION_RETRY_DELAYS_MINUTES_ENV_KEY} interval "${part}": must be a positive number of minutes`,
      );
    }
    return Math.round(minutes * MINUTE_MS);
  });
}

export const NOTIFICATION_RETRY_DELAYS_MS = Symbol(
  'NOTIFICATION_RETRY_DELAYS_MS',
);

export const NOTIFICATION_CLOCK = Symbol('NOTIFICATION_CLOCK');

export const PAYMENT_UNKNOWN_EVENT = 'payment.unknown' as const;
