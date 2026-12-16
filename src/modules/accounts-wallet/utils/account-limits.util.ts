import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Role } from '../../../common/enums/role.enum.js';
import { compareMoney } from '../../../common/utils/money.util.js';
import type { User } from '../../../database/schema/index.js';
import { parseStrictPositiveEgpString } from '../dto/egp-money.schema.js';

export const DAILY_LIMIT_BASIC_ENV_KEY = 'DAILY_LIMIT_BASIC_EGP';
export const DAILY_LIMIT_VERIFIED_ENV_KEY = 'DAILY_LIMIT_VERIFIED_EGP';

export const DEFAULT_DAILY_LIMIT_BASIC_EGP = '5000.00';
export const DEFAULT_DAILY_LIMIT_VERIFIED_EGP = '30000.00';

export interface ConfiguredDailyLimits {
  readonly basic: string;
  readonly verified: string;
}

export type AccountLimitSubject = Pick<User, 'role' | 'verificationLevel'>;

export function validateDailyLimitsConfig(
  rawBasic: unknown,
  rawVerified: unknown,
): ConfiguredDailyLimits {
  const basic =
    rawBasic === undefined
      ? DEFAULT_DAILY_LIMIT_BASIC_EGP
      : parseStrictPositiveEgpString(rawBasic, DAILY_LIMIT_BASIC_ENV_KEY);

  const verified =
    rawVerified === undefined
      ? DEFAULT_DAILY_LIMIT_VERIFIED_EGP
      : parseStrictPositiveEgpString(rawVerified, DAILY_LIMIT_VERIFIED_ENV_KEY);

  if (compareMoney(basic, verified) > 0) {
    throw new RangeError(
      `${DAILY_LIMIT_BASIC_ENV_KEY} (${basic}) must not exceed ${DAILY_LIMIT_VERIFIED_ENV_KEY} (${verified})`,
    );
  }

  return Object.freeze({ basic, verified });
}

export function resolveDailyPaymentLimit(
  user: AccountLimitSubject,
  limits: ConfiguredDailyLimits,
): string {
  if (user.role === Role.Agent || user.verificationLevel === 'Verified') {
    return limits.verified;
  }
  return limits.basic;
}

@Injectable()
export class AccountLimitsService {
  private readonly limits: ConfiguredDailyLimits;

  constructor(@Optional() configService?: ConfigService) {
    const rawBasic =
      configService?.get<unknown>(DAILY_LIMIT_BASIC_ENV_KEY) ??
      process.env[DAILY_LIMIT_BASIC_ENV_KEY];
    const rawVerified =
      configService?.get<unknown>(DAILY_LIMIT_VERIFIED_ENV_KEY) ??
      process.env[DAILY_LIMIT_VERIFIED_ENV_KEY];

    this.limits = validateDailyLimitsConfig(rawBasic, rawVerified);
  }

  getDailyLimits(): ConfiguredDailyLimits {
    return this.limits;
  }

  getDailyPaymentLimitForUser(user: AccountLimitSubject): string {
    return resolveDailyPaymentLimit(user, this.limits);
  }
}
