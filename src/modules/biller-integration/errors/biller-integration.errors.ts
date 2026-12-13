import type { BillerAdapterType } from '../../../database/schema/index.js';
import { sanitizeRawBillerErrorCode } from './biller-error-mapper.js';

export type BillerConfigurationErrorCode =
  | 'INVALID_BILLER_CONFIGURATION'
  | 'BILLER_ADAPTER_NOT_FOUND'
  | 'BILLER_ADAPTER_INACTIVE'
  | 'UNSUPPORTED_BILLER_ADAPTER_TYPE';

export class BillerConfigurationError extends Error {
  readonly code: BillerConfigurationErrorCode;

  constructor(
    message: string,
    code: BillerConfigurationErrorCode = 'INVALID_BILLER_CONFIGURATION',
  ) {
    super(message);
    this.name = 'BillerConfigurationError';
    this.code = code;
  }
}

export class BillerHttpTimeoutError extends Error {
  readonly billerId: string;
  readonly timeoutMs: number;
  readonly elapsedMs: number;

  constructor(billerId: string, timeoutMs: number, elapsedMs: number) {
    super(
      `Biller "${billerId}" request exceeded strict timeout of ${timeoutMs}ms (elapsed: ${elapsedMs}ms)`,
    );
    this.name = 'BillerHttpTimeoutError';
    this.billerId = billerId;
    this.timeoutMs = timeoutMs;
    this.elapsedMs = elapsedMs;
  }
}

export class BillerHttpNetworkError extends Error {
  readonly billerId: string;
  readonly code: string | null;

  constructor(
    billerId: string,
    message: string,
    code?: string | null,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'BillerHttpNetworkError';
    this.billerId = billerId;
    this.code = sanitizeRawBillerErrorCode(code);
  }
}

export class BillerResponseParseError extends Error {
  readonly rawBillerErrorCode: string | null;

  constructor(
    message: string,
    rawBillerErrorCode?: string | null,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'BillerResponseParseError';
    this.rawBillerErrorCode = sanitizeRawBillerErrorCode(rawBillerErrorCode);
  }
}

export class BillerAdapterNotFoundError extends BillerConfigurationError {
  readonly billerId: string;

  constructor(billerIdentifier: string) {
    super(
      `No active biller adapter configuration is registered for biller "${billerIdentifier}"`,
      'BILLER_ADAPTER_NOT_FOUND',
    );
    this.name = 'BillerAdapterNotFoundError';
    this.billerId = billerIdentifier;
  }
}

export class BillerAdapterInactiveError extends BillerConfigurationError {
  readonly billerId: string;
  readonly adapterId: string;

  constructor(billerId: string, adapterId: string, reason?: string) {
    super(
      reason ??
        `Biller adapter "${adapterId}" for biller "${billerId}" is currently inactive`,
      'BILLER_ADAPTER_INACTIVE',
    );
    this.name = 'BillerAdapterInactiveError';
    this.billerId = billerId;
    this.adapterId = adapterId;
  }
}

export class UnsupportedBillerAdapterTypeError extends BillerConfigurationError {
  readonly billerId: string;
  readonly adapterType: BillerAdapterType;

  constructor(billerId: string, adapterType: BillerAdapterType) {
    super(
      `No active adapter implementation is registered for type "${adapterType}" (biller "${billerId}")`,
      'UNSUPPORTED_BILLER_ADAPTER_TYPE',
    );
    this.name = 'UnsupportedBillerAdapterTypeError';
    this.billerId = billerId;
    this.adapterType = adapterType;
  }
}

export class LiveInquiryNotSupportedError extends Error {
  readonly code = 'LIVE_INQUIRY_NOT_SUPPORTED' as const;
  readonly billerId: string;

  constructor(billerId: string, billerName = 'NetCo') {
    super(
      `Live bill inquiry is not supported for batch biller "${billerName}" (${billerId})`,
    );
    this.name = 'LiveInquiryNotSupportedError';
    this.billerId = billerId;
  }
}
