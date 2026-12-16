import {
  AUTHENTICATION_MODULE_OPTIONS,
  type AuthenticationModuleOptions,
  JwtSigner,
} from '@nestjs/authentication';
import {
  type INestApplication,
  StandardSchemaValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import argon2 from 'argon2';
import request from 'supertest';
import { vi } from 'vitest';
import { AppModule } from '../../../app.module.js';
import { Role } from '../../../common/enums/role.enum.js';
import type { User } from '../../../database/schema/index.js';
import { UserRepository } from '../../accounts-wallet/repositories/user.repository.js';

class InMemoryUserRepository {
  private readonly users = new Map<string, User>();

  seed(user: User): void {
    this.users.set(user.userId, user);
  }

  remove(userId: string): void {
    this.users.delete(userId);
  }

  async findById(userId: string): Promise<User | null> {
    return this.users.get(userId) ?? null;
  }

  async findByEmail(email: string): Promise<User | null> {
    const normalized = email.trim().toLowerCase();
    for (const user of this.users.values()) {
      if (user.email.toLowerCase() === normalized) {
        return user;
      }
    }
    return null;
  }

  async findByPhoneNumber(phoneNumber: string): Promise<User | null> {
    const normalized = phoneNumber.trim();
    for (const user of this.users.values()) {
      if (user.phoneNumber === normalized) {
        return user;
      }
    }
    return null;
  }
}

describe('AuthModule HTTP & JWT (e2e)', () => {
  let app: INestApplication;
  let userStore: InMemoryUserRepository;
  let authOptions: AuthenticationModuleOptions;

  const customerId = '00000000-0000-4000-8000-000000000101';
  const agentId = '00000000-0000-4000-8000-000000000102';
  const supportId = '00000000-0000-4000-8000-000000000103';
  const adminId = '00000000-0000-4000-8000-000000000104';
  const blockedCustomerId = '00000000-0000-4000-8000-000000000105';
  const deletableUserId = '00000000-0000-4000-8000-000000000106';

  const customerPassword = 'CustomerSecret!2026';
  const agentPassword = 'AgentSecret!2026';
  const supportPassword = 'SupportSecret!2026';
  const adminPassword = 'AdminSecret!2026';
  const blockedPassword = 'BlockedSecret!2026';
  const deletablePassword = 'DeletableSecret!2026';
  const blockedUntil = new Date('2026-12-16T03:00:00.000Z');

  beforeAll(async () => {
    userStore = new InMemoryUserRepository();
    userStore.seed({
      userId: customerId,
      fullName: 'Nadia Hassan',
      email: 'Nadia.Hassan@PayLink.EG',
      phoneNumber: '+201001234567',
      passwordHash: await argon2.hash(customerPassword),
      role: Role.Customer,
      verificationLevel: 'Basic',
      isBlocked: false,
      blockedUntil: null,
      createdAt: new Date('2026-12-01T10:00:00.000Z'),
    });
    userStore.seed({
      userId: agentId,
      fullName: 'Karim Adel',
      email: 'karim.adel@paylink.eg',
      phoneNumber: '+201112345678',
      passwordHash: await argon2.hash(agentPassword),
      role: Role.Agent,
      verificationLevel: 'Verified',
      isBlocked: false,
      blockedUntil: null,
      createdAt: new Date('2026-12-02T10:00:00.000Z'),
    });
    userStore.seed({
      userId: supportId,
      fullName: 'Mona Salem',
      email: 'mona.salem@paylink.eg',
      phoneNumber: '+201223456789',
      passwordHash: await argon2.hash(supportPassword),
      role: Role.Support,
      verificationLevel: 'Verified',
      isBlocked: false,
      blockedUntil: null,
      createdAt: new Date('2026-12-03T10:00:00.000Z'),
    });
    userStore.seed({
      userId: adminId,
      fullName: 'Tarek Mansour',
      email: 'tarek.mansour@paylink.eg',
      phoneNumber: '+201554321098',
      passwordHash: await argon2.hash(adminPassword),
      role: Role.Admin,
      verificationLevel: 'Verified',
      isBlocked: false,
      blockedUntil: null,
      createdAt: new Date('2026-12-04T10:00:00.000Z'),
    });
    userStore.seed({
      userId: blockedCustomerId,
      fullName: 'Blocked Customer',
      email: 'blocked.customer@paylink.eg',
      phoneNumber: '+201098765432',
      passwordHash: await argon2.hash(blockedPassword),
      role: Role.Customer,
      verificationLevel: 'Verified',
      isBlocked: true,
      blockedUntil,
      createdAt: new Date('2026-12-05T10:00:00.000Z'),
    });
    userStore.seed({
      userId: deletableUserId,
      fullName: 'Temporary User',
      email: 'temp.user@paylink.eg',
      phoneNumber: '+201500001111',
      passwordHash: await argon2.hash(deletablePassword),
      role: Role.Customer,
      verificationLevel: 'Basic',
      isBlocked: false,
      blockedUntil: null,
      createdAt: new Date('2026-12-06T10:00:00.000Z'),
    });

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(UserRepository)
      .useValue(userStore)
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new StandardSchemaValidationPipe());
    app.enableShutdownHooks();
    await app.init();

    authOptions = moduleRef.get<AuthenticationModuleOptions>(
      AUTHENTICATION_MODULE_OPTIONS,
    );
  });

  afterAll(async () => {
    await app.close();
  });

  describe('POST /auth/login', () => {
    it('logs in with valid email and returns signed JWT and sanitized user summary', async () => {
      const res = await request(app.getHttpServer())
        .post('/auth/login')
        .send({
          identifier: 'karim.adel@paylink.eg',
          password: agentPassword,
        })
        .expect(200);

      expect(res.body.accessToken.split('.')).toHaveLength(3);
      expect(res.body.tokenType).toBe('Bearer');
      expect(typeof res.body.expiresIn).toBe('number');
      expect(res.body.user).toEqual({
        userId: agentId,
        fullName: 'Karim Adel',
        email: 'karim.adel@paylink.eg',
        phoneNumber: '+201112345678',
        role: Role.Agent,
        verificationLevel: 'Verified',
        isBlocked: false,
        blockedUntil: null,
        createdAt: '2026-12-02T10:00:00.000Z',
      });
      expect(JSON.stringify(res.body)).not.toContain('passwordHash');
    });

    it('logs in with valid Egyptian mobile phone (+201[0125]XXXXXXXX)', async () => {
      const res = await request(app.getHttpServer())
        .post('/auth/login')
        .send({
          identifier: '  +201554321098  ',
          password: adminPassword,
        })
        .expect(200);

      expect(res.body.accessToken.split('.')).toHaveLength(3);
      expect(res.body.user).toEqual({
        userId: adminId,
        fullName: 'Tarek Mansour',
        email: 'tarek.mansour@paylink.eg',
        phoneNumber: '+201554321098',
        role: Role.Admin,
        verificationLevel: 'Verified',
        isBlocked: false,
        blockedUntil: null,
        createdAt: '2026-12-04T10:00:00.000Z',
      });
      expect(JSON.stringify(res.body)).not.toContain('passwordHash');
    });

    it('supports case-insensitive email login against mixed-case stored emails', async () => {
      const uppercaseRes = await request(app.getHttpServer())
        .post('/auth/login')
        .send({
          identifier: 'NADIA.HASSAN@PAYLINK.EG',
          password: customerPassword,
        })
        .expect(200);

      const paddedLowercaseRes = await request(app.getHttpServer())
        .post('/auth/login')
        .send({
          identifier: '  nadia.hassan@paylink.eg  ',
          password: customerPassword,
        })
        .expect(200);

      expect(uppercaseRes.body.user.userId).toBe(customerId);
      expect(paddedLowercaseRes.body.user.userId).toBe(customerId);
      expect(uppercaseRes.body.user.email).toBe('Nadia.Hassan@PayLink.EG');
    });

    it('returns 401 Unauthorized on wrong password (email or phone) and identical 401 on unknown user', async () => {
      const wrongEmailPasswordRes = await request(app.getHttpServer())
        .post('/auth/login')
        .send({
          identifier: 'nadia.hassan@paylink.eg',
          password: 'WrongPassword!2026',
        })
        .expect(401);

      const wrongPhonePasswordRes = await request(app.getHttpServer())
        .post('/auth/login')
        .send({
          identifier: '+201001234567',
          password: 'WrongPassword!2026',
        })
        .expect(401);

      const unknownEmailRes = await request(app.getHttpServer())
        .post('/auth/login')
        .send({
          identifier: 'nonexistent.user@paylink.eg',
          password: 'AnyPassword!2026',
        })
        .expect(401);

      const unknownPhoneRes = await request(app.getHttpServer())
        .post('/auth/login')
        .send({
          identifier: '+201099999999',
          password: 'AnyPassword!2026',
        })
        .expect(401);

      expect(wrongEmailPasswordRes.body).toEqual(wrongPhonePasswordRes.body);
      expect(wrongEmailPasswordRes.body).toEqual(unknownEmailRes.body);
      expect(wrongEmailPasswordRes.body).toEqual(unknownPhoneRes.body);
      expect(wrongEmailPasswordRes.body.message).toBe('Invalid credentials');
    });

    it('returns 400 Bad Request on invalid identifier or empty password', async () => {
      await request(app.getHttpServer())
        .post('/auth/login')
        .send({ identifier: '01001234567', password: customerPassword })
        .expect(400);

      await request(app.getHttpServer())
        .post('/auth/login')
        .send({ identifier: 'nadia.hassan@paylink.eg', password: '' })
        .expect(400);

      await request(app.getHttpServer())
        .post('/auth/login')
        .send({
          identifier: 'nadia.hassan@paylink.eg',
          password: customerPassword,
          extraField: 'not-allowed',
        })
        .expect(400);
    });
  });

  describe('GET /auth/me', () => {
    it.each([
      {
        label: Role.Customer,
        identifier: 'NADIA.HASSAN@PAYLINK.EG',
        password: customerPassword,
        expectedUserId: customerId,
        expectedRole: Role.Customer,
      },
      {
        label: Role.Agent,
        identifier: '+201112345678',
        password: agentPassword,
        expectedUserId: agentId,
        expectedRole: Role.Agent,
      },
      {
        label: Role.Support,
        identifier: 'mona.salem@paylink.eg',
        password: supportPassword,
        expectedUserId: supportId,
        expectedRole: Role.Support,
      },
      {
        label: Role.Admin,
        identifier: '+201554321098',
        password: adminPassword,
        expectedUserId: adminId,
        expectedRole: Role.Admin,
      },
    ])(
      'returns 200 and full sanitized profile for authenticated $label without passwordHash',
      async ({ identifier, password, expectedUserId, expectedRole }) => {
        const loginRes = await request(app.getHttpServer())
          .post('/auth/login')
          .send({ identifier, password })
          .expect(200);

        const meRes = await request(app.getHttpServer())
          .get('/auth/me')
          .set('Authorization', `Bearer ${loginRes.body.accessToken}`)
          .expect(200);

        expect(meRes.body.userId).toBe(expectedUserId);
        expect(meRes.body.role).toBe(expectedRole);
        expect(meRes.body).toEqual(loginRes.body.user);
        expect(meRes.body.passwordHash).toBeUndefined();
        expect(JSON.stringify(meRes.body)).not.toContain('passwordHash');
      },
    );

    it('returns 200 with normalized effective block status across manual, active velocity, expired velocity, and active states without mutating stored fields', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        // 1. Active velocity block at 02:55Z (blockedUntil is 03:00Z)
        vi.setSystemTime(new Date('2026-12-16T02:55:00.000Z'));

        const loginRes = await request(app.getHttpServer())
          .post('/auth/login')
          .send({
            identifier: 'blocked.customer@paylink.eg',
            password: blockedPassword,
          })
          .expect(200);

        const meRes = await request(app.getHttpServer())
          .get('/auth/me')
          .set('Authorization', `Bearer ${loginRes.body.accessToken}`)
          .expect(200);

        expect(meRes.body).toEqual({
          userId: blockedCustomerId,
          fullName: 'Blocked Customer',
          email: 'blocked.customer@paylink.eg',
          phoneNumber: '+201098765432',
          role: Role.Customer,
          verificationLevel: 'Verified',
          isBlocked: true,
          blockedUntil: blockedUntil.toISOString(),
          createdAt: '2026-12-05T10:00:00.000Z',
        });
        expect(meRes.body.passwordHash).toBeUndefined();

        // 2. Active velocity block when raw DB isBlocked is false -> effective isBlocked=true
        const rawFalseVelocityId = '00000000-0000-4000-8000-000000000107';
        const rawFalseFuture = new Date('2026-12-16T03:05:00.000Z');
        userStore.seed({
          userId: rawFalseVelocityId,
          fullName: 'Velocity Raw False',
          email: 'velocity.raw.false@paylink.eg',
          phoneNumber: '+201098765433',
          passwordHash: await argon2.hash(blockedPassword),
          role: Role.Customer,
          verificationLevel: 'Basic',
          isBlocked: false,
          blockedUntil: rawFalseFuture,
          createdAt: new Date('2026-12-05T10:00:00.000Z'),
        });
        const velLogin = await request(app.getHttpServer())
          .post('/auth/login')
          .send({
            identifier: 'velocity.raw.false@paylink.eg',
            password: blockedPassword,
          })
          .expect(200);
        expect(velLogin.body.user.isBlocked).toBe(true);
        expect(velLogin.body.user.blockedUntil).toBe(
          rawFalseFuture.toISOString(),
        );
        const velMe = await request(app.getHttpServer())
          .get('/auth/me')
          .set('Authorization', `Bearer ${velLogin.body.accessToken}`)
          .expect(200);
        expect(velMe.body.isBlocked).toBe(true);
        expect(velMe.body.blockedUntil).toBe(rawFalseFuture.toISOString());
        expect((await userStore.findById(rawFalseVelocityId))?.isBlocked).toBe(
          false,
        );

        // 3. Manual block (isBlocked=true, blockedUntil=null) -> isBlocked=true, blockedUntil=null
        const manualBlockId = '00000000-0000-4000-8000-000000000108';
        userStore.seed({
          userId: manualBlockId,
          fullName: 'Manual Blocked',
          email: 'manual.blocked@paylink.eg',
          phoneNumber: '+201098765434',
          passwordHash: await argon2.hash(blockedPassword),
          role: Role.Customer,
          verificationLevel: 'Basic',
          isBlocked: true,
          blockedUntil: null,
          createdAt: new Date('2026-12-05T10:00:00.000Z'),
        });
        const manualLogin = await request(app.getHttpServer())
          .post('/auth/login')
          .send({
            identifier: 'manual.blocked@paylink.eg',
            password: blockedPassword,
          })
          .expect(200);
        const manualMe = await request(app.getHttpServer())
          .get('/auth/me')
          .set('Authorization', `Bearer ${manualLogin.body.accessToken}`)
          .expect(200);
        expect(manualMe.body.isBlocked).toBe(true);
        expect(manualMe.body.blockedUntil).toBeNull();

        // 4. Advance clock past blockedUntil (03:01Z) -> expired velocity block normalizes to active (isBlocked=false, blockedUntil=null) while raw record remains intact
        vi.setSystemTime(new Date('2026-12-16T03:01:00.000Z'));
        const expiredLogin = await request(app.getHttpServer())
          .post('/auth/login')
          .send({
            identifier: 'blocked.customer@paylink.eg',
            password: blockedPassword,
          })
          .expect(200);
        expect(expiredLogin.body.user.isBlocked).toBe(false);
        expect(expiredLogin.body.user.blockedUntil).toBeNull();

        const expiredMe = await request(app.getHttpServer())
          .get('/auth/me')
          .set('Authorization', `Bearer ${expiredLogin.body.accessToken}`)
          .expect(200);
        expect(expiredMe.body.isBlocked).toBe(false);
        expect(expiredMe.body.blockedUntil).toBeNull();

        const storedAfterRead = await userStore.findById(blockedCustomerId);
        expect(storedAfterRead?.isBlocked).toBe(true);
        expect(storedAfterRead?.blockedUntil).toEqual(blockedUntil);
      } finally {
        vi.useRealTimers();
      }
    });

    it('returns 401 Unauthorized when Authorization header is missing or non-Bearer', async () => {
      await request(app.getHttpServer()).get('/auth/me').expect(401);

      await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', 'Basic dXNlcjpwYXNz')
        .expect(401);
    });

    it('returns 401 Unauthorized for an expired JWT token', async () => {
      expect(authOptions.accessToken).toBeDefined();
      const accessToken = authOptions.accessToken!;

      const expiredSigner = new JwtSigner({
        key: accessToken.key,
        issuer: accessToken.issuer,
        audience: accessToken.audience,
        ttl: '1m',
        now: () => Date.now() - 5 * 60_000,
      });

      const expiredToken = expiredSigner.sign({
        sub: customerId,
        role: Role.Customer,
        email: 'Nadia.Hassan@PayLink.EG',
        phoneNumber: '+201001234567',
      });

      await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', `Bearer ${expiredToken}`)
        .expect(401);
    });

    it('returns 401 Unauthorized for malformed, tampered, wrong-secret, or wrong-audience/issuer tokens', async () => {
      expect(authOptions.accessToken).toBeDefined();
      const accessToken = authOptions.accessToken!;

      // 1. Malformed token
      await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', 'Bearer not-a-valid-jwt')
        .expect(401);

      // 2. Tampered signature on a real issued JWT
      const loginRes = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ identifier: '+201001234567', password: customerPassword })
        .expect(200);

      const realToken = loginRes.body.accessToken as string;
      const parts = realToken.split('.');
      const sig = parts[2] ?? '';
      const tamperedSig = sig.endsWith('a')
        ? `${sig.slice(0, -1)}b`
        : `${sig.slice(0, -1)}a`;
      const tamperedToken = `${parts[0]}.${parts[1]}.${tamperedSig}`;

      await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', `Bearer ${tamperedToken}`)
        .expect(401);

      // 3. Wrong signing secret
      const wrongSecretToken = new JwtSigner({
        key: 'another-secret-key-at-least-32-bytes!!',
        issuer: accessToken.issuer,
        audience: accessToken.audience,
        ttl: '15m',
      }).sign({ sub: customerId, role: Role.Customer });

      await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', `Bearer ${wrongSecretToken}`)
        .expect(401);

      // 4. Wrong audience
      const wrongAudienceToken = new JwtSigner({
        key: accessToken.key,
        issuer: accessToken.issuer,
        audience: 'wrong-audience',
        ttl: '15m',
      }).sign({ sub: customerId, role: Role.Customer });

      await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', `Bearer ${wrongAudienceToken}`)
        .expect(401);

      // 5. Wrong issuer
      const wrongIssuerToken = new JwtSigner({
        key: accessToken.key,
        issuer: 'wrong-issuer',
        audience: accessToken.audience,
        ttl: '15m',
      }).sign({ sub: customerId, role: Role.Customer });

      await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', `Bearer ${wrongIssuerToken}`)
        .expect(401);
    });

    it('returns 401 Unauthorized when the token subject user was deleted after login', async () => {
      const loginRes = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ identifier: 'temp.user@paylink.eg', password: deletablePassword })
        .expect(200);

      userStore.remove(deletableUserId);

      await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', `Bearer ${loginRes.body.accessToken}`)
        .expect(401);
    });
  });
});
