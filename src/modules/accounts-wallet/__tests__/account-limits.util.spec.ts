import type { ConfigService } from '@nestjs/config';
import { Role } from '../../../common/enums/role.enum.js';
import {
  AccountLimitsService,
  DAILY_LIMIT_BASIC_ENV_KEY,
  DAILY_LIMIT_VERIFIED_ENV_KEY,
  DEFAULT_DAILY_LIMIT_BASIC_EGP,
  DEFAULT_DAILY_LIMIT_VERIFIED_EGP,
  resolveDailyPaymentLimit,
  validateDailyLimitsConfig,
} from '../utils/account-limits.util.js';

describe('account-limits.util & AccountLimitsService', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('defaults to exact Basic 5000.00 EGP and Verified 30000.00 EGP limits', () => {
    delete process.env[DAILY_LIMIT_BASIC_ENV_KEY];
    delete process.env[DAILY_LIMIT_VERIFIED_ENV_KEY];

    const service = new AccountLimitsService();
    expect(service.getDailyLimits()).toEqual({
      basic: DEFAULT_DAILY_LIMIT_BASIC_EGP,
      verified: DEFAULT_DAILY_LIMIT_VERIFIED_EGP,
    });
    expect(service.getDailyLimits()).toEqual({
      basic: '5000.00',
      verified: '30000.00',
    });
  });

  it('resolves daily limits per role and verification level', () => {
    const service = new AccountLimitsService();

    expect(
      service.getDailyPaymentLimitForUser({
        role: Role.Customer,
        verificationLevel: 'Basic',
      }),
    ).toBe('5000.00');

    expect(
      service.getDailyPaymentLimitForUser({
        role: Role.Customer,
        verificationLevel: 'Verified',
      }),
    ).toBe('30000.00');

    expect(
      service.getDailyPaymentLimitForUser({
        role: Role.Agent,
        verificationLevel: 'Basic',
      }),
    ).toBe('30000.00');

    expect(
      service.getDailyPaymentLimitForUser({
        role: Role.Agent,
        verificationLevel: 'Verified',
      }),
    ).toBe('30000.00');
  });

  it('reads and canonicalizes custom valid limits from ConfigService', () => {
    const configService = {
      get: (key: string) => {
        if (key === DAILY_LIMIT_BASIC_ENV_KEY) return '6000';
        if (key === DAILY_LIMIT_VERIFIED_ENV_KEY) return '45000.5';
        return undefined;
      },
    } as unknown as ConfigService;

    const service = new AccountLimitsService(configService);
    expect(service.getDailyLimits()).toEqual({
      basic: '6000.00',
      verified: '45000.50',
    });
    expect(
      resolveDailyPaymentLimit(
        { role: Role.Customer, verificationLevel: 'Basic' },
        service.getDailyLimits(),
      ),
    ).toBe('6000.00');
  });

  it.each([
    ['0', '30000.00'],
    ['-100.00', '30000.00'],
    ['5000.555', '30000.00'],
    ['   ', '30000.00'],
    ['not-a-number', '30000.00'],
    ['5000.00', '0.00'],
    ['5000.00', '-1.00'],
    ['5000.00', '30000.123'],
    ['999999999999999999.00', '999999999999999999.00'],
    ['40000.00', '30000.00'],
  ])(
    'rejects invalid daily limit configuration (%s, %s)',
    (rawBasic, rawVerified) => {
      expect(() => validateDailyLimitsConfig(rawBasic, rawVerified)).toThrow();
    },
  );

  it('fails fast in AccountLimitsService constructor when env config is invalid', () => {
    process.env[DAILY_LIMIT_BASIC_ENV_KEY] = '40000.00';
    process.env[DAILY_LIMIT_VERIFIED_ENV_KEY] = '30000.00';

    expect(() => new AccountLimitsService()).toThrow(/must not exceed/i);
  });
});
