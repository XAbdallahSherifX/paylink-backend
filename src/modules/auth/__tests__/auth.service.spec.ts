import { AuthenticationModule, TokenService } from '@nestjs/authentication';
import { type ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test } from '@nestjs/testing';
import argon2 from 'argon2';
import { vi } from 'vitest';
import { Role } from '../../../common/enums/role.enum.js';
import type { DrizzleDb } from '../../../database/db.types.js';
import type { User } from '../../../database/schema/index.js';
import { UserRepository } from '../../accounts-wallet/repositories/user.repository.js';
import { AuthModule } from '../auth.module.js';
import {
  AuthService,
  INVALID_CREDENTIALS_MESSAGE,
  toUserProfile,
  type LoginResult,
} from '../auth.service.js';
import { JwtAuthProvider } from '../providers/jwt-auth.provider.js';

function makeUser(overrides: Partial<User> = {}): User {
  return {
    userId: '00000000-0000-4000-8000-000000000001',
    fullName: 'Nadia Hassan',
    phoneNumber: '+201001234567',
    email: 'nadia.hassan@paylink.eg',
    passwordHash:
      '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$RdescudvJCsgt3ub+b+dWRWJTmaaJObG',
    role: Role.Customer,
    verificationLevel: 'Basic',
    isBlocked: false,
    blockedUntil: null,
    createdAt: new Date('2026-12-01T10:00:00.000Z'),
    ...overrides,
  };
}

describe('AuthService.login', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Unit tests with mocked UserRepository and TokenService', () => {
    const createDeps = () => {
      const userRepository = {
        findById: vi.fn(),
        findByEmail: vi.fn(),
        findByPhoneNumber: vi.fn(),
      };
      const tokenService = {
        issue: vi.fn().mockResolvedValue({
          accessToken: 'signed.jwt.token',
          expiresIn: 900,
        }),
      };
      const authService = new AuthService(
        userRepository as unknown as UserRepository,
        tokenService as unknown as TokenService,
      );

      return { authService, userRepository, tokenService };
    };

    it('authenticates via normalized email, verifies password with argon2.verify, and issues JWT via TokenService', async () => {
      const { authService, userRepository, tokenService } = createDeps();
      const password = 'StrongPassword!2026';
      const passwordHash = await argon2.hash(password);
      const user = makeUser({
        email: 'customer@paylink.eg',
        passwordHash,
      });
      userRepository.findByEmail.mockResolvedValue(user);
      const verifySpy = vi.spyOn(argon2, 'verify');

      const result: LoginResult = await authService.login({
        identifier: '  Customer@PayLink.EG  ',
        password,
      });

      expect(userRepository.findByEmail).toHaveBeenCalledTimes(1);
      expect(userRepository.findByEmail).toHaveBeenCalledWith(
        'customer@paylink.eg',
      );
      expect(userRepository.findByPhoneNumber).not.toHaveBeenCalled();

      expect(verifySpy).toHaveBeenCalledTimes(1);
      expect(verifySpy).toHaveBeenCalledWith(passwordHash, password);

      expect(tokenService.issue).toHaveBeenCalledTimes(1);
      expect(tokenService.issue).toHaveBeenCalledWith(user.userId, {
        claims: {
          role: user.role,
          email: user.email,
          phoneNumber: user.phoneNumber,
        },
        method: 'password',
      });

      expect(result).toEqual({
        accessToken: 'signed.jwt.token',
        tokenType: 'Bearer',
        expiresIn: 900,
        user: toUserProfile(user),
      });
      expect('passwordHash' in result).toBe(false);
      expect('passwordHash' in result.user).toBe(false);
    });

    it('authenticates via Egyptian mobile number (+201[0125]XXXXXXXX) and trims whitespace', async () => {
      const { authService, userRepository, tokenService } = createDeps();
      const password = 'MobileLoginPass!99';
      const passwordHash = await argon2.hash(password);
      const user = makeUser({
        phoneNumber: '+201554321098',
        passwordHash,
      });
      userRepository.findByPhoneNumber.mockResolvedValue(user);
      const verifySpy = vi.spyOn(argon2, 'verify');

      const result = await authService.login({
        identifier: '  +201554321098  ',
        password,
      });

      expect(userRepository.findByPhoneNumber).toHaveBeenCalledTimes(1);
      expect(userRepository.findByPhoneNumber).toHaveBeenCalledWith(
        '+201554321098',
      );
      expect(userRepository.findByEmail).not.toHaveBeenCalled();
      expect(verifySpy).toHaveBeenCalledWith(passwordHash, password);
      expect(tokenService.issue).toHaveBeenCalledWith(user.userId, {
        claims: {
          role: user.role,
          email: user.email,
          phoneNumber: user.phoneNumber,
        },
        method: 'password',
      });
      expect(result.accessToken).toBe('signed.jwt.token');
    });

    it.each([Role.Customer, Role.Agent, Role.Support, Role.Admin])(
      'issues access token with %s role claim and user UUID',
      async (role) => {
        const { authService, userRepository, tokenService } = createDeps();
        const password = 'RoleCheckPassword!1';
        const userId = `10000000-0000-4000-8000-00000000000${Object.values(Role).indexOf(role) + 1}`;
        const user = makeUser({
          userId,
          role,
          passwordHash: await argon2.hash(password),
        });
        userRepository.findByEmail.mockResolvedValue(user);

        await authService.login({
          identifier: user.email,
          password,
        });

        expect(tokenService.issue).toHaveBeenCalledWith(userId, {
          claims: {
            role,
            email: user.email,
            phoneNumber: user.phoneNumber,
          },
          method: 'password',
        });
      },
    );

    it('still authenticates blocked accounts so read-only balance/history access remains possible', async () => {
      const { authService, userRepository, tokenService } = createDeps();
      const password = 'BlockedUserPass!123';
      const fixedNow = new Date('2026-12-16T01:55:00.000Z');
      const blockedUntil = new Date('2026-12-16T02:00:00.000Z');
      const user = makeUser({
        isBlocked: true,
        blockedUntil,
        passwordHash: await argon2.hash(password),
      });
      userRepository.findByEmail.mockResolvedValue(user);

      const result = await authService.login(
        {
          identifier: user.email,
          password,
        },
        fixedNow,
      );

      expect(tokenService.issue).toHaveBeenCalledTimes(1);
      expect(result.accessToken).toBe('signed.jwt.token');
      expect(result.user.isBlocked).toBe(true);
      expect(result.user.blockedUntil).toEqual(blockedUntil);
    });

    it('throws generic 401 Unauthorized without user enumeration across unknown email, unknown mobile, and wrong password', async () => {
      const { authService, userRepository, tokenService } = createDeps();
      const correctPassword = 'RealPassword!2026';
      const existingUser = makeUser({
        passwordHash: await argon2.hash(correctPassword),
      });
      const verifySpy = vi.spyOn(argon2, 'verify');

      // 1. Unknown email
      userRepository.findByEmail.mockResolvedValueOnce(null);
      let unknownEmailError: unknown;
      try {
        await authService.login({
          identifier: 'missing@paylink.eg',
          password: correctPassword,
        });
      } catch (error) {
        unknownEmailError = error;
      }

      expect(unknownEmailError).toBeInstanceOf(UnauthorizedException);
      expect(verifySpy).toHaveBeenCalledTimes(1);

      // 2. Unknown mobile
      userRepository.findByPhoneNumber.mockResolvedValueOnce(null);
      let unknownMobileError: unknown;
      try {
        await authService.login({
          identifier: '+201099999999',
          password: correctPassword,
        });
      } catch (error) {
        unknownMobileError = error;
      }

      expect(unknownMobileError).toBeInstanceOf(UnauthorizedException);
      expect(verifySpy).toHaveBeenCalledTimes(2);

      // 3. Existing user with wrong password
      userRepository.findByEmail.mockResolvedValueOnce(existingUser);
      let wrongPasswordError: unknown;
      try {
        await authService.login({
          identifier: existingUser.email,
          password: 'WrongPassword!2026',
        });
      } catch (error) {
        wrongPasswordError = error;
      }

      expect(wrongPasswordError).toBeInstanceOf(UnauthorizedException);
      expect(verifySpy).toHaveBeenCalledTimes(3);
      expect(tokenService.issue).not.toHaveBeenCalled();

      const emailRes = (unknownEmailError as UnauthorizedException).getResponse();
      const mobileRes = (
        unknownMobileError as UnauthorizedException
      ).getResponse();
      const passwordRes = (
        wrongPasswordError as UnauthorizedException
      ).getResponse();

      expect((unknownEmailError as UnauthorizedException).getStatus()).toBe(401);
      expect(emailRes).toEqual(mobileRes);
      expect(emailRes).toEqual(passwordRes);
      expect(JSON.stringify(emailRes)).toContain(INVALID_CREDENTIALS_MESSAGE);
      expect(JSON.stringify(emailRes)).not.toMatch(
        /email|phone|password|found|exist|unknown/i,
      );
    });

    it('handles corrupted passwordHash values gracefully and returns generic 401 Unauthorized', async () => {
      const { authService, userRepository, tokenService } = createDeps();
      const user = makeUser({ passwordHash: 'corrupted-non-phc-hash' });
      userRepository.findByEmail.mockResolvedValue(user);

      await expect(
        authService.login({
          identifier: user.email,
          password: 'AnyPassword!123',
        }),
      ).rejects.toThrow(new UnauthorizedException(INVALID_CREDENTIALS_MESSAGE));

      expect(tokenService.issue).not.toHaveBeenCalled();
    });

    it('rejects unrecognized user roles with generic 401 Unauthorized and never issues a token', async () => {
      const { authService, userRepository, tokenService } = createDeps();
      const password = 'ValidPassword!123';
      const user = makeUser({
        role: 'SuperAdmin' as User['role'],
        passwordHash: await argon2.hash(password),
      });
      userRepository.findByEmail.mockResolvedValue(user);

      await expect(
        authService.login({
          identifier: user.email,
          password,
        }),
      ).rejects.toThrow(new UnauthorizedException(INVALID_CREDENTIALS_MESSAGE));

      expect(tokenService.issue).not.toHaveBeenCalled();
    });
  });

  describe('NestJS DI & cryptographic JWT round-trip integration', () => {
    let authService: AuthService;
    let jwtAuthProvider: JwtAuthProvider;
    const mockUserRepository = {
      findById: vi.fn(),
      findByEmail: vi.fn(),
      findByPhoneNumber: vi.fn(),
    };
    let closeModule: () => Promise<void>;

    beforeAll(async () => {
      const moduleRef = await Test.createTestingModule({
        imports: [
          AuthenticationModule.forRoot({
            accessToken: {
              key: 'test-jwt-secret-must-be-at-least-32-chars!!',
              issuer: 'paylink-api',
              audience: 'paylink-http-client',
              ttl: '15m',
            },
            refreshToken: false,
          }),
          AuthModule,
        ],
      })
        .useMocker((token) => {
          if (token === getDrizzleToken()) {
            return {} as unknown as DrizzleDb;
          }
          return undefined;
        })
        .overrideProvider(UserRepository)
        .useValue(mockUserRepository)
        .compile();

      await moduleRef.init();
      authService = moduleRef.get(AuthService);
      jwtAuthProvider = moduleRef.get(JwtAuthProvider);
      closeModule = () => moduleRef.close();
    });

    afterAll(async () => {
      await closeModule();
    });

    beforeEach(() => {
      mockUserRepository.findById.mockReset();
      mockUserRepository.findByEmail.mockReset();
      mockUserRepository.findByPhoneNumber.mockReset();
    });

    it.each([Role.Customer, Role.Agent, Role.Support, Role.Admin])(
      'issues a real HS256 JWT for %s that JwtAuthProvider verifies into AuthenticatedUser',
      async (role) => {
        const password = 'IntegrationPassword!2026';
        const user = makeUser({
          userId: `20000000-0000-4000-8000-00000000000${Object.values(Role).indexOf(role) + 1}`,
          role,
          email: `${role.toLowerCase()}@paylink.eg`,
          phoneNumber: `+20100000000${Object.values(Role).indexOf(role) + 1}`,
          passwordHash: await argon2.hash(password),
        });
        mockUserRepository.findByPhoneNumber.mockResolvedValueOnce(user);
        mockUserRepository.findById.mockResolvedValueOnce(user);

        const loginResult = await authService.login({
          identifier: user.phoneNumber,
          password,
        });

        expect(loginResult.tokenType).toBe('Bearer');
        expect(loginResult.expiresIn).toBe(900);
        expect(loginResult.accessToken.split('.')).toHaveLength(3);

        const httpContext = {
          getType: () => 'http',
          switchToHttp: () => ({
            getRequest: () => ({
              headers: {
                authorization: `Bearer ${loginResult.accessToken}`,
              },
            }),
          }),
        } as unknown as ExecutionContext;

        const authResult = await jwtAuthProvider.authenticate(httpContext);
        expect(authResult).not.toBeNull();
        expect(authResult?.user).toEqual({
          userId: user.userId,
          role,
          email: user.email,
          phoneNumber: user.phoneNumber,
        });
        expect(authResult?.session?.sub).toBe(user.userId);
        expect(authResult?.session?.role).toBe(role);
        expect(authResult?.session?.iss).toBe('paylink-api');
        expect(authResult?.session?.aud).toBe('paylink-http-client');
        expect(authResult?.session?.passwordHash).toBeUndefined();
      },
    );
  });

  describe('AuthService.getProfile', () => {
    const createDeps = () => {
      const userRepository = {
        findById: vi.fn(),
        findByEmail: vi.fn(),
        findByPhoneNumber: vi.fn(),
      };
      const tokenService = {
        issue: vi.fn(),
      };
      const authService = new AuthService(
        userRepository as unknown as UserRepository,
        tokenService as unknown as TokenService,
      );

      return { authService, userRepository };
    };

    it('returns sanitized UserProfile for an existing user while stripping passwordHash and extra fields', async () => {
      const { authService, userRepository } = createDeps();
      const fixedNow = new Date('2026-12-16T02:55:00.000Z');
      const blockedUntil = new Date('2026-12-16T03:00:00.000Z');
      const user = makeUser({
        verificationLevel: 'Verified',
        isBlocked: true,
        blockedUntil,
      });
      userRepository.findById.mockResolvedValueOnce({
        ...user,
        extraSecret: 'must-not-leak',
      } as unknown as User);

      const profile = await authService.getProfile(user.userId, fixedNow);

      expect(userRepository.findById).toHaveBeenCalledTimes(1);
      expect(userRepository.findById).toHaveBeenCalledWith(user.userId);
      expect(profile).toEqual({
        userId: user.userId,
        fullName: user.fullName,
        email: user.email,
        phoneNumber: user.phoneNumber,
        role: user.role,
        verificationLevel: 'Verified',
        isBlocked: true,
        blockedUntil,
        createdAt: user.createdAt,
      });
      expect('passwordHash' in profile).toBe(false);
      expect('extraSecret' in profile).toBe(false);
    });

    it('normalizes effective block status in toUserProfile, getProfile, and login across all block states without mutating DB', async () => {
      const { authService, userRepository } = createDeps();
      const fixedNow = new Date('2026-12-16T12:00:00.000Z');
      const future = new Date('2026-12-16T12:10:00.000Z');
      const past = new Date('2026-12-16T11:50:00.000Z');

      const manualBlocked = makeUser({ isBlocked: true, blockedUntil: null });
      const activeVelocityRawFalse = makeUser({
        isBlocked: false,
        blockedUntil: future,
      });
      const activeVelocityRawTrue = makeUser({
        isBlocked: true,
        blockedUntil: future,
      });
      const expiredVelocityRawTrue = makeUser({
        isBlocked: true,
        blockedUntil: past,
      });
      const expiredVelocityExact = makeUser({
        isBlocked: true,
        blockedUntil: fixedNow,
      });
      const activeAccount = makeUser({ isBlocked: false, blockedUntil: null });

      expect(toUserProfile(manualBlocked, fixedNow)).toMatchObject({
        isBlocked: true,
        blockedUntil: null,
      });
      expect(toUserProfile(activeVelocityRawFalse, fixedNow)).toMatchObject({
        isBlocked: true,
        blockedUntil: future,
      });
      expect(toUserProfile(activeVelocityRawTrue, fixedNow)).toMatchObject({
        isBlocked: true,
        blockedUntil: future,
      });
      expect(toUserProfile(expiredVelocityRawTrue, fixedNow)).toMatchObject({
        isBlocked: false,
        blockedUntil: null,
      });
      expect(toUserProfile(expiredVelocityExact, fixedNow)).toMatchObject({
        isBlocked: false,
        blockedUntil: null,
      });
      expect(toUserProfile(activeAccount, fixedNow)).toMatchObject({
        isBlocked: false,
        blockedUntil: null,
      });

      userRepository.findById.mockResolvedValueOnce(activeVelocityRawFalse);
      await expect(
        authService.getProfile(activeVelocityRawFalse.userId, fixedNow),
      ).resolves.toMatchObject({
        isBlocked: true,
        blockedUntil: future,
      });

      userRepository.findById.mockResolvedValueOnce(expiredVelocityRawTrue);
      await expect(
        authService.getProfile(expiredVelocityRawTrue.userId, fixedNow),
      ).resolves.toMatchObject({
        isBlocked: false,
        blockedUntil: null,
      });
      expect(expiredVelocityRawTrue.isBlocked).toBe(true);
      expect(expiredVelocityRawTrue.blockedUntil).toEqual(past);
    });

    it('throws UnauthorizedException when the user record does not exist', async () => {
      const { authService, userRepository } = createDeps();
      userRepository.findById.mockResolvedValueOnce(null);

      await expect(
        authService.getProfile('00000000-0000-4000-8000-999999999999'),
      ).rejects.toThrow(UnauthorizedException);
    });
  });
});
