import { Role } from '../../../common/enums/role.enum.js';
import type { User } from '../../../database/schema/index.js';
import {
  registerUserDtoSchema,
  blockUserDtoSchema,
  toSanitizedUserProfile,
  unblockUserDtoSchema,
  uuidParamSchema,
  verifyUserDtoSchema,
} from '../dto/user.dto.js';
import {
  agentCashTopUpDtoSchema,
  cardTopUpDtoSchema,
  MAX_WALLET_HISTORY_PAGE,
  MAX_WALLET_HISTORY_PAGE_SIZE,
  walletTransactionsQuerySchema,
} from '../dto/wallet.dto.js';

describe('Accounts & Wallets Zod DTO Schemas', () => {
  const validUserId = '00000000-0000-4000-8000-000000000001';

  describe('registerUserDtoSchema', () => {
    it('validates registration fields and normalizes email lowercase + trimmed phone/name', () => {
      const parsed = registerUserDtoSchema.safeParse({
        fullName: '  Sara Ahmed  ',
        phoneNumber: '  +201001234567  ',
        email: '  Sara.Ahmed@Example.COM  ',
        password: 'StrongPassword1',
      });

      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data).toEqual({
          fullName: 'Sara Ahmed',
          phoneNumber: '+201001234567',
          email: 'sara.ahmed@example.com',
          password: 'StrongPassword1',
        });
      }
    });

    it.each([
      {
        label: 'blank fullName',
        payload: {
          fullName: '   ',
          phoneNumber: '+201001234567',
          email: 'sara@example.com',
          password: 'StrongPassword1',
        },
      },
      {
        label: 'invalid Egyptian mobile',
        payload: {
          fullName: 'Sara Ahmed',
          phoneNumber: '01001234567',
          email: 'sara@example.com',
          password: 'StrongPassword1',
        },
      },
      {
        label: 'unsupported Egyptian mobile prefix (+2013...)',
        payload: {
          fullName: 'Sara Ahmed',
          phoneNumber: '+201301234567',
          email: 'sara@example.com',
          password: 'StrongPassword1',
        },
      },
      {
        label: 'malformed email',
        payload: {
          fullName: 'Sara Ahmed',
          phoneNumber: '+201001234567',
          email: 'sara-at-example',
          password: 'StrongPassword1',
        },
      },
      {
        label: 'short password (< 8)',
        payload: {
          fullName: 'Sara Ahmed',
          phoneNumber: '+201001234567',
          email: 'sara@example.com',
          password: 'Short1A',
        },
      },
      {
        label: 'password missing uppercase',
        payload: {
          fullName: 'Sara Ahmed',
          phoneNumber: '+201001234567',
          email: 'sara@example.com',
          password: 'lowercase123',
        },
      },
      {
        label: 'password missing lowercase',
        payload: {
          fullName: 'Sara Ahmed',
          phoneNumber: '+201001234567',
          email: 'sara@example.com',
          password: 'UPPERCASE123',
        },
      },
      {
        label: 'password missing digit',
        payload: {
          fullName: 'Sara Ahmed',
          phoneNumber: '+201001234567',
          email: 'sara@example.com',
          password: 'NoDigitsPassword',
        },
      },
      {
        label: 'unexpected role escalation field',
        payload: {
          fullName: 'Sara Ahmed',
          phoneNumber: '+201001234567',
          email: 'sara@example.com',
          password: 'StrongPassword1',
          role: 'Admin',
        },
      },
    ])('rejects invalid registration payload ($label)', ({ payload }) => {
      expect(registerUserDtoSchema.safeParse(payload).success).toBe(false);
    });
  });

  describe('verify/block/unblock schemas & UUID param', () => {
    it('accepts valid UUIDs and mandatory trimmed reasons while rejecting blank or extra fields', () => {
      expect(uuidParamSchema.safeParse(validUserId).success).toBe(true);
      expect(uuidParamSchema.safeParse('not-a-uuid').success).toBe(false);

      for (const schema of [
        verifyUserDtoSchema,
        blockUserDtoSchema,
        unblockUserDtoSchema,
      ]) {
        const ok = schema.safeParse({ reason: '  KYC documents verified  ' });
        expect(ok.success).toBe(true);
        if (ok.success) {
          expect(ok.data.reason).toBe('KYC documents verified');
        }

        expect(schema.safeParse({ reason: '   ' }).success).toBe(false);
        expect(schema.safeParse({}).success).toBe(false);
        expect(
          schema.safeParse({ reason: 'Valid', extraField: true }).success,
        ).toBe(false);
      }
    });
  });

  describe('walletTransactionsQuerySchema', () => {
    it('applies defaults, validates valid bounds including MAX_WALLET_HISTORY_PAGE, and keeps SQL OFFSET within PostgreSQL BIGINT bounds', () => {
      expect(walletTransactionsQuerySchema.parse({})).toEqual({
        page: 1,
        pageSize: 20,
      });
      expect(
        walletTransactionsQuerySchema.parse({ page: '2', pageSize: '50' }),
      ).toEqual({
        page: 2,
        pageSize: 50,
      });
      expect(
        walletTransactionsQuerySchema.parse({ page: 3, pageSize: 100 }),
      ).toEqual({
        page: 3,
        pageSize: 100,
      });

      const maxNumeric = walletTransactionsQuerySchema.parse({
        page: MAX_WALLET_HISTORY_PAGE,
        pageSize: MAX_WALLET_HISTORY_PAGE_SIZE,
      });
      expect(maxNumeric).toEqual({
        page: MAX_WALLET_HISTORY_PAGE,
        pageSize: MAX_WALLET_HISTORY_PAGE_SIZE,
      });

      const maxString = walletTransactionsQuerySchema.parse({
        page: String(MAX_WALLET_HISTORY_PAGE),
        pageSize: String(MAX_WALLET_HISTORY_PAGE_SIZE),
      });
      expect(maxString).toEqual({
        page: MAX_WALLET_HISTORY_PAGE,
        pageSize: MAX_WALLET_HISTORY_PAGE_SIZE,
      });

      const computedOffset = (maxNumeric.page - 1) * maxNumeric.pageSize;
      expect(Number.isSafeInteger(computedOffset)).toBe(true);
      expect(BigInt(computedOffset)).toBeLessThan(9_223_372_036_854_775_807n);
    });

    it.each([
      { page: '99999999999999999999' },
      { page: Number.MAX_SAFE_INTEGER + 1 },
      { page: '9007199254740992' },
      { page: 1e20 },
      { page: Number.POSITIVE_INFINITY },
      { page: Number.NaN },
      { page: '9'.repeat(200) },
      { page: '1.5' },
      { page: 1.5 },
      { page: '-1' },
      { page: -1 },
      { page: '0' },
      { page: 0 },
      { page: '' },
      { page: '01' },
      { page: '1e5' },
      { page: 'abc' },
      { page: MAX_WALLET_HISTORY_PAGE + 1 },
      { page: String(MAX_WALLET_HISTORY_PAGE + 1) },
      { page: Number.MAX_SAFE_INTEGER },
      { pageSize: '0' },
      { pageSize: 0 },
      { pageSize: '-5' },
      { pageSize: -5 },
      { pageSize: '20.5' },
      { pageSize: 20.5 },
      { pageSize: '101' },
      { pageSize: 101 },
      { pageSize: Number.MAX_SAFE_INTEGER + 1 },
      { pageSize: '99999999999999999999' },
      { pageSize: '1'.repeat(200) },
      { pageSize: 'abc' },
      { pageSize: '' },
      { page: 1, extra: '1' },
    ])('rejects invalid transaction query params without clamping %j', (query) => {
      expect(walletTransactionsQuerySchema.safeParse(query).success).toBe(
        false,
      );
    });
  });

  describe('cardTopUpDtoSchema & agentCashTopUpDtoSchema', () => {
    it('accepts valid simulated card top-up with decimal string amount and normalizes card spacing', () => {
      const parsed = cardTopUpDtoSchema.safeParse({
        amount: '500.5',
        cardNumber: '4242 4242-4242 4242',
        expiryMonth: 12,
        expiryYear: 2028,
        cvv: '123',
      });

      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.amount).toBe('500.50');
        expect(parsed.data.cardNumber).toBe('4242424242424242');
      }
    });

    it.each([
      {
        label: 'JSON number amount',
        payload: {
          amount: 500,
          cardNumber: '4242424242424242',
          expiryMonth: 12,
          expiryYear: 2028,
          cvv: '123',
        },
      },
      {
        label: '> 2 decimal places',
        payload: {
          amount: '10.555',
          cardNumber: '4242424242424242',
          expiryMonth: 12,
          expiryYear: 2028,
          cvv: '123',
        },
      },
      {
        label: 'zero amount',
        payload: {
          amount: '0.00',
          cardNumber: '4242424242424242',
          expiryMonth: 12,
          expiryYear: 2028,
          cvv: '123',
        },
      },
      {
        label: 'Luhn-invalid card number',
        payload: {
          amount: '100.00',
          cardNumber: '4242424242424241',
          expiryMonth: 12,
          expiryYear: 2028,
          cvv: '123',
        },
      },
      {
        label: 'invalid CVV',
        payload: {
          amount: '100.00',
          cardNumber: '4242424242424242',
          expiryMonth: 12,
          expiryYear: 2028,
          cvv: '12',
        },
      },
      {
        label: 'unexpected extra field',
        payload: {
          amount: '100.00',
          cardNumber: '4242424242424242',
          expiryMonth: 12,
          expiryYear: 2028,
          cvv: '123',
          fee: '0.00',
        },
      },
    ])('rejects invalid card top-up payload ($label)', ({ payload }) => {
      expect(cardTopUpDtoSchema.safeParse(payload).success).toBe(false);
    });

    it('validates agentCashTopUpDtoSchema strictly', () => {
      const ok = agentCashTopUpDtoSchema.safeParse({
        targetUserId: validUserId,
        amount: '350',
        externalReference: '  TERM-REF-001  ',
      });
      expect(ok.success).toBe(true);
      if (ok.success) {
        expect(ok.data).toEqual({
          targetUserId: validUserId,
          amount: '350.00',
          externalReference: 'TERM-REF-001',
        });
      }

      expect(
        agentCashTopUpDtoSchema.safeParse({
          targetUserId: 'invalid-uuid',
          amount: '350.00',
        }).success,
      ).toBe(false);

      expect(
        agentCashTopUpDtoSchema.safeParse({
          targetUserId: validUserId,
          amount: 350,
        }).success,
      ).toBe(false);

      expect(
        agentCashTopUpDtoSchema.safeParse({
          targetUserId: validUserId,
          amount: '350.00',
          unexpected: true,
        }).success,
      ).toBe(false);
    });
  });

  describe('toSanitizedUserProfile', () => {
    const fixedNow = new Date('2026-12-16T12:00:00.000Z');
    const futureBlockedUntil = new Date('2026-12-16T12:10:00.000Z');
    const pastBlockedUntil = new Date('2026-12-16T11:50:00.000Z');

    function makeUser(overrides: Partial<User> = {}): User {
      return {
        userId: validUserId,
        fullName: 'Nadia Hassan',
        phoneNumber: '+201001234567',
        email: 'nadia.hassan@paylink.eg',
        passwordHash: 'secret-argon2-hash',
        role: Role.Customer,
        verificationLevel: 'Basic',
        isBlocked: false,
        blockedUntil: null,
        createdAt: new Date('2026-12-16T10:00:00.000Z'),
        ...overrides,
      };
    }

    it('strips passwordHash and normalizes effective block status at deterministic now without mutating input', () => {
      const activeUser = makeUser({ isBlocked: false, blockedUntil: null });
      expect(toSanitizedUserProfile(activeUser, fixedNow)).toEqual({
        userId: activeUser.userId,
        fullName: activeUser.fullName,
        email: activeUser.email,
        phoneNumber: activeUser.phoneNumber,
        role: activeUser.role,
        verificationLevel: activeUser.verificationLevel,
        isBlocked: false,
        blockedUntil: null,
        createdAt: activeUser.createdAt,
      });
      expect(
        'passwordHash' in toSanitizedUserProfile(activeUser, fixedNow),
      ).toBe(false);

      const manuallyBlocked = makeUser({ isBlocked: true, blockedUntil: null });
      expect(toSanitizedUserProfile(manuallyBlocked, fixedNow)).toMatchObject({
        isBlocked: true,
        blockedUntil: null,
      });

      const activeVelocityRawFalse = makeUser({
        isBlocked: false,
        blockedUntil: futureBlockedUntil,
      });
      expect(
        toSanitizedUserProfile(activeVelocityRawFalse, fixedNow),
      ).toMatchObject({
        isBlocked: true,
        blockedUntil: futureBlockedUntil,
      });
      expect(activeVelocityRawFalse.isBlocked).toBe(false);

      const expiredVelocityRawTrue = makeUser({
        isBlocked: true,
        blockedUntil: pastBlockedUntil,
      });
      expect(
        toSanitizedUserProfile(expiredVelocityRawTrue, fixedNow),
      ).toMatchObject({
        isBlocked: false,
        blockedUntil: null,
      });
      expect(expiredVelocityRawTrue.isBlocked).toBe(true);
      expect(expiredVelocityRawTrue.blockedUntil).toEqual(pastBlockedUntil);
    });
  });
});
