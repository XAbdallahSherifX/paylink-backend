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
import { WalletsController } from '../controllers/wallets.controller.js';
import type {
  AgentCashTopUpResponseDto,
  CardTopUpResponseDto,
  PaginatedWalletHistoryDto,
  WalletBalanceDto,
} from '../dto/wallet.dto.js';
import { WalletsService } from '../services/wallets.service.js';

const JWT_TEST_SECRET = 'test-jwt-secret-must-be-at-least-32-chars!!';
const CUSTOMER_ID = '00000000-0000-4000-8000-000000000201';
const AGENT_ID = '00000000-0000-4000-8000-000000000202';
const SUPPORT_ID = '00000000-0000-4000-8000-000000000203';
const ADMIN_ID = '00000000-0000-4000-8000-000000000204';
const WALLET_ID = '10000000-0000-4000-8000-000000000201';
const TOPUP_ID = '20000000-0000-4000-8000-000000000201';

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
    phoneNumber: '+201000000002',
  });
}

describe('WalletsController', () => {
  describe('Unit delegation tests', () => {
    it('delegates balance, transactions, card top-up, and agent cash top-up to WalletsService', async () => {
      const balanceRes: WalletBalanceDto = {
        walletId: WALLET_ID,
        currency: 'EGP',
        availableBalance: '1250.00',
        heldBalance: '100.00',
      };
      const historyRes: PaginatedWalletHistoryDto = {
        walletId: WALLET_ID,
        currency: 'EGP',
        items: [],
        pagination: {
          page: 1,
          pageSize: 20,
          totalItems: 0,
          totalPages: 0,
          hasNextPage: false,
          hasPreviousPage: false,
        },
      };
      const cardRes: CardTopUpResponseDto = {
        topUpId: TOPUP_ID,
        walletId: WALLET_ID,
        currency: 'EGP',
        sourceType: 'SimulatedCard',
        status: 'Completed',
        amount: '500.00',
        fee: '0.00',
        commission: '0.00',
        cardLast4: '4242',
        referenceCode: 'TOP-CARD-1',
        externalReference: 'SIM-APR-1',
        availableBalance: '500.00',
        heldBalance: '0.00',
        createdAt: '2026-12-16T12:00:00.000Z',
      };
      const cashRes: AgentCashTopUpResponseDto = {
        topUpId: TOPUP_ID,
        walletId: WALLET_ID,
        customerId: CUSTOMER_ID,
        agentId: AGENT_ID,
        currency: 'EGP',
        sourceType: 'AgentCash',
        status: 'Completed',
        amount: '300.00',
        fee: '0.00',
        commission: '0.00',
        referenceCode: 'TOP-CASH-1',
        externalReference: 'AGT-CASH-1',
        availableBalance: '800.00',
        heldBalance: '0.00',
        createdAt: '2026-12-16T12:00:00.000Z',
      };

      const getMyBalanceFn = vi.fn().mockResolvedValue(balanceRes);
      const getMyTransactionsFn = vi.fn().mockResolvedValue(historyRes);
      const topUpByCardFn = vi.fn().mockResolvedValue(cardRes);
      const topUpByAgentCashFn = vi.fn().mockResolvedValue(cashRes);

      const controller = new WalletsController({
        getMyBalance: getMyBalanceFn,
        getMyTransactions: getMyTransactionsFn,
        topUpByCard: topUpByCardFn,
        topUpByAgentCash: topUpByAgentCashFn,
      } as unknown as WalletsService);

      const customerActor: AuthenticatedUser = {
        userId: CUSTOMER_ID,
        role: Role.Customer,
        email: 'customer@paylink.eg',
        phoneNumber: '+201000000001',
      };
      const agentActor: AuthenticatedUser = {
        userId: AGENT_ID,
        role: Role.Agent,
        email: 'agent@paylink.eg',
        phoneNumber: '+201000000002',
      };

      expect(await controller.getMyBalance(customerActor)).toEqual(balanceRes);
      expect(getMyBalanceFn).toHaveBeenCalledWith(CUSTOMER_ID);

      expect(
        await controller.getMyTransactions(customerActor, {
          page: 1,
          pageSize: 20,
        }),
      ).toEqual(historyRes);
      expect(getMyTransactionsFn).toHaveBeenCalledWith(CUSTOMER_ID, {
        page: 1,
        pageSize: 20,
      });

      const cardDto = {
        amount: '500.00',
        cardNumber: '4242424242424242',
        expiryMonth: 12,
        expiryYear: 2028,
        cvv: '123',
      };
      expect(await controller.topUpByCard(customerActor, cardDto)).toEqual(
        cardRes,
      );
      expect(topUpByCardFn).toHaveBeenCalledWith(CUSTOMER_ID, cardDto);

      const cashDto = {
        targetUserId: CUSTOMER_ID,
        amount: '300.00',
      };
      expect(await controller.topUpByAgentCash(agentActor, cashDto)).toEqual(
        cashRes,
      );
      expect(topUpByAgentCashFn).toHaveBeenCalledWith(AGENT_ID, cashDto);
    });
  });

  describe('HTTP pipeline integration (guards, Zod validation, RBAC)', () => {
    let app: INestApplication;
    const getBalanceMock = vi.fn();
    const getTransactionsMock = vi.fn();
    const topUpCardMock = vi.fn();
    const topUpCashMock = vi.fn();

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
        .overrideProvider(WalletsService)
        .useValue({
          getMyBalance: getBalanceMock,
          getMyTransactions: getTransactionsMock,
          topUpByCard: topUpCardMock,
          topUpByAgentCash: topUpCashMock,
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
      getBalanceMock.mockReset();
      getTransactionsMock.mockReset();
      topUpCardMock.mockReset();
      topUpCashMock.mockReset();
    });

    it('GET /wallets/me/balance allows Customer and Agent (200) and rejects unauthenticated (401) or Admin/Support (403)', async () => {
      await request(app.getHttpServer()).get('/wallets/me/balance').expect(401);

      for (const [id, role] of [
        [SUPPORT_ID, Role.Support],
        [ADMIN_ID, Role.Admin],
      ] as const) {
        await request(app.getHttpServer())
          .get('/wallets/me/balance')
          .set('Authorization', `Bearer ${signToken(id, role)}`)
          .expect(403);
      }

      getBalanceMock.mockResolvedValue({
        walletId: WALLET_ID,
        currency: 'EGP',
        availableBalance: '250.00',
        heldBalance: '50.00',
      });

      await request(app.getHttpServer())
        .get('/wallets/me/balance')
        .set('Authorization', `Bearer ${signToken(CUSTOMER_ID, Role.Customer)}`)
        .expect(200);
      expect(getBalanceMock).toHaveBeenCalledWith(CUSTOMER_ID);

      await request(app.getHttpServer())
        .get('/wallets/me/balance')
        .set('Authorization', `Bearer ${signToken(AGENT_ID, Role.Agent)}`)
        .expect(200);
      expect(getBalanceMock).toHaveBeenCalledWith(AGENT_ID);
    });

    it('GET /wallets/me/transactions validates pagination params (400), enforces RBAC (401/403), and applies defaults (200)', async () => {
      await request(app.getHttpServer())
        .get('/wallets/me/transactions')
        .expect(401);

      await request(app.getHttpServer())
        .get('/wallets/me/transactions')
        .set('Authorization', `Bearer ${signToken(ADMIN_ID, Role.Admin)}`)
        .expect(403);

      const customerToken = signToken(CUSTOMER_ID, Role.Customer);

      for (const badQuery of [
        'page=0',
        'page=-1',
        'page=1.5',
        'page=abc',
        'page=99999999999999999999',
        'page=9007199254740992',
        'page=1000001',
        `page=${'9'.repeat(100)}`,
        'pageSize=0',
        'pageSize=-1',
        'pageSize=1.5',
        'pageSize=101',
        'pageSize=99999999999999999999',
        'extra=1',
      ]) {
        await request(app.getHttpServer())
          .get(`/wallets/me/transactions?${badQuery}`)
          .set('Authorization', `Bearer ${customerToken}`)
          .expect(400);
      }
      expect(getTransactionsMock).not.toHaveBeenCalled();

      getTransactionsMock.mockResolvedValue({
        walletId: WALLET_ID,
        currency: 'EGP',
        items: [],
        pagination: {
          page: 1,
          pageSize: 20,
          totalItems: 0,
          totalPages: 0,
          hasNextPage: false,
          hasPreviousPage: false,
        },
      });

      await request(app.getHttpServer())
        .get('/wallets/me/transactions')
        .set('Authorization', `Bearer ${customerToken}`)
        .expect(200);
      expect(getTransactionsMock).toHaveBeenCalledWith(CUSTOMER_ID, {
        page: 1,
        pageSize: 20,
      });

      await request(app.getHttpServer())
        .get('/wallets/me/transactions?page=2&pageSize=50')
        .set('Authorization', `Bearer ${signToken(AGENT_ID, Role.Agent)}`)
        .expect(200);
      expect(getTransactionsMock).toHaveBeenCalledWith(AGENT_ID, {
        page: 2,
        pageSize: 50,
      });

      await request(app.getHttpServer())
        .get('/wallets/me/transactions?page=1000000&pageSize=100')
        .set('Authorization', `Bearer ${customerToken}`)
        .expect(200);
      expect(getTransactionsMock).toHaveBeenCalledWith(CUSTOMER_ID, {
        page: 1_000_000,
        pageSize: 100,
      });
    });

    it('POST /wallets/topup/card enforces Customer-only RBAC (401/403), strict decimal-string Zod validation (400), and delegates (201)', async () => {
      const validBody = {
        amount: '250.5',
        cardNumber: '4242 4242 4242 4242',
        expiryMonth: 12,
        expiryYear: 2028,
        cvv: '123',
      };

      await request(app.getHttpServer())
        .post('/wallets/topup/card')
        .send(validBody)
        .expect(401);

      for (const [id, role] of [
        [AGENT_ID, Role.Agent],
        [SUPPORT_ID, Role.Support],
        [ADMIN_ID, Role.Admin],
      ] as const) {
        await request(app.getHttpServer())
          .post('/wallets/topup/card')
          .set('Authorization', `Bearer ${signToken(id, role)}`)
          .send(validBody)
          .expect(403);
      }

      const customerToken = signToken(CUSTOMER_ID, Role.Customer);

      for (const invalidBody of [
        { ...validBody, amount: 250.5 },
        { ...validBody, amount: '10.555' },
        { ...validBody, amount: '0.00' },
        { ...validBody, amount: '-10.00' },
        { ...validBody, cardNumber: '4242424242424241' },
        { ...validBody, expiryMonth: 13 },
        { ...validBody, cvv: '12' },
        { ...validBody, extra: true },
      ]) {
        await request(app.getHttpServer())
          .post('/wallets/topup/card')
          .set('Authorization', `Bearer ${customerToken}`)
          .send(invalidBody)
          .expect(400);
      }
      expect(topUpCardMock).not.toHaveBeenCalled();

      topUpCardMock.mockResolvedValueOnce({
        topUpId: TOPUP_ID,
        walletId: WALLET_ID,
        currency: 'EGP',
        sourceType: 'SimulatedCard',
        status: 'Completed',
        amount: '250.50',
        fee: '0.00',
        commission: '0.00',
        cardLast4: '4242',
        referenceCode: 'TOP-CARD-1',
        externalReference: 'SIM-APR-1',
        availableBalance: '250.50',
        heldBalance: '0.00',
        createdAt: '2026-12-16T12:00:00.000Z',
      });

      const res = await request(app.getHttpServer())
        .post('/wallets/topup/card')
        .set('Authorization', `Bearer ${customerToken}`)
        .send(validBody)
        .expect(201);

      expect(topUpCardMock).toHaveBeenCalledWith(CUSTOMER_ID, {
        amount: '250.50',
        cardNumber: '4242424242424242',
        expiryMonth: 12,
        expiryYear: 2028,
        cvv: '123',
      });
      expect(res.body.amount).toBe('250.50');
    });

    it('POST /wallets/topup/agent-cash enforces Agent-only RBAC (401/403), strict DTO validation (400), and delegates (201)', async () => {
      const validBody = {
        targetUserId: CUSTOMER_ID,
        amount: '100',
        externalReference: 'AGENT-POS-001',
      };

      await request(app.getHttpServer())
        .post('/wallets/topup/agent-cash')
        .send(validBody)
        .expect(401);

      for (const [id, role] of [
        [CUSTOMER_ID, Role.Customer],
        [SUPPORT_ID, Role.Support],
        [ADMIN_ID, Role.Admin],
      ] as const) {
        await request(app.getHttpServer())
          .post('/wallets/topup/agent-cash')
          .set('Authorization', `Bearer ${signToken(id, role)}`)
          .send(validBody)
          .expect(403);
      }

      const agentToken = signToken(AGENT_ID, Role.Agent);

      for (const invalidBody of [
        { ...validBody, amount: 100 },
        { ...validBody, amount: '0' },
        { ...validBody, targetUserId: 'not-a-uuid' },
        { ...validBody, extra: 'nope' },
      ]) {
        await request(app.getHttpServer())
          .post('/wallets/topup/agent-cash')
          .set('Authorization', `Bearer ${agentToken}`)
          .send(invalidBody)
          .expect(400);
      }
      expect(topUpCashMock).not.toHaveBeenCalled();

      topUpCashMock.mockResolvedValueOnce({
        topUpId: TOPUP_ID,
        walletId: WALLET_ID,
        customerId: CUSTOMER_ID,
        agentId: AGENT_ID,
        currency: 'EGP',
        sourceType: 'AgentCash',
        status: 'Completed',
        amount: '100.00',
        fee: '0.00',
        commission: '0.00',
        referenceCode: 'TOP-CASH-1',
        externalReference: 'AGENT-POS-001',
        availableBalance: '350.50',
        heldBalance: '0.00',
        createdAt: '2026-12-16T12:00:00.000Z',
      });

      const res = await request(app.getHttpServer())
        .post('/wallets/topup/agent-cash')
        .set('Authorization', `Bearer ${agentToken}`)
        .send(validBody)
        .expect(201);

      expect(topUpCashMock).toHaveBeenCalledWith(AGENT_ID, {
        targetUserId: CUSTOMER_ID,
        amount: '100.00',
        externalReference: 'AGENT-POS-001',
      });
      expect(res.body.amount).toBe('100.00');
    });
  });
});
