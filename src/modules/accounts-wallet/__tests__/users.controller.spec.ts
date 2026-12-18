import { AuthenticationModule, JwtSigner } from '@nestjs/authentication';
import { AuthorizationModule } from '@nestjs/authorization';
import {
  type INestApplication,
  StandardSchemaValidationPipe,
} from '@nestjs/common';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { vi } from 'vitest';
import { Role } from '../../../common/enums/role.enum.js';
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';
import type { DrizzleDb } from '../../../database/db.types.js';
import type { User } from '../../../database/schema/index.js';
import { AuthModule } from '../../auth/auth.module.js';
import { getHttpUser } from '../../auth/config/auth.config.js';
import { UserRepository } from '../repositories/user.repository.js';
import { UsersController } from '../controllers/users.controller.js';
import type {
  BlockStatusUserResponseDto,
  RegisterUserResponseDto,
  VerifyUserResponseDto,
} from '../dto/user.dto.js';
import { UsersService } from '../services/users.service.js';

const JWT_TEST_SECRET = 'test-jwt-secret-must-be-at-least-32-chars!!';
const TARGET_USER_ID = '00000000-0000-4000-8000-000000000101';
const ADMIN_ID = '00000000-0000-4000-8000-000000000102';
const SUPPORT_ID = '00000000-0000-4000-8000-000000000103';
const CUSTOMER_ID = '00000000-0000-4000-8000-000000000104';
const AGENT_ID = '00000000-0000-4000-8000-000000000105';

const testUsers = new Map<string, User>();

function makeActiveUser(userId: string, role: Role): User {
  return {
    userId,
    fullName: `${role} User`,
    phoneNumber: '+201000000001',
    email: `${role.toLowerCase()}@paylink.eg`,
    passwordHash: 'hashed',
    role,
    verificationLevel: 'Verified',
    isBlocked: false,
    blockedUntil: null,
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
  };
}

function signToken(userId: string, role: Role): string {
  testUsers.set(userId, makeActiveUser(userId, role));
  const signer = new JwtSigner({
    key: JWT_TEST_SECRET,
    issuer: 'paylink-api',
    audience: 'paylink-http-client',
    ttl: '15m',
  });
  return signer.sign({
    sub: userId,
    role,
    email: `${role.toLowerCase()}@paylink.eg`,
    phoneNumber: '+201000000001',
  });
}

describe('UsersController', () => {
  describe('Unit delegation tests', () => {
    it('delegates register, verify, block, and unblock directly to UsersService', async () => {
      const regRes: RegisterUserResponseDto = {
        user: {
          userId: TARGET_USER_ID,
          fullName: 'Nadia Hassan',
          email: 'nadia.hassan@paylink.eg',
          phoneNumber: '+201001234567',
          role: Role.Customer,
          verificationLevel: 'Basic',
          isBlocked: false,
          blockedUntil: null,
          createdAt: new Date('2026-12-16T10:00:00.000Z'),
        },
        wallet: {
          walletId: '10000000-0000-4000-8000-000000000001',
          currency: 'EGP',
          availableBalance: '0.00',
          heldBalance: '0.00',
        },
        dailyPaymentLimit: '5000.00',
      };
      const verifyRes: VerifyUserResponseDto = {
        user: { ...regRes.user, verificationLevel: 'Verified' },
        dailyPaymentLimit: '30000.00',
      };
      const blockRes: BlockStatusUserResponseDto = {
        user: { ...regRes.user, isBlocked: true },
      };
      const unblockRes: BlockStatusUserResponseDto = {
        user: { ...regRes.user, isBlocked: false },
      };

      const registerFn = vi.fn().mockResolvedValue(regRes);
      const upgradeToVerifiedFn = vi.fn().mockResolvedValue(verifyRes);
      const blockAccountFn = vi.fn().mockResolvedValue(blockRes);
      const unblockAccountFn = vi.fn().mockResolvedValue(unblockRes);

      const controller = new UsersController({
        register: registerFn,
        upgradeToVerified: upgradeToVerifiedFn,
        blockAccount: blockAccountFn,
        unblockAccount: unblockAccountFn,
      } as unknown as UsersService);

      const regDto = {
        fullName: 'Nadia Hassan',
        phoneNumber: '+201001234567',
        email: 'nadia.hassan@paylink.eg',
        password: 'ValidPassword1',
      };
      expect(await controller.register(regDto)).toEqual(regRes);
      expect(registerFn).toHaveBeenCalledWith(regDto);

      const adminActor: AuthenticatedUser = {
        userId: ADMIN_ID,
        role: Role.Admin,
        email: 'admin@paylink.eg',
        phoneNumber: '+201000000002',
      };
      expect(
        await controller.verify(
          TARGET_USER_ID,
          { reason: 'KYC passed' },
          adminActor,
        ),
      ).toEqual(verifyRes);
      expect(upgradeToVerifiedFn).toHaveBeenCalledWith(
        ADMIN_ID,
        TARGET_USER_ID,
        'KYC passed',
      );

      const supportActor: AuthenticatedUser = {
        userId: SUPPORT_ID,
        role: Role.Support,
        email: 'support@paylink.eg',
        phoneNumber: '+201000000003',
      };
      expect(
        await controller.block(
          TARGET_USER_ID,
          { reason: 'Fraud investigation' },
          supportActor,
        ),
      ).toEqual(blockRes);
      expect(blockAccountFn).toHaveBeenCalledWith(
        SUPPORT_ID,
        TARGET_USER_ID,
        'Fraud investigation',
      );

      expect(
        await controller.unblock(
          TARGET_USER_ID,
          { reason: 'Investigation cleared' },
          supportActor,
        ),
      ).toEqual(unblockRes);
      expect(unblockAccountFn).toHaveBeenCalledWith(
        SUPPORT_ID,
        TARGET_USER_ID,
        'Investigation cleared',
      );
    });
  });

  describe('HTTP pipeline integration (guards, Zod validation, RBAC)', () => {
    let app: INestApplication;
    const registerMock = vi.fn();
    const upgradeMock = vi.fn();
    const blockMock = vi.fn();
    const unblockMock = vi.fn();

    beforeAll(async () => {
      const moduleRef = await Test.createTestingModule({
        imports: [
          AuthenticationModule.forRoot({
            accessToken: {
              key: JWT_TEST_SECRET,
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
        .useValue({
          findById: vi.fn(async (id: string) => testUsers.get(id) ?? null),
        })
        .overrideProvider(UsersService)
        .useValue({
          register: registerMock,
          upgradeToVerified: upgradeMock,
          blockAccount: blockMock,
          unblockAccount: unblockMock,
        })
        .compile();

      app = moduleRef.createNestApplication();
      app.useGlobalPipes(new StandardSchemaValidationPipe());
      await app.init();
    });

    afterAll(async () => {
      await app.close();
    });

    beforeEach(() => {
      registerMock.mockReset();
      upgradeMock.mockReset();
      blockMock.mockReset();
      unblockMock.mockReset();
    });

    it('POST /users/register is public and returns 201 Created without Authorization header', async () => {
      const expected: RegisterUserResponseDto = {
        user: {
          userId: TARGET_USER_ID,
          fullName: 'Omar Tarek',
          email: 'omar.tarek@paylink.eg',
          phoneNumber: '+201112345678',
          role: Role.Customer,
          verificationLevel: 'Basic',
          isBlocked: false,
          blockedUntil: null,
          createdAt: new Date('2026-12-16T10:00:00.000Z'),
        },
        wallet: {
          walletId: '10000000-0000-4000-8000-000000000010',
          currency: 'EGP',
          availableBalance: '0.00',
          heldBalance: '0.00',
        },
        dailyPaymentLimit: '5000.00',
      };
      registerMock.mockResolvedValueOnce(expected);

      const res = await request(app.getHttpServer())
        .post('/users/register')
        .send({
          fullName: '  Omar Tarek  ',
          phoneNumber: '+201112345678',
          email: '  Omar.Tarek@PayLink.EG ',
          password: 'ValidPassword1',
        })
        .expect(201);

      expect(registerMock).toHaveBeenCalledWith({
        fullName: 'Omar Tarek',
        phoneNumber: '+201112345678',
        email: 'omar.tarek@paylink.eg',
        password: 'ValidPassword1',
      });
      expect(res.body.dailyPaymentLimit).toBe('5000.00');
      expect(JSON.stringify(res.body)).not.toContain('passwordHash');
    });

    it.each([
      {
        fullName: '   ',
        phoneNumber: '+201001234567',
        email: 'valid@paylink.eg',
        password: 'ValidPassword1',
      },
      {
        fullName: 'Omar Tarek',
        phoneNumber: '01001234567',
        email: 'valid@paylink.eg',
        password: 'ValidPassword1',
      },
      {
        fullName: 'Omar Tarek',
        phoneNumber: '+201001234567',
        email: 'invalid-email',
        password: 'ValidPassword1',
      },
      {
        fullName: 'Omar Tarek',
        phoneNumber: '+201001234567',
        email: 'valid@paylink.eg',
        password: 'Short1A',
      },
      {
        fullName: 'Omar Tarek',
        phoneNumber: '+201001234567',
        email: 'valid@paylink.eg',
        password: 'lowercase123',
      },
      {
        fullName: 'Omar Tarek',
        phoneNumber: '+201001234567',
        email: 'valid@paylink.eg',
        password: 'NoDigitsPassword',
      },
      {
        fullName: 'Omar Tarek',
        phoneNumber: '+201001234567',
        email: 'valid@paylink.eg',
        password: 'ValidPassword1',
        role: 'Admin',
      },
    ])(
      'POST /users/register returns 400 Bad Request for invalid payload %j',
      async (invalidBody) => {
        await request(app.getHttpServer())
          .post('/users/register')
          .send(invalidBody)
          .expect(400);

        expect(registerMock).not.toHaveBeenCalled();
      },
    );

    it('PATCH /users/:id/verify enforces Admin RBAC (401/403), validates UUID + reason (400), and delegates (200)', async () => {
      await request(app.getHttpServer())
        .patch(`/users/${TARGET_USER_ID}/verify`)
        .send({ reason: 'KYC approved' })
        .expect(401);

      for (const [id, role] of [
        [CUSTOMER_ID, Role.Customer],
        [AGENT_ID, Role.Agent],
        [SUPPORT_ID, Role.Support],
      ] as const) {
        await request(app.getHttpServer())
          .patch(`/users/${TARGET_USER_ID}/verify`)
          .set('Authorization', `Bearer ${signToken(id, role)}`)
          .send({ reason: 'KYC approved' })
          .expect(403);
      }

      const adminToken = signToken(ADMIN_ID, Role.Admin);

      await request(app.getHttpServer())
        .patch('/users/not-a-uuid/verify')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'KYC approved' })
        .expect(400);

      await request(app.getHttpServer())
        .patch(`/users/${TARGET_USER_ID}/verify`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: '   ' })
        .expect(400);

      await request(app.getHttpServer())
        .patch(`/users/${TARGET_USER_ID}/verify`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'KYC approved', extraField: true })
        .expect(400);

      expect(upgradeMock).not.toHaveBeenCalled();

      upgradeMock.mockResolvedValueOnce({
        user: {
          userId: TARGET_USER_ID,
          fullName: 'Omar Tarek',
          email: 'omar.tarek@paylink.eg',
          phoneNumber: '+201112345678',
          role: Role.Customer,
          verificationLevel: 'Verified',
          isBlocked: false,
          blockedUntil: null,
          createdAt: new Date('2026-12-16T10:00:00.000Z'),
        },
        dailyPaymentLimit: '30000.00',
      });

      const res = await request(app.getHttpServer())
        .patch(`/users/${TARGET_USER_ID}/verify`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'National ID verified' })
        .expect(200);

      expect(upgradeMock).toHaveBeenCalledWith(
        ADMIN_ID,
        TARGET_USER_ID,
        'National ID verified',
      );
      expect(res.body.dailyPaymentLimit).toBe('30000.00');
    });

    it('PATCH /users/:id/block and /unblock enforce Support RBAC (401/403), validate input (400), and delegate (200)', async () => {
      for (const action of ['block', 'unblock'] as const) {
        await request(app.getHttpServer())
          .patch(`/users/${TARGET_USER_ID}/${action}`)
          .send({ reason: 'Support action' })
          .expect(401);

        for (const [id, role] of [
          [CUSTOMER_ID, Role.Customer],
          [AGENT_ID, Role.Agent],
          [ADMIN_ID, Role.Admin],
        ] as const) {
          await request(app.getHttpServer())
            .patch(`/users/${TARGET_USER_ID}/${action}`)
            .set('Authorization', `Bearer ${signToken(id, role)}`)
            .send({ reason: 'Support action' })
            .expect(403);
        }

        const supportToken = signToken(SUPPORT_ID, Role.Support);

        await request(app.getHttpServer())
          .patch(`/users/bad-uuid/${action}`)
          .set('Authorization', `Bearer ${supportToken}`)
          .send({ reason: 'Support action' })
          .expect(400);

        await request(app.getHttpServer())
          .patch(`/users/${TARGET_USER_ID}/${action}`)
          .set('Authorization', `Bearer ${supportToken}`)
          .send({})
          .expect(400);
      }

      const supportToken = signToken(SUPPORT_ID, Role.Support);
      blockMock.mockResolvedValueOnce({
        user: {
          userId: TARGET_USER_ID,
          fullName: 'Omar Tarek',
          email: 'omar.tarek@paylink.eg',
          phoneNumber: '+201112345678',
          role: Role.Customer,
          verificationLevel: 'Basic',
          isBlocked: true,
          blockedUntil: null,
          createdAt: new Date('2026-12-16T10:00:00.000Z'),
        },
      });
      unblockMock.mockResolvedValueOnce({
        user: {
          userId: TARGET_USER_ID,
          fullName: 'Omar Tarek',
          email: 'omar.tarek@paylink.eg',
          phoneNumber: '+201112345678',
          role: Role.Customer,
          verificationLevel: 'Basic',
          isBlocked: false,
          blockedUntil: null,
          createdAt: new Date('2026-12-16T10:00:00.000Z'),
        },
      });

      await request(app.getHttpServer())
        .patch(`/users/${TARGET_USER_ID}/block`)
        .set('Authorization', `Bearer ${supportToken}`)
        .send({ reason: 'Chargeback alert' })
        .expect(200);
      expect(blockMock).toHaveBeenCalledWith(
        SUPPORT_ID,
        TARGET_USER_ID,
        'Chargeback alert',
      );

      await request(app.getHttpServer())
        .patch(`/users/${TARGET_USER_ID}/unblock`)
        .set('Authorization', `Bearer ${supportToken}`)
        .send({ reason: 'Alert cleared' })
        .expect(200);
      expect(unblockMock).toHaveBeenCalledWith(
        SUPPORT_ID,
        TARGET_USER_ID,
        'Alert cleared',
      );
    });
  });
});
