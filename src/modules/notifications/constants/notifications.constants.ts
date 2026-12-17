export const NOTIFICATION_MAX_RETRIES = 3 as const;

export const DEFAULT_NOTIFICATION_RETRY_DELAYS_MS = [
  60_000,
  300_000,
  900_000,
] as const;

export const NOTIFICATION_RETRY_DELAYS_MS = Symbol(
  'NOTIFICATION_RETRY_DELAYS_MS',
);

export const NOTIFICATION_CLOCK = Symbol('NOTIFICATION_CLOCK');

export const PAYMENT_UNKNOWN_EVENT = 'payment.unknown' as const;

export const NOT_IMPLEMENTED_PHASE_2_ERROR = 'NOT_IMPLEMENTED (Phase 2)' as const;
