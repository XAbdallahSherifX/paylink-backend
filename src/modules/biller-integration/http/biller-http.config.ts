import { STRICT_BILLER_TIMEOUT_MS } from '../constants/biller-integration.constants.js';
import { BillerConfigurationError } from '../errors/biller-integration.errors.js';

/**
 * Parses and validates `BILLER_TIMEOUT_MS` from environment variables.
 * Defaults to `STRICT_BILLER_TIMEOUT_MS` (10,000 ms) when unset or blank, and
 * rejects non-integers, `<= 0`, or values exceeding 10,000 ms (Hard Case 2).
 */
export function loadBillerTimeoutMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.BILLER_TIMEOUT_MS?.trim();
  if (!raw) {
    return STRICT_BILLER_TIMEOUT_MS;
  }

  const parsed = Number(raw);
  if (
    !Number.isFinite(parsed) ||
    !Number.isInteger(parsed) ||
    parsed <= 0 ||
    parsed > STRICT_BILLER_TIMEOUT_MS
  ) {
    throw new BillerConfigurationError(
      `Invalid BILLER_TIMEOUT_MS "${raw}": must be an integer > 0 and <= ${STRICT_BILLER_TIMEOUT_MS}`,
    );
  }

  return parsed;
}
