import { StandardSchemaValidationPipe, type INestApplication } from '@nestjs/common';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../../app.module.js';
import {
  SWAGGER_BEARER_AUTH_NAME,
  SWAGGER_DOCS_PATH,
  SWAGGER_JSON_PATH,
  SWAGGER_TOPUPNET_HMAC_AUTH_NAME,
  SWAGGER_YAML_PATH,
  setupSwagger,
} from '../setup-swagger.js';

describe('@nestjs/swagger real OpenAPI document & Swagger UI (e2e/integration)', () => {
  let app: INestApplication;
  const dbExecuteMock = vi.fn().mockResolvedValue({ rows: [{ '?column?': 1 }] });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(getDrizzleToken())
      .useValue({
        execute: dbExecuteMock,
        transaction: vi.fn(),
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new StandardSchemaValidationPipe());
    setupSwagger(app);
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('serves real Swagger UI HTML at GET /api/docs', async () => {
    const res = await request(app.getHttpServer())
      .get(`/${SWAGGER_DOCS_PATH}`)
      .expect(200);

    expect(res.headers['content-type']).toContain('text/html');
    expect(res.text).toContain('swagger-ui');
    expect(res.text).toContain('PayLink API');
  });

  it('serves complete OpenAPI JSON with all 34 route operations, security schemes, and Zod-derived schemas at GET /api/docs-json', async () => {
    const res = await request(app.getHttpServer())
      .get(`/${SWAGGER_JSON_PATH}`)
      .expect(200);

    const doc = res.body as {
      openapi: string;
      info: { title: string; version: string };
      components: { securitySchemes: Record<string, unknown> };
      paths: Record<string, Record<string, Record<string, unknown>>>;
    };

    expect(doc.openapi).toMatch(/^3\./);
    expect(doc.info.title).toBe('PayLink Backend API');
    expect(doc.components.securitySchemes).toHaveProperty(
      SWAGGER_BEARER_AUTH_NAME,
    );
    expect(doc.components.securitySchemes).toHaveProperty(
      SWAGGER_TOPUPNET_HMAC_AUTH_NAME,
    );

    const expectedOperations: Array<[string, string]> = [
      ['/', 'get'],
      ['/health', 'get'],
      ['/auth/login', 'post'],
      ['/auth/me', 'get'],
      ['/users/register', 'post'],
      ['/users/{id}/verify', 'patch'],
      ['/users/{id}/block', 'patch'],
      ['/users/{id}/unblock', 'patch'],
      ['/wallets/me/balance', 'get'],
      ['/wallets/me/transactions', 'get'],
      ['/wallets/topup/card', 'post'],
      ['/wallets/topup/agent-cash', 'post'],
      ['/billers', 'get'],
      ['/admin/billers', 'get'],
      ['/admin/billers', 'post'],
      ['/admin/billers/{billerId}', 'patch'],
      ['/admin/billers/{billerId}/disable', 'post'],
      ['/admin/billers/{billerId}/enable', 'post'],
      ['/admin/billers/{billerId}/services', 'post'],
      ['/admin/biller-services/{serviceId}', 'patch'],
      ['/admin/biller-services/{serviceId}/disable', 'post'],
      ['/admin/biller-services/{serviceId}/enable', 'post'],
      ['/admin/billers/{billerId}/fee-rule', 'get'],
      ['/admin/billers/{billerId}/fee-rule', 'put'],
      ['/admin/billers/{billerId}/promotions', 'post'],
      ['/admin/promotions/{promotionId}', 'patch'],
      ['/payments', 'post'],
      ['/payments/inquire', 'post'],
      ['/payments/{id}/refund-requests', 'post'],
      ['/support/payments/{reference}', 'get'],
      ['/support/refund-requests/{id}', 'patch'],
      ['/admin/reports/daily-totals', 'get'],
      ['/callbacks/topupnet', 'post'],
      ['/reconciliation/upload', 'post'],
      ['/reconciliation/reports/{date}', 'get'],
      ['/reconciliation/files/{fileId}/discrepancies', 'get'],
    ];

    for (const [routePath, method] of expectedOperations) {
      expect(
        doc.paths[routePath]?.[method],
        `Missing OpenAPI operation ${method.toUpperCase()} ${routePath}`,
      ).toBeDefined();
    }

    // Verify Zod Standard Schema auto-conversion populated requestBody schemas
    for (const routeWithBody of [
      '/auth/login',
      '/users/register',
      '/payments',
      '/wallets/topup/card',
      '/admin/billers',
      '/admin/billers/{billerId}/promotions',
      '/reconciliation/upload',
      '/callbacks/topupnet',
    ]) {
      const op = doc.paths[routeWithBody]?.post as {
        requestBody?: { content?: { 'application/json'?: { schema?: unknown } } };
      };
      expect(
        op?.requestBody?.content?.['application/json']?.schema,
        `Missing requestBody schema on POST ${routeWithBody}`,
      ).toBeDefined();
    }
  });

  it('serves OpenAPI YAML spec at GET /api/docs-yaml', async () => {
    const res = await request(app.getHttpServer())
      .get(`/${SWAGGER_YAML_PATH}`)
      .expect(200);

    expect(res.text).toContain('openapi:');
    expect(res.text).toContain('PayLink Backend API');
  });

  it('GET /health returns 200 when SELECT 1 succeeds and 503 when DB check fails', async () => {
    dbExecuteMock.mockResolvedValueOnce({ rows: [{ '?column?': 1 }] });
    const okRes = await request(app.getHttpServer()).get('/health').expect(200);
    expect(okRes.body).toMatchObject({ status: 'ok', database: 'up' });

    dbExecuteMock.mockRejectedValueOnce(new Error('DB unreachable'));
    await request(app.getHttpServer()).get('/health').expect(503);
  });
});
