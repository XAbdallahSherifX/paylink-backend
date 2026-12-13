import crypto from 'node:crypto';
import { DEFAULT_TOPUPNET_CONFIG } from './topupnet.config.js';

const SHA256_HEX_LENGTH = 64;
const HEX_REGEX = /^[0-9a-f]+$/i;

export interface TopUpNetSignatureVerifyOptions {
  readonly secret?: string;
  readonly signatureHeaderName?: string;
}

function extractHeaderValue(
  headers: Record<string, string | string[] | undefined>,
  headerName: string,
): string | null {
  const target = headerName.trim().toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) {
      continue;
    }
    if (typeof value === 'string') {
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    if (Array.isArray(value)) {
      if (value.length !== 1) {
        return null;
      }
      const single = value[0]?.trim() ?? '';
      return single.length > 0 ? single : null;
    }
    return null;
  }
  return null;
}

function parseSha256HexSignature(rawHeader: string): string | null {
  const trimmed = rawHeader.trim();
  const eqIndex = trimmed.indexOf('=');

  let hexPart: string;
  if (eqIndex !== -1) {
    const prefix = trimmed.slice(0, eqIndex).trim().toLowerCase();
    if (prefix !== 'sha256') {
      return null;
    }
    hexPart = trimmed.slice(eqIndex + 1).trim();
  } else {
    hexPart = trimmed;
  }

  if (hexPart.length !== SHA256_HEX_LENGTH || !HEX_REGEX.test(hexPart)) {
    return null;
  }

  return hexPart.toLowerCase();
}

/**
 * Computes the HMAC-SHA256 webhook signature over the exact raw callback body.
 */
export function computeTopUpNetCallbackSignature(
  rawBody: string | Buffer,
  secret: string,
  options: { readonly prefixed?: boolean } = {},
): string {
  const bodyBuffer =
    typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
  const digestHex = crypto
    .createHmac('sha256', secret)
    .update(bodyBuffer)
    .digest('hex');
  return options.prefixed ? `sha256=${digestHex}` : digestHex;
}

/**
 * Verifies an incoming TopUpNet webhook callback HMAC-SHA256 signature using
 * constant-time comparison (`crypto.timingSafeEqual`).
 *
 * Always fails closed (returns `false`) when the secret is missing/blank, the
 * signature header is missing/blank/malformed, the algorithm prefix is not
 * `sha256`, or the raw body has been modified.
 */
export function verifyTopUpNetCallbackSignature(
  headers: Record<string, string | string[] | undefined>,
  rawBody: string | Buffer,
  options: TopUpNetSignatureVerifyOptions,
): boolean {
  const secret = options.secret?.trim();
  if (!secret) {
    return false;
  }

  const headerName =
    options.signatureHeaderName ?? DEFAULT_TOPUPNET_CONFIG.signatureHeaderName;
  const rawSignatureHeader = extractHeaderValue(headers, headerName);
  if (!rawSignatureHeader) {
    return false;
  }

  const providedHex = parseSha256HexSignature(rawSignatureHeader);
  if (!providedHex) {
    return false;
  }

  const bodyBuffer =
    typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
  const expectedDigest = crypto
    .createHmac('sha256', secret)
    .update(bodyBuffer)
    .digest();
  const providedDigest = Buffer.from(providedHex, 'hex');

  if (providedDigest.length !== expectedDigest.length) {
    return false;
  }

  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}
