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

export const DEFAULT_DEV_ELECTROCO_V2_SIGNING_SECRET =
  'paylink-dev-electroco-v2-signing-secret';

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

export const DEFAULT_ELECTROCO_V2_CONFIG: ElectroCoConfig = {
  apiVersion: 'v2',
  currencyUnit: 'PIASTERS_INTEGER',
  endpoints: {
    inquire: '/v2/meters/lookup',
    pay: '/v2/transactions/settle',
    requery: '/v2/transactions/{paymentReference}',
  },
  fieldNames: {
    request: {
      meterNumber: 'meter_id',
      paymentReference: 'merchant_ref',
      idempotencyKey: 'client_idempotency_id',
      amount: 'amount_piasters',
      currency: 'currency_iso',
    },
    response: {
      status: 'tx_status',
      meterNumber: 'meter_id',
      customerName: 'subscriber_name',
      dueAmount: 'due_amount_piasters',
      minimumAmount: 'min_amount_piasters',
      maximumAmount: 'max_amount_piasters',
      allowsPartialPayment: 'partial_allowed',
      allowsOverpayment: 'overpay_allowed',
      dueDate: 'bill_due_date',
      inquiryReference: 'lookup_ref',
      transactionId: 'provider_tx_id',
      receiptNumber: 'provider_receipt_no',
      amount: 'settled_amount_piasters',
      paidAt: 'settled_at',
      errorCode: 'err_code',
    },
  },
  signing: {
    enabled: true,
    secret: DEFAULT_DEV_ELECTROCO_V2_SIGNING_SECRET,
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
 * Phase 2 (API v2) active defaults (renamed wire fields, integer piasters,
 * and mandatory HMAC-SHA256 request signing), while preserving explicit
 * `ELECTROCO_API_VERSION=v1` rollback strictly inside this adapter module.
 */
export function loadElectroCoConfig(
  env: Record<string, string | undefined> = process.env,
): ElectroCoConfig {
  const rawVersion = (env.ELECTROCO_API_VERSION ?? 'v2').trim().toLowerCase();
  if (rawVersion !== 'v1' && rawVersion !== 'v2') {
    throw new BillerConfigurationError(
      `Unsupported ELECTROCO_API_VERSION "${rawVersion}": expected "v1" or "v2"`,
    );
  }
  const apiVersion: ElectroCoApiVersion = rawVersion;
  const baseConfig =
    apiVersion === 'v2'
      ? DEFAULT_ELECTROCO_V2_CONFIG
      : DEFAULT_ELECTROCO_V1_CONFIG;

  const rawCurrencyUnit = (env.ELECTROCO_CURRENCY_UNIT ?? baseConfig.currencyUnit)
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

  const rawSigningEnabled = env.ELECTROCO_SIGNING_ENABLED?.trim().toLowerCase();
  if (
    rawSigningEnabled !== undefined &&
    rawSigningEnabled !== '' &&
    rawSigningEnabled !== 'true' &&
    rawSigningEnabled !== 'false'
  ) {
    throw new BillerConfigurationError(
      `Unsupported ELECTROCO_SIGNING_ENABLED "${rawSigningEnabled}": expected "true" or "false"`,
    );
  }

  const signingEnabled =
    rawSigningEnabled === undefined || rawSigningEnabled === ''
      ? baseConfig.signing.enabled
      : rawSigningEnabled === 'true';

  if (apiVersion === 'v2' && !signingEnabled) {
    throw new BillerConfigurationError(
      'ElectroCo API v2 requires request signing; ELECTROCO_SIGNING_ENABLED cannot be false',
    );
  }

  let signingSecret: string | undefined;
  if (env.ELECTROCO_SIGNING_SECRET !== undefined) {
    const trimmedSecret = env.ELECTROCO_SIGNING_SECRET.trim();
    if (trimmedSecret.length === 0) {
      throw new BillerConfigurationError(
        'ELECTROCO_SIGNING_SECRET cannot be blank',
      );
    }
    signingSecret = trimmedSecret;
  } else if (signingEnabled) {
    if (apiVersion === 'v2') {
      const nodeEnv = (env.NODE_ENV ?? '').trim().toLowerCase();
      if (nodeEnv === 'production') {
        throw new BillerConfigurationError(
          'ELECTROCO_SIGNING_SECRET is required in production for ElectroCo API v2 request signing',
        );
      }
      signingSecret = DEFAULT_DEV_ELECTROCO_V2_SIGNING_SECRET;
    } else {
      throw new BillerConfigurationError(
        'ELECTROCO_SIGNING_ENABLED is true but ELECTROCO_SIGNING_SECRET is missing or blank',
      );
    }
  }

  return {
    ...baseConfig,
    apiVersion,
    currencyUnit,
    endpoints: {
      inquire:
        env.ELECTROCO_ENDPOINT_INQUIRE?.trim() || baseConfig.endpoints.inquire,
      pay: env.ELECTROCO_ENDPOINT_PAY?.trim() || baseConfig.endpoints.pay,
      requery:
        env.ELECTROCO_ENDPOINT_REQUERY?.trim() || baseConfig.endpoints.requery,
    },
    signing: {
      enabled: signingEnabled,
      ...(signingSecret !== undefined ? { secret: signingSecret } : {}),
      headerName:
        env.ELECTROCO_SIGNING_HEADER?.trim() || baseConfig.signing.headerName,
      timestampHeaderName:
        env.ELECTROCO_SIGNING_TIMESTAMP_HEADER?.trim() ||
        baseConfig.signing.timestampHeaderName,
    },
  };
}
