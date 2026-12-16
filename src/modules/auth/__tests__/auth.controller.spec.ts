import { AuthenticationModule, JwtSigner } from '@nestjs/authentication';
import { AuthorizationModule } from '@nestjs/authorization';
import {
  type INestApplication,
  StandardSchemaValidationPipe,
} from '@nestjs/common';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test } from '@nestjs/testing';
import argon2 from 'argon2';
import request from 'supertest';
import { vi } from 'vitest';
import { Role } from '../../../common/enums/role.enum.js';
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';
import type { DrizzleDb } from '../../../database/db.types.js';
import type { User } from '../../../database/schema/index.js';
import { UserRepository } from '../../accounts-wallet/repositories/user.repository.js';
import { AuthController } from '../auth.controller.js';
import { AuthModule } from '../auth.module.js';
import {
  AuthService,
  INVALID_CREDENTIALS_MESSAGE,
  type LoginResult,
  type UserProfile,
} from '../auth.service.js';
import { getHttpUser } from '../config/auth.config.js';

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

describe('AuthController', () => {
  describe('Unit delegation tests', () => {
    it('delegates POST /auth/login to AuthService.login', async () => {
      const expected: LoginResult = {
        accessToken: 'jwt.token.here',
        tokenType: 'Bearer',
        expiresIn: 900,
        user: {
          userId: '00000000-0000-4000-8000-000000000001',
          fullName: 'Nadia Hassan',
          email: 'nadia.hassan@paylink.eg',
          phoneNumber: '+201001234567',
          role: Role.Customer,
          verificationLevel: 'Basic',
          isBlocked: false,
          blockedUntil: null,
          createdAt: new Date('2026-12-01T10:00:00.000Z'),
        },
      };
      const authService = {
        login: vi.fn().mockResolvedValue(expected),
        getProfile: vi.fn(),
      };
      const controller = new AuthController(
        authService as unknown as AuthService,
      );

      const dto = {
        identifier: 'nadia.hassan@paylink.eg',
        password: 'ValidPassword!123',
      };
      const result = await controller.login(dto);

      expect(authService.login).toHaveBeenCalledTimes(1);
      expect(authService.login).toHaveBeenCalledWith(dto);
      expect(result).toEqual(expected);
    });

    it('delegates GET /auth/me to AuthService.getProfile using AuthenticatedUser.userId', async () => {
      const profile: UserProfile = {
        userId: '00000000-0000-4000-8000-000000000099',
        fullName: 'Omar Farouk',
        email: 'omar.farouk@paylink.eg',
        phoneNumber: '+201112345678',
        role: Role.Agent,
        verificationLevel: 'Verified',
        isBlocked: false,
        blockedUntil: null,
        createdAt: new Date('2026-12-02T08:00:00.000Z'),
      };
      const authService = {
        login: vi.fn(),
        getProfile: vi.fn().mockResolvedValue(profile),
      };
      const controller = new AuthController(
        authService as unknown as AuthService,
      );
      const currentUser: AuthenticatedUser = {
        userId: profile.userId,
        role: Role.Agent,
        email: profile.email,
        phoneNumber: profile.phoneNumber,
      };

      const result = await controller.getMe(currentUser);

      expect(authService.getProfile).toHaveBeenCalledTimes(1);
      expect(authService.getProfile).toHaveBeenCalledWith(currentUser.userId);
      expect(result).toEqual(profile);
    });
  });

  describe('HTTP pipeline integration (guards, Zod pipe, JWT, RBAC)', () => {
    let app: INestApplication;
    const mockUserRepository = {
      findById: vi.fn(),
      findByEmail: vi.fn(),
      findByPhoneNumber: vi.fn(),
    };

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
          AuthorizationModule.forRoot({
            getUser: getHttpUser,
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

      app = moduleRef.createNestApplication();
      app.useGlobalPipes(new StandardSchemaValidationPipe());
      await app.init();
    });

    afterAll(async () => {
      await app.close();
    });

    beforeEach(() => {
      mockUserRepository.findById.mockReset();
      mockUserRepository.findByEmail.mockReset();
      mockUserRepository.findByPhoneNumber.mockReset();
    });

    it('POST /auth/login authenticates via case-insensitive email and returns JWT + sanitized user without passwordHash', async () => {
      const password = 'CustomerPassword!2026';
      const user = makeUser({
        email: 'nadia.hassan@paylink.eg',
        passwordHash: await argon2.hash(password),
      });
      mockUserRepository.findByEmail.mockResolvedValueOnce(user);

      const res = await request(app.getHttpServer())
        .post('/auth/login')
        .send({
          identifier: '  Nadia.Hassan@PayLink.EG  ',
          password,
        })
        .expect(200);

      expect(mockUserRepository.findByEmail).toHaveBeenCalledWith(
        'nadia.hassan@paylink.eg',
      );
      expect(res.body).toEqual({
        accessToken: expect.any(String),
        tokenType: 'Bearer',
        expiresIn: 900,
        user: {
          userId: user.userId,
          fullName: user.fullName,
          email: user.email,
          phoneNumber: user.phoneNumber,
          role: user.role,
          verificationLevel: user.verificationLevel,
          isBlocked: false,
          blockedUntil: null,
          createdAt: user.createdAt.toISOString(),
        },
      });
      expect(res.body.user.passwordHash).toBeUndefined();
      expect(JSON.stringify(res.body)).not.toContain('passwordHash');
      expect(JSON.stringify(res.body)).not.toContain(user.passwordHash);
    });

    it('POST /auth/login authenticates via E.164 Egyptian mobile number (+201[0125]XXXXXXXX)', async () => {
      const password = 'AgentPassword!2026';
      const user = makeUser({
        userId: '00000000-0000-4000-8000-000000000002',
        fullName: 'Karim Adel',
        phoneNumber: '+201001234567',
        email: 'karim.adel@paylink.eg',
        role: Role.Agent,
        verificationLevel: 'Verified',
        passwordHash: await argon2.hash(password),
      });
      mockUserRepository.findByPhoneNumber.mockResolvedValueOnce(user);

      const res = await request(app.getHttpServer())
        .post('/auth/login')
        .send({
          identifier: '  +201001234567  ',
          password,
        })
        .expect(200);

      expect(mockUserRepository.findByPhoneNumber).toHaveBeenCalledWith(
        '+201001234567',
      );
      expect(res.body.accessToken).toEqual(expect.any(String));
      expect(res.body.user).toEqual({
        userId: user.userId,
        fullName: user.fullName,
        email: user.email,
        phoneNumber: user.phoneNumber,
        role: Role.Agent,
        verificationLevel: 'Verified',
        isBlocked: false,
        blockedUntil: null,
        createdAt: user.createdAt.toISOString(),
      });
      expect(res.body.user.passwordHash).toBeUndefined();
    });

    it.each([
      { identifier: '01001234567', password: 'ValidPassword!1' },
      { identifier: 'not-an-email', password: 'ValidPassword!1' },
      { identifier: 'user@paylink.eg', password: '' },
      { identifier: 'user@paylink.eg', password: '   ' },
      { identifier: 'user@paylink.eg', password: 'ValidPassword!1', role: 'Admin' },
    ])(
      'POST /auth/login returns 400 Bad Request for invalid DTO payload %j',
      async (invalidBody) => {
        await request(app.getHttpServer())
          .post('/auth/login')
          .send(invalidBody)
          .expect(400);

        expect(mockUserRepository.findByEmail).not.toHaveBeenCalled();
        expect(mockUserRepository.findByPhoneNumber).not.toHaveBeenCalled();
      },
    );

    it('POST /auth/login returns identical generic 401 Unauthorized for unknown user and wrong password', async () => {
      mockUserRepository.findByEmail.mockResolvedValueOnce(null);
      const unknownRes = await request(app.getHttpServer())
        .post('/auth/login')
        .send({
          identifier: 'missing@paylink.eg',
          password: 'SomePassword!123',
        })
        .expect(401);

      const user = makeUser({
        passwordHash: await argon2.hash('CorrectPassword!123'),
      });
      mockUserRepository.findByEmail.mockResolvedValueOnce(user);
      const wrongPasswordRes = await request(app.getHttpServer())
        .post('/auth/login')
        .send({
          identifier: user.email,
          password: 'WrongPassword!123',
        })
        .expect(401);

      expect(unknownRes.body).toEqual(wrongPasswordRes.body);
      expect(unknownRes.body.message).toBe(INVALID_CREDENTIALS_MESSAGE);
    });

    it('GET /auth/me returns 401 Unauthorized without Authorization header or with invalid token', async () => {
      await request(app.getHttpServer()).get('/auth/me').expect(401);

      await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', 'Bearer invalid.jwt.token')
        .expect(401);

      await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', 'Basic dXNlcjpwYXNz')
        .expect(401);

      expect(mockUserRepository.findById).not.toHaveBeenCalled();
    });

    it('GET /auth/me returns 401 Unauthorized for expired, tampered, or wrong-secret JWTs', async () => {
      const expiredSigner = new JwtSigner({
        key: 'test-jwt-secret-must-be-at-least-32-chars!!',
        issuer: 'paylink-api',
        audience: 'paylink-http-client',
        ttl: '1m',
        now: () => Date.now() - 5 * 60_000,
      });
      const expiredToken = expiredSigner.sign({
        sub: '00000000-0000-4000-8000-000000000001',
        role: Role.Customer,
        email: 'nadia.hassan@paylink.eg',
        phoneNumber: '+201001234567',
      });

      await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', `Bearer ${expiredToken}`)
        .expect(401);

      const wrongSecretSigner = new JwtSigner({
        key: 'different-secret-key-at-least-32-chars!!',
        issuer: 'paylink-api',
        audience: 'paylink-http-client',
        ttl: '15m',
      });
      const wrongSecretToken = wrongSecretSigner.sign({
        sub: '00000000-0000-4000-8000-000000000001',
        role: Role.Customer,
      });

      await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', `Bearer ${wrongSecretToken}`)
        .expect(401);

      const password = 'TamperCheckPassword!2026';
      const user = makeUser({ passwordHash: await argon2.hash(password) });
      mockUserRepository.findByEmail.mockResolvedValueOnce(user);

      const loginRes = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ identifier: user.email, password })
        .expect(200);

      const token = loginRes.body.accessToken as string;
      const parts = token.split('.');
      const sig = parts[2] ?? '';
      const tamperedSig = sig.endsWith('a')
        ? `${sig.slice(0, -1)}b`
        : `${sig.slice(0, -1)}a`;
      const tamperedToken = `${parts[0]}.${parts[1]}.${tamperedSig}`;

      await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', `Bearer ${tamperedToken}`)
        .expect(401);

      expect(mockUserRepository.findById).not.toHaveBeenCalled();
    });

    it.each([Role.Customer, Role.Agent, Role.Support, Role.Admin])(
      'GET /auth/me authenticates %s via Bearer JWT and returns sanitized profile without passwordHash',
      async (role) => {
        const password = 'ProfilePassword!2026';
        const user = makeUser({
          userId: `30000000-0000-4000-8000-00000000000${Object.values(Role).indexOf(role) + 1}`,
          fullName: `${role} User`,
          email: `${role.toLowerCase()}@paylink.eg`,
          phoneNumber: `+20120000000${Object.values(Role).indexOf(role) + 1}`,
          role,
          verificationLevel: 'Verified',
          passwordHash: await argon2.hash(password),
        });
        mockUserRepository.findByEmail.mockResolvedValueOnce(user);
        mockUserRepository.findById.mockResolvedValueOnce(user);

        const loginRes = await request(app.getHttpServer())
          .post('/auth/login')
          .send({
            identifier: user.email,
            password,
          })
          .expect(200);

        const meRes = await request(app.getHttpServer())
          .get('/auth/me')
          .set('Authorization', `Bearer ${loginRes.body.accessToken}`)
          .expect(200);

        expect(mockUserRepository.findById).toHaveBeenCalledWith(user.userId);
        expect(meRes.body).toEqual({
          userId: user.userId,
          fullName: user.fullName,
          email: user.email,
          phoneNumber: user.phoneNumber,
          role,
          verificationLevel: 'Verified',
          isBlocked: false,
          blockedUntil: null,
          createdAt: user.createdAt.toISOString(),
        });
        expect(meRes.body.passwordHash).toBeUndefined();
        expect(JSON.stringify(meRes.body)).not.toContain('passwordHash');
        expect(JSON.stringify(meRes.body)).not.toContain(user.passwordHash);
      },
    );

    it('GET /auth/me returns fresh block status (isBlocked & blockedUntil) and strips passwordHash', async () => {
      const password = 'BlockedProfilePass!1';
      const loginUser = makeUser({
        isBlocked: false,
        blockedUntil: null,
        passwordHash: await argon2.hash(password),
      });
      const blockedUntil = new Date('2026-12-16T02:00:00.000Z');
      const freshDbUser = makeUser({
        ...loginUser,
        verificationLevel: 'Verified',
        isBlocked: true,
        blockedUntil,
      });

      mockUserRepository.findByEmail.mockResolvedValueOnce(loginUser);
      mockUserRepository.findById.mockResolvedValueOnce(freshDbUser);

      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date('2026-12-16T01:55:00.000Z'));

        const loginRes = await request(app.getHttpServer())
          .post('/auth/login')
          .send({ identifier: loginUser.email, password })
          .expect(200);

        const meRes = await request(app.getHttpServer())
          .get('/auth/me')
          .set('Authorization', `Bearer ${loginRes.body.accessToken}`)
          .expect(200);

        expect(meRes.body).toEqual({
          userId: freshDbUser.userId,
          fullName: freshDbUser.fullName,
          email: freshDbUser.email,
          phoneNumber: freshDbUser.phoneNumber,
          role: freshDbUser.role,
          verificationLevel: 'Verified',
          isBlocked: true,
          blockedUntil: blockedUntil.toISOString(),
          createdAt: freshDbUser.createdAt.toISOString(),
        });
        expect(meRes.body.passwordHash).toBeUndefined();

        // Active velocity block with raw isBlocked=false returns isBlocked=true
        const activeVelocityRawFalse = makeUser({
          ...loginUser,
          isBlocked: false,
          blockedUntil,
        });
        mockUserRepository.findById.mockResolvedValueOnce(activeVelocityRawFalse);
        const activeVelRes = await request(app.getHttpServer())
          .get('/auth/me')
          .set('Authorization', `Bearer ${loginRes.body.accessToken}`)
          .expect(200);
        expect(activeVelRes.body.isBlocked).toBe(true);
        expect(activeVelRes.body.blockedUntil).toBe(blockedUntil.toISOString());

        // Expired velocity block with raw isBlocked=true normalizes to active (isBlocked=false, blockedUntil=null)
        vi.setSystemTime(new Date('2026-12-16T02:05:00.000Z'));
        mockUserRepository.findById.mockResolvedValueOnce(freshDbUser);
        const expiredVelRes = await request(app.getHttpServer())
          .get('/auth/me')
          .set('Authorization', `Bearer ${loginRes.body.accessToken}`)
          .expect(200);
        expect(expiredVelRes.body.isBlocked).toBe(false);
        expect(expiredVelRes.body.blockedUntil).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('GET /auth/me returns 401 Unauthorized when the authenticated user no longer exists in DB', async () => {
      const password = 'DeletedUserPass!1';
      const user = makeUser({
        passwordHash: await argon2.hash(password),
      });

      mockUserRepository.findByEmail.mockResolvedValueOnce(user);
      mockUserRepository.findById.mockResolvedValueOnce(null);

      const loginRes = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ identifier: user.email, password })
        .expect(200);

      await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', `Bearer ${loginRes.body.accessToken}`)
        .expect(401);
    });
  });
});
