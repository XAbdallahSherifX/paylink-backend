import crypto from 'node:crypto';
import { Decimal } from 'decimal.js';
import {
  egpAmountSchema,
  toCanonicalEgpAmount,
} from '../../dto/egp-money.schema.js';
import { BillerConfigurationError } from '../../errors/biller-integration.errors.js';

const ElectroCoDecimal = Decimal.clone({
  precision: 24,
  rounding: Decimal.ROUND_HALF_UP,
});

export const ELECTROCO_CONFIG = Symbol('ELECTROCO_CONFIG');

export type ElectroCoApiVersion = 'v1' | 'v2';
export type ElectroCoCurrencyUnit = 'EGP_STRING' | 'PIASTERS_INTEGER';

export interface ElectroCoEndpointsConfig {
  readonly inquire: string;
  readonly pay: string;
  /**
   * Relative path template containing `{paymentReference}` placeholder.
   */
  readonly requery: string;
}

export interface ElectroCoRequestFieldNames {
  readonly meterNumber: string;
  readonly paymentReference: string;
  readonly idempotencyKey: string;
  readonly amount: string;
  readonly currency: string;
}

export interface ElectroCoResponseFieldNames {
  readonly status: string;
  readonly meterNumber: string;
  readonly customerName: string;
  readonly dueAmount: string;
  readonly minimumAmount: string;
  readonly maximumAmount: string;
  readonly allowsPartialPayment: string;
  readonly allowsOverpayment: string;
  readonly dueDate: string;
  readonly inquiryReference: string;
  readonly transactionId: string;
  readonly receiptNumber: string;
  readonly amount: string;
  readonly paidAt: string;
  readonly errorCode: string;
}

export interface ElectroCoFieldNamesConfig {
  readonly request: ElectroCoRequestFieldNames;
  readonly response: ElectroCoResponseFieldNames;
}

export interface ElectroCoSigningConfig {
  readonly enabled: boolean;
  readonly secret?: string;
  readonly headerName: string;
  readonly timestampHeaderName: string;
}

export interface ElectroCoConfig {
  readonly apiVersion: ElectroCoApiVersion;
  readonly currencyUnit: ElectroCoCurrencyUnit;
  readonly endpoints: ElectroCoEndpointsConfig;
  readonly fieldNames: ElectroCoFieldNamesConfig;
  readonly signing: ElectroCoSigningConfig;
}

export interface ElectroCoSigningInput {
  readonly method: string;
  readonly path: string;
  readonly body: string;
  readonly timestamp: string;
}

export type ElectroCoRequestSigner = (
  input: ElectroCoSigningInput,
) => Record<string, string>;

export const DEFAULT_ELECTROCO_V1_CONFIG: ElectroCoConfig = {
  apiVersion: 'v1',
  currencyUnit: 'EGP_STRING',
  endpoints: {
    inquire: '/bills/inquire',
    pay: '/payments',
    requery: '/payments/{paymentReference}',
  },
  fieldNames: {
    request: {
      meterNumber: 'meterNumber',
      paymentReference: 'paymentReference',
      idempotencyKey: 'idempotencyKey',
      amount: 'amount',
      currency: 'currency',
    },
    response: {
      status: 'status',
      meterNumber: 'meterNumber',
      customerName: 'customerName',
      dueAmount: 'dueAmount',
      minimumAmount: 'minimumAmount',
      maximumAmount: 'maximumAmount',
      allowsPartialPayment: 'allowsPartialPayment',
      allowsOverpayment: 'allowsOverpayment',
      dueDate: 'dueDate',
      inquiryReference: 'inquiryReference',
      transactionId: 'transactionId',
      receiptNumber: 'receiptNumber',
      amount: 'amount',
      paidAt: 'paidAt',
      errorCode: 'errorCode',
    },
  },
  signing: {
    enabled: false,
    headerName: 'x-electroco-signature',
    timestampHeaderName: 'x-electroco-timestamp',
  },
};

/**
 * Converts a canonical non-negative DECIMAL(19, 2) EGP string into an exact
 * integer number of piasters using `decimal.js` (zero IEEE-754 float math).
 */
export function egpToPiasters(egpAmount: string): number {
  const parsed = egpAmountSchema.safeParse(egpAmount);
  if (!parsed.success) {
    throw new RangeError(
      `Invalid canonical EGP DECIMAL(19, 2) string for piaster conversion: "${String(egpAmount)}"`,
    );
  }

  const piastersDecimal = new ElectroCoDecimal(parsed.data).times(100);
  if (!piastersDecimal.isInteger()) {
    throw new RangeError(
      `EGP amount "${parsed.data}" did not convert to an exact integer piaster count`,
    );
  }

  const asNumber = piastersDecimal.toNumber();
  if (!Number.isSafeInteger(asNumber)) {
    throw new RangeError(
      `Piaster value exceeds safe integer precision for amount "${parsed.data}"`,
    );
  }

  return asNumber;
}

/**
 * Converts a non-negative integer piaster count back to an exact canonical
 * DECIMAL(19, 2) EGP string using `decimal.js` + `money.util.ts` (zero IEEE-754 float math).
 */
export function piastersToEgp(piasters: number | string): string {
  if (typeof piasters === 'number' && !Number.isInteger(piasters)) {
    throw new RangeError(
      `ElectroCo piaster value must be an integer, received: ${String(piasters)}`,
    );
  }

  let decimal: InstanceType<typeof ElectroCoDecimal>;
  try {
    decimal = new ElectroCoDecimal(piasters);
  } catch {
    throw new RangeError(
      `Invalid ElectroCo piaster value: ${String(piasters)}`,
    );
  }

  if (!decimal.isFinite() || !decimal.isInteger() || decimal.isNegative()) {
    throw new RangeError(
      `ElectroCo piaster value must be a non-negative integer, received: ${String(piasters)}`,
    );
  }

  return toCanonicalEgpAmount(decimal.dividedBy(100));
}

/**
 * Builds ElectroCo's outbound request signing hook.
 * In Phase 1 v1 (`signing.enabled = false`), returns an empty header object.
 * In Phase 2 v2 (`signing.enabled = true`), signs `${method}\n${path}\n${timestamp}\n${body}`
 * with HMAC-SHA256 using the configured secret.
 */
export function createElectroCoHmacSigner(
  signing: ElectroCoSigningConfig,
): ElectroCoRequestSigner {
  if (!signing.enabled) {
    return () => ({});
  }

  const secret = signing.secret?.trim();
  if (!secret) {
    throw new BillerConfigurationError(
      'ElectroCo request signing is enabled but no signing secret is configured',
    );
  }

  const headerName = signing.headerName.trim().toLowerCase();
  const timestampHeaderName = signing.timestampHeaderName.trim().toLowerCase();

  return ({ method, path, body, timestamp }: ElectroCoSigningInput) => {
    const canonicalPayload = `${method.toUpperCase()}\n${path}\n${timestamp}\n${body}`;
    const signature = crypto
      .createHmac('sha256', secret)
      .update(canonicalPayload)
      .digest('hex');

    return {
      [headerName]: signature,
      [timestampHeaderName]: timestamp,
    };
  };
}

/**
 * Loads externalized ElectroCo configuration from environment variables with
 * safe Phase 1 (v1) defaults so all field/currency/signing upgrades remain
 * strictly isolated inside this adapter module.
 */
export function loadElectroCoConfig(
  env: Record<string, string | undefined> = process.env,
): ElectroCoConfig {
  const rawVersion = (env.ELECTROCO_API_VERSION ?? 'v1').trim().toLowerCase();
  if (rawVersion !== 'v1' && rawVersion !== 'v2') {
    throw new BillerConfigurationError(
      `Unsupported ELECTROCO_API_VERSION "${rawVersion}": expected "v1" or "v2"`,
    );
  }
  const apiVersion: ElectroCoApiVersion = rawVersion;

  const rawCurrencyUnit = (
    env.ELECTROCO_CURRENCY_UNIT ??
    (apiVersion === 'v2' ? 'PIASTERS_INTEGER' : 'EGP_STRING')
  )
    .trim()
    .toUpperCase();

  if (
    rawCurrencyUnit !== 'EGP_STRING' &&
    rawCurrencyUnit !== 'PIASTERS_INTEGER'
  ) {
    throw new BillerConfigurationError(
      `Unsupported ELECTROCO_CURRENCY_UNIT "${rawCurrencyUnit}": expected "EGP_STRING" or "PIASTERS_INTEGER"`,
    );
  }
  const currencyUnit: ElectroCoCurrencyUnit = rawCurrencyUnit;

  const signingEnabled =
    (env.ELECTROCO_SIGNING_ENABLED ?? 'false').trim().toLowerCase() === 'true';
  const signingSecret = env.ELECTROCO_SIGNING_SECRET?.trim();

  if (signingEnabled && !signingSecret) {
    throw new BillerConfigurationError(
      'ELECTROCO_SIGNING_ENABLED is true but ELECTROCO_SIGNING_SECRET is missing or blank',
    );
  }

  return {
    ...DEFAULT_ELECTROCO_V1_CONFIG,
    apiVersion,
    currencyUnit,
    endpoints: {
      inquire:
        env.ELECTROCO_ENDPOINT_INQUIRE?.trim() ||
        DEFAULT_ELECTROCO_V1_CONFIG.endpoints.inquire,
      pay:
        env.ELECTROCO_ENDPOINT_PAY?.trim() ||
        DEFAULT_ELECTROCO_V1_CONFIG.endpoints.pay,
      requery:
        env.ELECTROCO_ENDPOINT_REQUERY?.trim() ||
        DEFAULT_ELECTROCO_V1_CONFIG.endpoints.requery,
    },
    signing: {
      enabled: signingEnabled,
      secret: signingSecret,
      headerName:
        env.ELECTROCO_SIGNING_HEADER?.trim() ||
        DEFAULT_ELECTROCO_V1_CONFIG.signing.headerName,
      timestampHeaderName:
        env.ELECTROCO_SIGNING_TIMESTAMP_HEADER?.trim() ||
        DEFAULT_ELECTROCO_V1_CONFIG.signing.timestampHeaderName,
    },
  };
}
