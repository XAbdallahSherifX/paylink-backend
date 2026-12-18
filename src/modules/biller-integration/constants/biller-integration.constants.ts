/**
 * Hard ceiling and default timeout (in milliseconds) enforced on every
 * outbound live biller HTTP call (Hard Case 2 / QA3).
 */
export const STRICT_BILLER_TIMEOUT_MS = 10_000;

/**
 * DI token for runtime-configured outbound biller timeout (`BILLER_TIMEOUT_MS`),
 * bounded strictly within `1..10_000` ms.
 */
export const BILLER_TIMEOUT_MS = Symbol('BILLER_TIMEOUT_MS');

export const CURRENCY_EGP = 'EGP' as const;

/**
 * Matches `payment_attempts.error_code` (`varchar(128)`) in PostgreSQL schema.
 */
export const MAX_RAW_ERROR_CODE_LENGTH = 128;

/**
 * DI token for registering per-`BillerAdapterType` adapter factory functions
 * into `BillerAdapterFactory`.
 */
export const BILLER_ADAPTER_CREATORS = Symbol('BILLER_ADAPTER_CREATORS');

/**
 * DI token for registering biller-code-specific adapter factory functions
 * (e.g. `ElectroCo`, `AquaCo`, `TopUpNet`, `NetCo`), matched case-insensitively
 * with higher precedence than generic `BillerAdapterType` creators.
 */
export const BILLER_CODE_ADAPTER_CREATORS = Symbol(
  'BILLER_CODE_ADAPTER_CREATORS',
);
