import { MAX_RAW_ERROR_CODE_LENGTH } from '../constants/biller-integration.constants.js';
import {
  CANONICAL_BILLER_ERROR_CODES,
  CANONICAL_ERROR_MESSAGES,
  type CanonicalBillerErrorCode,
  type MappedBillerError,
} from './biller-error.types.js';

export interface BillerErrorMapperOptions {
  readonly codeMap: Readonly<Record<string, CanonicalBillerErrorCode>>;
  readonly fallbackCode?: CanonicalBillerErrorCode;
  readonly messageOverrides?: Readonly<
    Partial<Record<CanonicalBillerErrorCode, string>>
  >;
}

export interface BillerErrorMapper {
  map(rawBillerErrorCode?: string | null): MappedBillerError;
}

export function sanitizeRawBillerErrorCode(
  rawCode?: string | null,
): string | null {
  if (typeof rawCode !== 'string') {
    return null;
  }
  const trimmed = rawCode.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return trimmed.length > MAX_RAW_ERROR_CODE_LENGTH
    ? trimmed.slice(0, MAX_RAW_ERROR_CODE_LENGTH)
    : trimmed;
}

/**
 * Creates a reusable proprietary-to-canonical error mapper for a specific biller.
 * Matches proprietary codes case-insensitively while preserving the exact
 * `rawBillerErrorCode` (truncated to 128 chars for `payment_attempts.error_code`)
 * and always returning a customer-safe message.
 */
export function createBillerErrorMapper(
  options: BillerErrorMapperOptions,
): BillerErrorMapper {
  const normalizedLookup = new Map<string, CanonicalBillerErrorCode>();
  for (const [proprietaryCode, canonicalCode] of Object.entries(
    options.codeMap,
  )) {
    normalizedLookup.set(proprietaryCode.trim().toUpperCase(), canonicalCode);
  }

  const fallbackCode =
    options.fallbackCode ?? CANONICAL_BILLER_ERROR_CODES.BILLER_REFUSED;

  return {
    map(rawCode?: string | null): MappedBillerError {
      const sanitizedRaw = sanitizeRawBillerErrorCode(rawCode);
      const canonicalCode =
        sanitizedRaw !== null
          ? (normalizedLookup.get(sanitizedRaw.toUpperCase()) ?? fallbackCode)
          : fallbackCode;

      const customerSafeReason =
        options.messageOverrides?.[canonicalCode] ??
        CANONICAL_ERROR_MESSAGES[canonicalCode];

      return {
        canonicalCode,
        customerSafeReason,
        rawBillerErrorCode: sanitizedRaw,
      };
    },
  };
}

/**
 * Maps an HTTP transport status code from a biller into a canonical error
 * while preserving the raw HTTP status or biller error code for internal logging.
 */
export function mapHttpStatusToCanonicalError(
  statusCode: number,
  rawErrorCode?: string | null,
): MappedBillerError {
  let canonicalCode: CanonicalBillerErrorCode;

  if (statusCode === 408) {
    canonicalCode = CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT;
  } else if (
    statusCode === 429 ||
    statusCode === 502 ||
    statusCode === 503 ||
    statusCode === 504
  ) {
    canonicalCode = CANONICAL_BILLER_ERROR_CODES.BILLER_UNAVAILABLE;
  } else if (statusCode >= 500) {
    canonicalCode = CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR;
  } else if (statusCode >= 400) {
    canonicalCode = CANONICAL_BILLER_ERROR_CODES.BILLER_REFUSED;
  } else {
    canonicalCode = CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR;
  }

  return {
    canonicalCode,
    customerSafeReason: CANONICAL_ERROR_MESSAGES[canonicalCode],
    rawBillerErrorCode:
      sanitizeRawBillerErrorCode(rawErrorCode) ?? `HTTP_${statusCode}`,
  };
}
