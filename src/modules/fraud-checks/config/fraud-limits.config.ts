import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { compareMoney } from '../../../common/utils/money.util.js';
import { parseStrictPositiveEgpString } from '../../accounts-wallet/dto/egp-money.schema.js';

export const SINGLE_PAYMENT_MIN_ENV_KEY = 'SINGLE_PAYMENT_MIN_EGP';
export const SINGLE_PAYMENT_MAX_ENV_KEY = 'SINGLE_PAYMENT_MAX_EGP';
export const VELOCITY_MAX_REQUESTS_ENV_KEY = 'VELOCITY_MAX_REQUESTS';
export const VELOCITY_WINDOW_SECONDS_ENV_KEY = 'VELOCITY_WINDOW_SECONDS';
export const VELOCITY_BLOCK_MINUTES_ENV_KEY = 'VELOCITY_BLOCK_MINUTES';

export const DEFAULT_SINGLE_PAYMENT_MIN_EGP = '5.00';
export const DEFAULT_SINGLE_PAYMENT_MAX_EGP = '10000.00';
export const DEFAULT_VELOCITY_MAX_REQUESTS = 5;
export const DEFAULT_VELOCITY_WINDOW_SECONDS = 60;
export const DEFAULT_VELOCITY_BLOCK_MINUTES = 10;

export interface ConfiguredSinglePaymentLimits {
  readonly minAmount: string;
  readonly maxAmount: string;
}

export interface ConfiguredVelocityPolicy {
  readonly maxRequests: number;
  readonly windowSeconds: number;
  readonly blockMinutes: number;
}

export interface ConfiguredFraudPolicy {
  readonly singlePayment: ConfiguredSinglePaymentLimits;
  readonly velocity: ConfiguredVelocityPolicy;
}

function parsePositiveIntegerConfig(
  raw: unknown,
  defaultValue: number,
  key: string,
): number {
  if (raw === undefined || raw === null || raw === '') {
    return defaultValue;
  }

  let parsed: number;
  if (typeof raw === 'number') {
    parsed = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) {
      throw new RangeError(
        `Invalid ${key}: expected a positive integer, received "${raw}"`,
      );
    }
    parsed = Number(trimmed);
  } else {
    throw new RangeError(`Invalid ${key}: expected a positive integer`);
  }

  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new RangeError(`Invalid ${key}: expected a safe positive integer`);
  }

  return parsed;
}

export function validateSinglePaymentLimitsConfig(
  rawMin: unknown,
  rawMax: unknown,
): ConfiguredSinglePaymentLimits {
  const minAmount =
    rawMin === undefined || rawMin === null || rawMin === ''
      ? DEFAULT_SINGLE_PAYMENT_MIN_EGP
      : parseStrictPositiveEgpString(rawMin, SINGLE_PAYMENT_MIN_ENV_KEY);

  const maxAmount =
    rawMax === undefined || rawMax === null || rawMax === ''
      ? DEFAULT_SINGLE_PAYMENT_MAX_EGP
      : parseStrictPositiveEgpString(rawMax, SINGLE_PAYMENT_MAX_ENV_KEY);

  if (compareMoney(minAmount, maxAmount) > 0) {
    throw new RangeError(
      `${SINGLE_PAYMENT_MIN_ENV_KEY} (${minAmount}) must not exceed ${SINGLE_PAYMENT_MAX_ENV_KEY} (${maxAmount})`,
    );
  }

  return Object.freeze({ minAmount, maxAmount });
}

export function validateVelocityPolicyConfig(params: {
  rawMaxRequests?: unknown;
  rawWindowSeconds?: unknown;
  rawBlockMinutes?: unknown;
}): ConfiguredVelocityPolicy {
  return Object.freeze({
    maxRequests: parsePositiveIntegerConfig(
      params.rawMaxRequests,
      DEFAULT_VELOCITY_MAX_REQUESTS,
      VELOCITY_MAX_REQUESTS_ENV_KEY,
    ),
    windowSeconds: parsePositiveIntegerConfig(
      params.rawWindowSeconds,
      DEFAULT_VELOCITY_WINDOW_SECONDS,
      VELOCITY_WINDOW_SECONDS_ENV_KEY,
    ),
    blockMinutes: parsePositiveIntegerConfig(
      params.rawBlockMinutes,
      DEFAULT_VELOCITY_BLOCK_MINUTES,
      VELOCITY_BLOCK_MINUTES_ENV_KEY,
    ),
  });
}

@Injectable()
export class FraudConfigService {
  private readonly policy: ConfiguredFraudPolicy;

  constructor(@Optional() configService?: ConfigService) {
    const read = (key: string): unknown =>
      configService?.get<unknown>(key) ?? process.env[key];

    this.policy = Object.freeze({
      singlePayment: validateSinglePaymentLimitsConfig(
        read(SINGLE_PAYMENT_MIN_ENV_KEY),
        read(SINGLE_PAYMENT_MAX_ENV_KEY),
      ),
      velocity: validateVelocityPolicyConfig({
        rawMaxRequests: read(VELOCITY_MAX_REQUESTS_ENV_KEY),
        rawWindowSeconds: read(VELOCITY_WINDOW_SECONDS_ENV_KEY),
        rawBlockMinutes: read(VELOCITY_BLOCK_MINUTES_ENV_KEY),
      }),
    });
  }

  getSinglePaymentLimits(): ConfiguredSinglePaymentLimits {
    return this.policy.singlePayment;
  }

  getVelocityPolicy(): ConfiguredVelocityPolicy {
    return this.policy.velocity;
  }

  getPolicy(): ConfiguredFraudPolicy {
    return this.policy;
  }
}
