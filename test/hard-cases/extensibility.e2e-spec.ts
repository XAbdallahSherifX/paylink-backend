import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  BILLER_RESULT_STATUS,
  type BillerInquiryInput,
  type BillerInquiryResult,
  type BillerPaymentInput,
  type BillerPaymentResult,
  type BillerRequeryResult,
} from '../../src/modules/biller-integration/dto/biller-result.dto.js';
import type { IBillerAdapter } from '../../src/modules/biller-integration/interfaces/biller-adapter.interface.js';
import {
  HARD_CASE_IDS,
  createHardCaseHarness,
  type HardCaseHarness,
} from './hard-cases.harness.js';

/**
 * Sample new biller adapter ("GasCo") registered purely through
 * `BillerAdapterFactory` + adapter config with zero core module modifications.
 */
class GasCoAdapter implements IBillerAdapter {
  readonly adapterType = 'REST_JSON' as const;

  constructor(readonly billerId: string) {}

  async inquire(input: BillerInquiryInput): Promise<BillerInquiryResult> {
    return {
      status: BILLER_RESULT_STATUS.Confirmed,
      customerIdentifier: input.customerIdentifier,
      customerName: 'GasCo Customer',
      dueAmount: '150.00',
      currency: 'EGP',
    };
  }

  async pay(input: BillerPaymentInput): Promise<BillerPaymentResult> {
    return {
      status: BILLER_RESULT_STATUS.Confirmed,
      paymentReference: input.paymentReference,
      billerTransactionId: `GASCO-${input.paymentReference}`,
      settledAmount: input.billAmount,
      currency: 'EGP',
    };
  }

  async requery(paymentReference: string): Promise<BillerRequeryResult> {
    return {
      status: BILLER_RESULT_STATUS.Confirmed,
      paymentReference,
      billerTransactionId: `GASCO-${paymentReference}`,
    };
  }
}

describe('Hard Case 8 — Adding a new biller (extensibility & Swagger smoke check)', () => {
  let harness: HardCaseHarness;

  beforeAll(async () => {
    harness = await createHardCaseHarness();
  });

  afterAll(async () => {
    await harness.close();
  });

  beforeEach(() => {
    harness.reset();
  });

  it('onboards a brand-new biller strictly via BillerAdapterFactory + config and executes full inquiry & payment through core endpoints', async () => {
    const gasCoBillerId = '00000000-0000-4000-8000-000000001999';
    const gasCoServiceId = '00000000-0000-4000-8000-000000002999';
    const now = new Date();

    // Register new biller catalog data + adapter creator without touching core modules
    harness.stores.billers.set(gasCoBillerId, {
      billerId: gasCoBillerId,
      name: 'GasCo',
      category: 'Electricity',
      isActive: true,
      createdAt: now,
    });
    harness.stores.services.set(gasCoServiceId, {
      serviceId: gasCoServiceId,
      billerId: gasCoBillerId,
      serviceName: 'Natural Gas Bills',
      requiredFieldsSchema: { gasMeter: 'string' },
      isActive: true,
    });
    harness.stores.feeRules.set(gasCoBillerId, {
      ruleId: randomUUID(),
      billerId: gasCoBillerId,
      strategyType: 'FIXED',
      config: { fee: '2.50' },
      updatedAt: now,
    });
    harness.stores.adapters.set(gasCoBillerId, {
      adapterId: randomUUID(),
      billerId: gasCoBillerId,
      adapterType: 'REST_JSON',
      endpointUrl: 'http://gasco.local',
      isActive: true,
      updatedAt: now,
    });

    harness.adapterFactory.registerBillerCodeCreator(
      'GASCO',
      ({ config }) => new GasCoAdapter(config.billerId),
    );

    // 1. Live inquiry through POST /payments/inquire
    const inquireRes = await request(harness.app.getHttpServer())
      .post('/payments/inquire')
      .set('Authorization', `Bearer ${harness.tokens.customer}`)
      .send({
        billerId: gasCoBillerId,
        serviceId: gasCoServiceId,
        customerIdentifier: 'GAS-7001',
      });

    expect(inquireRes.status, JSON.stringify(inquireRes.body)).toBe(200);

    expect(inquireRes.body).toMatchObject({
      billAmount: '150.00',
      serviceFee: '2.50',
      totalAmount: '152.50',
    });

    // 2. Full payment through POST /payments
    const payRes = await request(harness.app.getHttpServer())
      .post('/payments')
      .set('Authorization', `Bearer ${harness.tokens.customer}`)
      .send({
        billerId: gasCoBillerId,
        serviceId: gasCoServiceId,
        customerIdentifier: 'GAS-7001',
        billAmount: '150.00',
        idempotencyKey: 'hc8-gasco-pay-001',
      })
      .expect(201);

    expect(payRes.body.status).toBe('Completed');
    expect(payRes.body.totalAmount).toBe('152.50');
    expect(
      harness.stores.wallets.get(HARD_CASE_IDS.customerWalletId)!
        .availableBalance,
    ).toBe('847.50');

    // 3. OpenAPI Swagger smoke check (>= 20 endpoints exposed)
    const swaggerRes = await request(harness.app.getHttpServer())
      .get('/api/docs-json')
      .expect(200);
    const totalOperations = Object.values(
      swaggerRes.body.paths as Record<string, Record<string, unknown>>,
    ).reduce((acc, methods) => acc + Object.keys(methods).length, 0);
    expect(totalOperations).toBeGreaterThanOrEqual(20);
  });
});
