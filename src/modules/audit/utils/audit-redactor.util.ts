import { AUDIT_REDACTED_PLACEHOLDER } from '../constants/audit.constants.js';
import type {
  AuditJsonValue,
  AuditSnapshot,
} from '../dto/log-action.dto.js';

export interface SensitiveKeyOptions {
  readonly parentIsCardContext?: boolean;
}

const SINGLE_SENSITIVE_TOKENS = new Set([
  'password',
  'passwd',
  'passphrase',
  'passcode',
  'pin',
  'pwd',
  'pan',
  'cvv',
  'cvv2',
  'cvc',
  'cvc2',
  'csc',
  'jwt',
  'authorization',
  'bearer',
  'cookie',
  'secret',
  'secrets',
  'hmac',
  'credential',
  'credentials',
  'track1',
  'track2',
  'cardnumber',
  'cardno',
  'cardnum',
  'cardpan',
  'cardpin',
  'trackdata',
  'apikey',
  'privatekey',
  'secretkey',
  'signingkey',
  'clientsecret',
  'sharedsecret',
  'webhooksecret',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
  'bearertoken',
  'sessiontoken',
  'passwordhash',
  'hashedpassword',
  'passworddigest',
  'passwordsalt',
  'ssn',
  'nationalid',
  'passportnumber',
  'taxid',
]);

const SENSITIVE_TOKEN_MODIFIERS = new Set([
  'access',
  'refresh',
  'auth',
  'bearer',
  'session',
  'id',
  'jwt',
  'csrf',
  'xsrf',
  'oauth',
  'api',
  'reset',
  'verification',
  'secret',
  'x',
]);

const SENSITIVE_CARD_MODIFIERS = new Set([
  'number',
  'no',
  'num',
  'pan',
  'pin',
  'cvv',
  'cvc',
  'csc',
  'security',
  'code',
  'track',
]);

const SENSITIVE_KEY_MODIFIERS = new Set([
  'api',
  'private',
  'secret',
  'signing',
  'encryption',
  'master',
  'access',
  'client',
  'webhook',
  'callback',
  'biller',
  'hmac',
  'jwt',
  'auth',
]);

const SENSITIVE_SIGNATURE_MODIFIERS = new Set([
  'hmac',
  'webhook',
  'callback',
  'request',
  'api',
  'electroco',
  'topupnet',
  'x',
]);

const CARD_CONTEXT_SENSITIVE_FIELDS = new Set([
  'number',
  'no',
  'num',
  'pin',
  'code',
  'cvv',
  'cvc',
  'pan',
]);

const CARD_CONTAINER_SINGLE_TOKENS = new Set([
  'card',
  'creditcard',
  'debitcard',
  'paymentcard',
  'simulatedcard',
]);

const PRIMITIVE_STRIPPED_CARD_CONTAINERS = new Set([
  'creditcard',
  'debitcard',
]);

const PEM_PRIVATE_KEY_REGEX =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

const PASSWORD_HASH_REGEXES = [
  /\$argon2(?:id|i|d)\$[^\s"';&]+/g,
  /\$2[abxy]\$\d{2}\$[./A-Za-z0-9]{53}/g,
  /\$scrypt\$[^\s"';&]+/g,
  /\$pbkdf2-(?:sha256|sha512)\$[^\s"';&]+/g,
  /\$(?:5|6)\$(?:rounds=\d+\$)?[./A-Za-z0-9]{1,16}\$[./A-Za-z0-9]{20,}/g,
] as const;

const COMPACT_JWT_CANDIDATE_REGEX =
  /(?<![A-Za-z0-9_-])(eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*)?)(?![A-Za-z0-9_-])/g;

const AUTH_HEADER_SCHEME_REGEX =
  /\b(Bearer|Basic)(\s+)[A-Za-z0-9._~+/=-]{8,}/gi;

const URL_CREDENTIALS_REGEX =
  /(\b(?:https?|postgres(?:ql)?|redis|amqp|mongodb(?:\+srv)?):\/\/[^:\s/@]+:)([^@\s/]+)(@)/gi;

const API_SECRET_PREFIX_REGEXES = [
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g,
  /\bwhsec_[A-Za-z0-9+/=_-]{10,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
] as const;

const INLINE_SECRET_ASSIGNMENT_REGEX =
  /\b((?:api[_-]?key|api[_-]?secret|hmac[_-]?secret|signing[_-]?secret|shared[_-]?secret|jwt[_-]?secret|client[_-]?secret|secret[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?token|bearer[_-]?token|token|jwt|password|passwd|passphrase|card[_-]?number|pan|cvv2?|cvc2?)\s*[:=]\s*)(?:(["'])([^"']+)\2|([^\s,;'"&]+))/gi;

const PAN_CANDIDATE_REGEX =
  /(?<![A-Za-z0-9.])([2-6](?:[ -]?\d){12,18})(?![A-Za-z0-9.])/g;

const MIN_NUMERIC_PAN = 2_000_000_000_000;

function isRecordObject(value: unknown): value is Record<string, AuditJsonValue> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function tokenizeKey(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
}

function hasToken(tokens: readonly string[], target: string): boolean {
  return tokens.includes(target);
}

function hasAnyToken(
  tokens: readonly string[],
  candidates: ReadonlySet<string>,
): boolean {
  return tokens.some((token) => candidates.has(token));
}

function isCardContainerTokens(tokens: readonly string[]): boolean {
  if (tokens.length === 1) {
    return CARD_CONTAINER_SINGLE_TOKENS.has(tokens[0] ?? '');
  }
  return (
    tokens.length === 2 &&
    tokens[1] === 'card' &&
    (tokens[0] === 'credit' ||
      tokens[0] === 'debit' ||
      tokens[0] === 'payment' ||
      tokens[0] === 'simulated')
  );
}

function isPrimitiveStrippedCardContainerTokens(
  tokens: readonly string[],
): boolean {
  if (tokens.length === 1) {
    return PRIMITIVE_STRIPPED_CARD_CONTAINERS.has(tokens[0] ?? '');
  }
  return (
    tokens.length === 2 &&
    tokens[1] === 'card' &&
    (tokens[0] === 'credit' || tokens[0] === 'debit')
  );
}

function isCompactJwt(candidate: string): boolean {
  const firstDot = candidate.indexOf('.');
  if (firstDot <= 0) {
    return false;
  }
  const headerSegment = candidate.slice(0, firstDot);
  try {
    const decoded = Buffer.from(headerSegment, 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(decoded);
    if (!isRecordObject(parsed)) {
      return false;
    }
    return (
      typeof parsed.alg === 'string' ||
      typeof parsed.enc === 'string' ||
      typeof parsed.typ === 'string'
    );
  } catch {
    return false;
  }
}

/**
 * Validates a contiguous digit string against the Luhn checksum algorithm.
 */
export function isValidLuhn(digits: string): boolean {
  if (!/^\d+$/.test(digits)) {
    return false;
  }

  let sum = 0;
  let shouldDouble = false;

  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = digits.charCodeAt(i) - 48;
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) {
        digit -= 9;
      }
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }

  return sum % 10 === 0;
}

/**
 * Determines whether an object key represents a sensitive credential, hash,
 * raw payment card field, JWT/auth token, or API/HMAC secret that must be
 * stripped from persisted `oldValue` / `newValue` snapshots.
 */
export function isSensitiveAuditKey(
  key: string,
  options: SensitiveKeyOptions = {},
): boolean {
  const tokens = tokenizeKey(key);
  if (tokens.length === 0) {
    return false;
  }

  if (options.parentIsCardContext) {
    if (tokens.some((token) => CARD_CONTEXT_SENSITIVE_FIELDS.has(token))) {
      return true;
    }
  }

  // Explicitly safe-listed non-sensitive domain fields (values are still scanned).
  if (hasToken(tokens, 'last4')) {
    return false;
  }
  if (
    hasToken(tokens, 'masked') &&
    (hasToken(tokens, 'card') || hasToken(tokens, 'pan'))
  ) {
    return false;
  }
  if (
    hasToken(tokens, 'key') &&
    (hasToken(tokens, 'idempotency') ||
      hasToken(tokens, 'config') ||
      hasToken(tokens, 'setting'))
  ) {
    return false;
  }

  if (hasAnyToken(tokens, SINGLE_SENSITIVE_TOKENS)) {
    return true;
  }

  if (hasToken(tokens, 'token')) {
    if (tokens.length === 1 || hasAnyToken(tokens, SENSITIVE_TOKEN_MODIFIERS)) {
      return true;
    }
  }

  if (hasToken(tokens, 'card') && hasAnyToken(tokens, SENSITIVE_CARD_MODIFIERS)) {
    return true;
  }

  if (hasToken(tokens, 'track') && hasToken(tokens, 'data')) {
    return true;
  }

  if (
    hasToken(tokens, 'primary') &&
    hasToken(tokens, 'account') &&
    hasToken(tokens, 'number')
  ) {
    return true;
  }

  if (hasToken(tokens, 'security') && hasToken(tokens, 'code')) {
    return true;
  }

  if (hasToken(tokens, 'set') && hasToken(tokens, 'cookie')) {
    return true;
  }

  if (hasToken(tokens, 'key') && hasAnyToken(tokens, SENSITIVE_KEY_MODIFIERS)) {
    return true;
  }

  if (
    hasToken(tokens, 'signature') &&
    hasAnyToken(tokens, SENSITIVE_SIGNATURE_MODIFIERS)
  ) {
    return true;
  }

  if (hasToken(tokens, 'national') && hasToken(tokens, 'id')) {
    return true;
  }

  if (hasToken(tokens, 'social') && hasToken(tokens, 'security')) {
    return true;
  }

  if (
    hasToken(tokens, 'passport') &&
    (hasToken(tokens, 'number') ||
      hasToken(tokens, 'no') ||
      hasToken(tokens, 'num') ||
      hasToken(tokens, 'id'))
  ) {
    return true;
  }

  if (hasToken(tokens, 'tax') && hasToken(tokens, 'id')) {
    return true;
  }

  return false;
}

/**
 * Redacts embedded credentials, password hashes, JWTs, API/HMAC secrets,
 * and Luhn-valid raw PANs from string values using `AUDIT_REDACTED_PLACEHOLDER`.
 */
export function redactAuditString(value: string): string {
  let result = value.replace(PEM_PRIVATE_KEY_REGEX, AUDIT_REDACTED_PLACEHOLDER);

  for (const hashRegex of PASSWORD_HASH_REGEXES) {
    result = result.replace(hashRegex, AUDIT_REDACTED_PLACEHOLDER);
  }

  result = result.replace(COMPACT_JWT_CANDIDATE_REGEX, (match) =>
    isCompactJwt(match) ? AUDIT_REDACTED_PLACEHOLDER : match,
  );

  result = result.replace(
    AUTH_HEADER_SCHEME_REGEX,
    `$1$2${AUDIT_REDACTED_PLACEHOLDER}`,
  );

  result = result.replace(
    URL_CREDENTIALS_REGEX,
    (match, prefix: string, password: string, suffix: string) =>
      password === AUDIT_REDACTED_PLACEHOLDER
        ? match
        : `${prefix}${AUDIT_REDACTED_PLACEHOLDER}${suffix}`,
  );

  for (const prefixRegex of API_SECRET_PREFIX_REGEXES) {
    result = result.replace(prefixRegex, AUDIT_REDACTED_PLACEHOLDER);
  }

  result = result.replace(
    INLINE_SECRET_ASSIGNMENT_REGEX,
    (
      match,
      prefix: string,
      quote: string | undefined,
      quotedVal: string | undefined,
      unquotedVal: string | undefined,
    ) => {
      const secretVal = quotedVal ?? unquotedVal ?? '';
      if (secretVal === AUDIT_REDACTED_PLACEHOLDER) {
        return match;
      }
      const q = quote ?? '';
      return `${prefix}${q}${AUDIT_REDACTED_PLACEHOLDER}${q}`;
    },
  );

  result = result.replace(PAN_CANDIDATE_REGEX, (match) => {
    const hasSpace = match.includes(' ');
    const hasDash = match.includes('-');
    if (hasSpace && hasDash) {
      return match;
    }
    if (hasSpace || hasDash) {
      const groups = match.split(hasSpace ? ' ' : '-');
      if (groups.some((group) => group.length < 1 || group.length > 6)) {
        return match;
      }
    }
    const digits = match.replace(/[ -]/g, '');
    if (digits.length < 13 || digits.length > 19 || !isValidLuhn(digits)) {
      return match;
    }
    return AUDIT_REDACTED_PLACEHOLDER;
  });

  return result;
}

function redactAuditRecord(
  record: Record<string, AuditJsonValue>,
  parentIsCardContext = false,
): AuditSnapshot {
  const redacted: AuditSnapshot = {};

  for (const [key, entryValue] of Object.entries(record)) {
    if (isSensitiveAuditKey(key, { parentIsCardContext })) {
      continue;
    }

    const tokens = tokenizeKey(key);
    const entryIsObject = isRecordObject(entryValue);

    if (!entryIsObject && isPrimitiveStrippedCardContainerTokens(tokens)) {
      continue;
    }

    const childCardContext = entryIsObject && isCardContainerTokens(tokens);
    const sanitizedValue = entryIsObject
      ? redactAuditRecord(entryValue, childCardContext)
      : redactAuditValue(entryValue);

    Object.defineProperty(redacted, key, {
      value: sanitizedValue,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  return redacted;
}

/**
 * Recursively strips sensitive keys and redacts sensitive string/numeric values
 * inside an `AuditJsonValue`.
 */
export function redactAuditValue(value: AuditJsonValue): AuditJsonValue {
  if (typeof value === 'string') {
    return redactAuditString(value);
  }

  if (typeof value === 'number') {
    if (Number.isSafeInteger(value) && value >= MIN_NUMERIC_PAN) {
      const digits = String(value);
      if (
        digits.length >= 13 &&
        digits.length <= 16 &&
        digits[0] >= '2' &&
        digits[0] <= '6' &&
        isValidLuhn(digits)
      ) {
        return AUDIT_REDACTED_PLACEHOLDER;
      }
    }
    return value;
  }

  if (value === null || typeof value === 'boolean') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactAuditValue(item));
  }

  return redactAuditRecord(value);
}

/**
 * Returns a fresh redacted copy of an `AuditSnapshot` safe for persistent storage
 * in `audit_logs.old_value` / `audit_logs.new_value`.
 */
export function redactAuditSnapshot(snapshot: AuditSnapshot): AuditSnapshot {
  return redactAuditRecord(snapshot);
}
