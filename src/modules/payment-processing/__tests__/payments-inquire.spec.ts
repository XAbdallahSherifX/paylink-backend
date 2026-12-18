import {
  AUTHENTICATION_MODULE_OPTIONS,
  AuthenticationModule,
  JwtSigner,
  type AuthenticationModuleOptions,
} from '@nestjs/authentication';
import { AuthorizationModule } from '@nestjs/authorization';
import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  GatewayTimeoutException,
  NotFoundException,
  ServiceUnavailableException,
  StandardSchemaValidationPipe,
  UnauthorizedException,
  UnprocessableEntityException,
  type INestApplication,
} from '@nestjs/common';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { vi } from 'vitest';
import { Role } from '../../../common/enums/role.enum.js';
import type { DrizzleDb } from '../../../database/db.types.js';
import type { Biller, BillerService } from '../../../database/schema/index.js';
import { getHttpUser } from '../../auth/config/auth.config.js';
import { RolePolicy } from '../../auth/policies/role.policy.js';
import { JwtAuthProvider } from '../../auth/providers/jwt-auth.provider.js';
import type { BillerCatalogService } from '../../biller-catalog/biller-catalog.service.js';
import type { BillerServiceRepository } from '../../biller-catalog/repositories/biller-service.repository.js';
import { BILLER_RESULT_STATUS } from '../../biller-integration/dto/biller-result.dto.js';
import {
  CANONICAL_BILLER_ERROR_CODES,
  CANONICAL_ERROR_MESSAGES,
} from '../../biller-integration/errors/biller-error.types.js';
import {
  BillerAdapterInactiveError,
  BillerAdapterNotFoundError,
  BillerHttpTimeoutError,
  LiveInquiryNotSupportedError,
} from '../../biller-integration/errors/biller-integration.errors.js';
import type { BillerAdapterFactory } from '../../biller-integration/factory/biller-adapter.factory.js';
import type { IBillerAdapter } from '../../biller-integration/interfaces/biller-adapter.interface.js';
import type { FeesService } from '../../fees-commissions/fees.service.js';
import { PaymentsController } from '../controllers/payments.controller.js';
import { PaymentProcessingModule } from '../payment-processing.module.js';
import { PaymentsService } from '../services/payments.service.js';

const BILLER_ID = '00000000-0000-4000-8000-000000000010';
const OTHER_BILLER_ID = '00000000-0000-4000-8000-000000000099';
const SERVICE_ID = '00000000-0000-4000-8000-000000000020';

function makeBiller(overrides: Partial<Biller> = {}): Biller {
  return {
    billerId: BILLER_ID,
    name: 'ElectroCo',
    category: 'Electricity',
    isActive: true,
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    ...overrides,
  };
}

function makeService(overrides: Partial<BillerService> = {}): BillerService {
  return {
    serviceId: SERVICE_ID,
    billerId: BILLER_ID,
    serviceName: 'Electricity bills',
    requiredFieldsSchema: { meterNumber: 'string' },
    isActive: true,
    ...overrides,
  };
}

describe('PaymentsService.inquire (FR-08 Bill Inquiry Preview)', () => {
  const fixedNow = new Date('2026-12-17T12:00:00.000Z');

  let billerCatalogService: {
    getBiller: ReturnType<typeof vi.fn>;
    getServiceLimits: ReturnType<typeof vi.fn>;
  };
  let billerServiceRepository: {
    findById: ReturnType<typeof vi.fn>;
  };
  let billerAdapterFactory: {
    resolve: ReturnType<typeof vi.fn>;
  };
  let feesService: {
    calculateServiceFee: ReturnType<typeof vi.fn>;
  };
  let adapter: {
    billerId: string;
    adapterType: 'REST_JSON';
    inquire: ReturnType<typeof vi.fn>;
    pay: ReturnType<typeof vi.fn>;
    requery: ReturnType<typeof vi.fn>;
  };
  let paymentsService: PaymentsService;

  beforeEach(() => {
    adapter = {
      billerId: BILLER_ID,
      adapterType: 'REST_JSON',
      inquire: vi.fn().mockResolvedValue({
        status: BILLER_RESULT_STATUS.Confirmed,
        customerIdentifier: 'MTR-1001',
        dueAmount: '350.00',
        currency: 'EGP',
      }),
      pay: vi.fn(),
      requery: vi.fn(),
    };

    billerCatalogService = {
      getBiller: vi.fn().mockResolvedValue(makeBiller()),
      getServiceLimits: vi.fn().mockResolvedValue({
        minAmount: '5.00',
        maxAmount: '10000.00',
        supportsLiveInquiry: true,
      }),
    };

    billerServiceRepository = {
      findById: vi.fn().mockResolvedValue(makeService()),
    };

    billerAdapterFactory = {
      resolve: vi.fn().mockResolvedValue(adapter as unknown as IBillerAdapter),
    };

    feesService = {
      calculateServiceFee: vi.fn().mockResolvedValue('2.50'),
    };

    paymentsService = new PaymentsService(
      billerCatalogService as unknown as BillerCatalogService,
      billerServiceRepository as unknown as BillerServiceRepository,
      billerAdapterFactory as unknown as BillerAdapterFactory,
      feesService as unknown as FeesService,
    );
  });

  describe('successful stateless inquiry preview', () => {
    it('computes exact DECIMAL(19, 2) billAmount, serviceFee, and totalAmount without touching wallets', async () => {
      const result = await paymentsService.inquire(
        {
          billerId: BILLER_ID,
          serviceId: SERVICE_ID,
          customerIdentifier: '  MTR-1001  ',
        },
        fixedNow,
      );

      expect(result).toEqual({
        billAmount: '350.00',
        serviceFee: '2.50',
        totalAmount: '352.50',
      });
      expect(Object.keys(result).sort()).toEqual([
        'billAmount',
        'serviceFee',
        'totalAmount',
      ]);

      expect(billerCatalogService.getBiller).toHaveBeenCalledWith(BILLER_ID);
      expect(billerServiceRepository.findById).toHaveBeenCalledWith(SERVICE_ID);
      expect(billerCatalogService.getServiceLimits).toHaveBeenCalledWith(
        SERVICE_ID,
      );
      expect(billerAdapterFactory.resolve).toHaveBeenCalledWith(BILLER_ID);
      expect(adapter.inquire).toHaveBeenCalledWith({
        billerId: BILLER_ID,
        serviceId: SERVICE_ID,
        customerIdentifier: 'MTR-1001',
      });
      expect(feesService.calculateServiceFee).toHaveBeenCalledWith(
        expect.objectContaining({ billerId: BILLER_ID }),
        '350.00',
        fixedNow,
      );
      expect(adapter.pay).not.toHaveBeenCalled();
    });

    it('rejects blocked or deleted accounts with 403/401 before calling biller adapter', async () => {
      const userRepository = {
        findById: vi
          .fn()
          .mockResolvedValueOnce({
            userId: 'user-blocked',
            role: Role.Customer,
            isBlocked: true,
            blockedUntil: null,
          })
          .mockResolvedValueOnce(null),
      };
      const guardedService = new PaymentsService(
        billerCatalogService as unknown as BillerCatalogService,
        billerServiceRepository as unknown as BillerServiceRepository,
        billerAdapterFactory as unknown as BillerAdapterFactory,
        feesService as unknown as FeesService,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        userRepository as never,
      );

      await expect(
        guardedService.inquire(
          {
            billerId: BILLER_ID,
            serviceId: SERVICE_ID,
            customerIdentifier: 'MTR-1001',
          },
          fixedNow,
          { userId: 'user-blocked', role: Role.Customer },
        ),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        guardedService.inquire(
          {
            billerId: BILLER_ID,
            serviceId: SERVICE_ID,
            customerIdentifier: 'MTR-1001',
          },
          fixedNow,
          { userId: 'user-missing', role: Role.Customer },
        ),
      ).rejects.toThrow(UnauthorizedException);

      expect(adapter.inquire).not.toHaveBeenCalled();
    });

    it('returns 0.00 serviceFee and totalAmount equal to billAmount during an active promotion', async () => {
      feesService.calculateServiceFee.mockResolvedValue('0.00');

      const result = await paymentsService.inquire(
        {
          billerId: BILLER_ID,
          serviceId: SERVICE_ID,
          customerIdentifier: 'MTR-1001',
        },
        fixedNow,
      );

      expect(result).toEqual({
        billAmount: '350.00',
        serviceFee: '0.00',
        totalAmount: '350.00',
      });
    });

    it('preserves exact decimal addition without IEEE-754 floating-point drift', async () => {
      adapter.inquire.mockResolvedValue({
        status: BILLER_RESULT_STATUS.Confirmed,
        customerIdentifier: 'MTR-1001',
        dueAmount: '0.10',
        currency: 'EGP',
      });
      feesService.calculateServiceFee.mockResolvedValue('0.20');

      const result = await paymentsService.inquire(
        {
          billerId: BILLER_ID,
          serviceId: SERVICE_ID,
          customerIdentifier: 'MTR-1001',
        },
        fixedNow,
      );

      expect(result).toEqual({
        billAmount: '0.10',
        serviceFee: '0.20',
        totalAmount: '0.30',
      });
    });
  });

  describe('catalog, service, and input validation errors', () => {
    it('rejects malformed DTOs when called directly', async () => {
      await expect(
        paymentsService.inquire(
          {
            billerId: 'not-a-uuid',
            serviceId: SERVICE_ID,
            customerIdentifier: 'MTR-1001',
          },
          fixedNow,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(billerCatalogService.getBiller).not.toHaveBeenCalled();
    });

    it('propagates 404 when biller or service does not exist', async () => {
      billerCatalogService.getBiller.mockRejectedValueOnce(
        new NotFoundException('Biller not found'),
      );
      await expect(
        paymentsService.inquire(
          {
            billerId: BILLER_ID,
            serviceId: SERVICE_ID,
            customerIdentifier: 'MTR-1001',
          },
          fixedNow,
        ),
      ).rejects.toBeInstanceOf(NotFoundException);

      billerServiceRepository.findById.mockResolvedValueOnce(null);
      await expect(
        paymentsService.inquire(
          {
            billerId: BILLER_ID,
            serviceId: SERVICE_ID,
            customerIdentifier: 'MTR-1001',
          },
          fixedNow,
        ),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('rejects when service belongs to a different biller', async () => {
      billerServiceRepository.findById.mockResolvedValue(
        makeService({ billerId: OTHER_BILLER_ID }),
      );

      await expect(
        paymentsService.inquire(
          {
            billerId: BILLER_ID,
            serviceId: SERVICE_ID,
            customerIdentifier: 'MTR-1001',
          },
          fixedNow,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(billerAdapterFactory.resolve).not.toHaveBeenCalled();
    });

    it('rejects disabled billers and disabled services without calling adapters', async () => {
      billerCatalogService.getBiller.mockResolvedValueOnce(
        makeBiller({ isActive: false }),
      );

      await expect(
        paymentsService.inquire(
          {
            billerId: BILLER_ID,
            serviceId: SERVICE_ID,
            customerIdentifier: 'MTR-1001',
          },
          fixedNow,
        ),
      ).rejects.toThrow(/disabled/i);

      billerServiceRepository.findById.mockResolvedValueOnce(
        makeService({ isActive: false }),
      );

      await expect(
        paymentsService.inquire(
          {
            billerId: BILLER_ID,
            serviceId: SERVICE_ID,
            customerIdentifier: 'MTR-1001',
          },
          fixedNow,
        ),
      ).rejects.toThrow(/disabled/i);

      expect(billerAdapterFactory.resolve).not.toHaveBeenCalled();
    });

    it('validates customerIdentifier against service requiredFieldsSchema constraints', async () => {
      billerServiceRepository.findById.mockResolvedValueOnce(
        makeService({ requiredFieldsSchema: {} }),
      );
      await expect(
        paymentsService.inquire(
          {
            billerId: BILLER_ID,
            serviceId: SERVICE_ID,
            customerIdentifier: 'MTR-1001',
          },
          fixedNow,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      billerServiceRepository.findById.mockResolvedValueOnce(
        makeService({
          requiredFieldsSchema: {
            meterNumber: { type: 'string', pattern: '^MTR-\\d{4}$' },
          },
        }),
      );
      await expect(
        paymentsService.inquire(
          {
            billerId: BILLER_ID,
            serviceId: SERVICE_ID,
            customerIdentifier: 'INVALID-REF',
          },
          fixedNow,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      billerServiceRepository.findById.mockResolvedValueOnce(
        makeService({
          requiredFieldsSchema: {
            meterNumber: { type: 'string', pattern: '^MTR-\\d{4}$' },
          },
        }),
      );
      await expect(
        paymentsService.inquire(
          {
            billerId: BILLER_ID,
            serviceId: SERVICE_ID,
            customerIdentifier: 'MTR-1001',
          },
          fixedNow,
        ),
      ).resolves.toEqual({
        billAmount: '350.00',
        serviceFee: '2.50',
        totalAmount: '352.50',
      });
    });

    it('rejects batch-only services when catalog supportsLiveInquiry is false', async () => {
      billerCatalogService.getServiceLimits.mockResolvedValue({
        minAmount: '5.00',
        maxAmount: '10000.00',
        supportsLiveInquiry: false,
      });

      await expect(
        paymentsService.inquire(
          {
            billerId: BILLER_ID,
            serviceId: SERVICE_ID,
            customerIdentifier: '02-23456789',
          },
          fixedNow,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(billerAdapterFactory.resolve).not.toHaveBeenCalled();
    });
  });

  describe('adapter, timeout, and customer-safe error mapping', () => {
    it('maps LiveInquiryNotSupportedError (e.g. NetCoAdapter) to customer-safe 400 BadRequestException', async () => {
      adapter.inquire.mockRejectedValue(
        new LiveInquiryNotSupportedError(BILLER_ID, 'NetCo'),
      );

      let caught: unknown;
      try {
        await paymentsService.inquire(
          {
            billerId: BILLER_ID,
            serviceId: SERVICE_ID,
            customerIdentifier: '02-23456789',
          },
          fixedNow,
        );
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(BadRequestException);
      expect((caught as BadRequestException).message).toMatch(
        /live bill inquiry is not supported/i,
      );
      expect((caught as BadRequestException).message).not.toContain(BILLER_ID);
    });

    it('maps missing or inactive adapters to customer-safe 503 ServiceUnavailableException without leaking adapter IDs', async () => {
      billerAdapterFactory.resolve.mockRejectedValueOnce(
        new BillerAdapterNotFoundError(BILLER_ID),
      );
      let caught: unknown;
      try {
        await paymentsService.inquire(
          {
            billerId: BILLER_ID,
            serviceId: SERVICE_ID,
            customerIdentifier: 'MTR-1001',
          },
          fixedNow,
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ServiceUnavailableException);
      expect((caught as ServiceUnavailableException).message).not.toContain(
        BILLER_ID,
      );

      billerAdapterFactory.resolve.mockRejectedValueOnce(
        new BillerAdapterInactiveError(BILLER_ID, 'secret-adapter-uuid'),
      );
      try {
        await paymentsService.inquire(
          {
            billerId: BILLER_ID,
            serviceId: SERVICE_ID,
            customerIdentifier: 'MTR-1001',
          },
          fixedNow,
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ServiceUnavailableException);
      expect((caught as ServiceUnavailableException).message).not.toContain(
        'secret-adapter-uuid',
      );
    });

    it('maps Refused biller result to 422 with customerSafeReason and hides rawBillerErrorCode', async () => {
      adapter.inquire.mockResolvedValue({
        status: BILLER_RESULT_STATUS.Refused,
        canonicalErrorCode:
          CANONICAL_BILLER_ERROR_CODES.INVALID_CUSTOMER_IDENTIFIER,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[
            CANONICAL_BILLER_ERROR_CODES.INVALID_CUSTOMER_IDENTIFIER
          ],
        rawBillerErrorCode: 'INTERNAL_ELC_METER_404',
      });

      let caught: unknown;
      try {
        await paymentsService.inquire(
          {
            billerId: BILLER_ID,
            serviceId: SERVICE_ID,
            customerIdentifier: 'MTR-0000',
          },
          fixedNow,
        );
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(UnprocessableEntityException);
      const message = (caught as UnprocessableEntityException).message;
      expect(message).toBe(
        CANONICAL_ERROR_MESSAGES[
          CANONICAL_BILLER_ERROR_CODES.INVALID_CUSTOMER_IDENTIFIER
        ],
      );
      expect(message).not.toContain('INTERNAL_ELC_METER_404');
      expect(feesService.calculateServiceFee).not.toHaveBeenCalled();
    });

    it('maps Timeout result and BillerHttpTimeoutError to 504 GatewayTimeoutException', async () => {
      adapter.inquire.mockResolvedValueOnce({
        status: BILLER_RESULT_STATUS.Timeout,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT],
        rawBillerErrorCode: 'ETIMEDOUT',
        elapsedMs: 10_000,
      });

      await expect(
        paymentsService.inquire(
          {
            billerId: BILLER_ID,
            serviceId: SERVICE_ID,
            customerIdentifier: 'MTR-TIMEOUT',
          },
          fixedNow,
        ),
      ).rejects.toBeInstanceOf(GatewayTimeoutException);

      adapter.inquire.mockRejectedValueOnce(
        new BillerHttpTimeoutError(BILLER_ID, 10_000, 10_005),
      );

      await expect(
        paymentsService.inquire(
          {
            billerId: BILLER_ID,
            serviceId: SERVICE_ID,
            customerIdentifier: 'MTR-TIMEOUT',
          },
          fixedNow,
        ),
      ).rejects.toBeInstanceOf(GatewayTimeoutException);
    });

    it('maps TechnicalError and unexpected adapter failures to customer-safe 502 BadGatewayException', async () => {
      adapter.inquire.mockResolvedValueOnce({
        status: BILLER_RESULT_STATUS.TechnicalError,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_UNAVAILABLE,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[
            CANONICAL_BILLER_ERROR_CODES.BILLER_UNAVAILABLE
          ],
        rawBillerErrorCode: 'SOAP_503_STACKTRACE',
        httpStatus: 503,
      });

      let caught: unknown;
      try {
        await paymentsService.inquire(
          {
            billerId: BILLER_ID,
            serviceId: SERVICE_ID,
            customerIdentifier: 'WTR-2001',
          },
          fixedNow,
        );
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(BadGatewayException);
      expect((caught as BadGatewayException).message).not.toContain(
        'SOAP_503_STACKTRACE',
      );

      adapter.inquire.mockRejectedValueOnce(
        new Error('ECONNRESET internal upstream socket'),
      );
      try {
        await paymentsService.inquire(
          {
            billerId: BILLER_ID,
            serviceId: SERVICE_ID,
            customerIdentifier: 'WTR-2001',
          },
          fixedNow,
        );
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(BadGatewayException);
      expect((caught as BadGatewayException).message).not.toContain(
        'ECONNRESET',
      );
    });

    it('propagates missing fee rule configuration errors from FeesService', async () => {
      feesService.calculateServiceFee.mockRejectedValue(
        new UnprocessableEntityException(
          'No fee rule configured for biller ElectroCo',
        ),
      );

      await expect(
        paymentsService.inquire(
          {
            billerId: BILLER_ID,
            serviceId: SERVICE_ID,
            customerIdentifier: 'MTR-1001',
          },
          fixedNow,
        ),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);
    });
  });
});

describe('POST /payments/inquire HTTP & Module Integration', () => {
  let app: INestApplication;
  let customerToken: string;
  let agentToken: string;
  let adminToken: string;
  let supportToken: string;
  const mockPaymentsService = {
    inquire: vi.fn(),
  };
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        AuthenticationModule.forRoot({
          accessToken: {
            key: 'paylink-test-jwt-secret-key-at-least-32-bytes',
            issuer: 'paylink-api',
            audience: 'paylink-http-client',
            ttl: '15m',
          },
          refreshToken: false,
        }),
        AuthorizationModule.forRoot({
          getUser: getHttpUser,
        }),
      ],
      controllers: [PaymentsController],
      providers: [
        JwtAuthProvider,
        RolePolicy,
        {
          provide: PaymentsService,
          useValue: mockPaymentsService,
        },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new StandardSchemaValidationPipe());
    await app.init();

    const accessTokenOptions = moduleRef.get<AuthenticationModuleOptions>(
      AUTHENTICATION_MODULE_OPTIONS,
    ).accessToken!;
    const sign = (role: Role) =>
      new JwtSigner({
        key: accessTokenOptions.key,
        issuer: accessTokenOptions.issuer,
        audience: accessTokenOptions.audience,
        ttl: '15m',
      }).sign({ sub: randomUUID(), role });

    customerToken = sign(Role.Customer);
    agentToken = sign(Role.Agent);
    adminToken = sign(Role.Admin);
    supportToken = sign(Role.Support);
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  beforeEach(() => {
    mockPaymentsService.inquire.mockReset();
  });

  it('enforces 401 without token and 403 for non-Customer/Agent roles', async () => {
    const http = app.getHttpServer();
    const payload = {
      billerId: BILLER_ID,
      serviceId: SERVICE_ID,
      customerIdentifier: 'MTR-1001',
    };

    await request(http).post('/payments/inquire').send(payload).expect(401);
    await request(http)
      .post('/payments/inquire')
      .set(bearer(adminToken))
      .send(payload)
      .expect(403);
    await request(http)
      .post('/payments/inquire')
      .set(bearer(supportToken))
      .send(payload)
      .expect(403);
    expect(mockPaymentsService.inquire).not.toHaveBeenCalled();
  });

  it('validates BillInquiryDto with 400 Bad Request on invalid payloads', async () => {
    const http = app.getHttpServer();

    await request(http)
      .post('/payments/inquire')
      .set(bearer(customerToken))
      .send({
        billerId: 'not-a-uuid',
        serviceId: SERVICE_ID,
        customerIdentifier: '   ',
      })
      .expect(400);

    await request(http)
      .post('/payments/inquire')
      .set(bearer(customerToken))
      .send({
        billerId: BILLER_ID,
        serviceId: SERVICE_ID,
        customerIdentifier: 'MTR-1001',
        extraField: true,
      })
      .expect(400);

    expect(mockPaymentsService.inquire).not.toHaveBeenCalled();
  });

  it('returns 200 OK with { billAmount, serviceFee, totalAmount } for Customer and Agent', async () => {
    mockPaymentsService.inquire.mockResolvedValue({
      billAmount: '350.00',
      serviceFee: '2.50',
      totalAmount: '352.50',
    });

    const http = app.getHttpServer();

    for (const token of [customerToken, agentToken]) {
      const res = await request(http)
        .post('/payments/inquire')
        .set(bearer(token))
        .send({
          billerId: BILLER_ID,
          serviceId: SERVICE_ID,
          customerIdentifier: '  MTR-1001  ',
        })
        .expect(200);

      expect(res.body).toEqual({
        billAmount: '350.00',
        serviceFee: '2.50',
        totalAmount: '352.50',
      });
    }

    expect(mockPaymentsService.inquire).toHaveBeenCalledWith(
      {
        billerId: BILLER_ID,
        serviceId: SERVICE_ID,
        customerIdentifier: 'MTR-1001',
      },
      undefined,
      expect.objectContaining({ role: Role.Agent }),
    );
  });

  it('compiles PaymentProcessingModule with circular BillerIntegrationModule via forwardRef', async () => {
    const mockDb = {} as unknown as DrizzleDb;

    const moduleRef = await Test.createTestingModule({
      imports: [PaymentProcessingModule],
    })
      .useMocker((token) => {
        if (token === getDrizzleToken()) {
          return mockDb;
        }
        return undefined;
      })
      .compile();

    expect(moduleRef.get(PaymentsService)).toBeInstanceOf(PaymentsService);
    expect(moduleRef.get(PaymentsController)).toBeInstanceOf(
      PaymentsController,
    );
  });
});
