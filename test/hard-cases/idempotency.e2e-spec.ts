import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ELECTROCO_FIXTURES } from '../../mock-billers/fixtures.js';
import {
  HARD_CASE_IDS,
  createHardCaseHarness,
  type HardCaseHarness,
} from './hard-cases.harness.js';

describe('Hard Case 1 — Duplicate payment request (idempotency)', () => {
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

  it('processes duplicate idempotencyKey once with zero duplicate hold, biller call, or notification', async () => {
    const payload = {
      billerId: HARD_CASE_IDS.electroCoBillerId,
      serviceId: HARD_CASE_IDS.electroCoServiceId,
      customerIdentifier: ELECTROCO_FIXTURES.MTR_SUCCESS,
      billAmount: '350.00',
      idempotencyKey: 'hc1-dup-key-001',
    };

    // Smoke check: unauthenticated request -> 401
    await request(harness.app.getHttpServer())
      .post('/payments')
      .send(payload)
      .expect(401);

    const first = await request(harness.app.getHttpServer())
      .post('/payments')
      .set('Authorization', `Bearer ${harness.tokens.customer}`)
      .send(payload)
      .expect(201);

    const second = await request(harness.app.getHttpServer())
      .post('/payments')
      .set('Authorization', `Bearer ${harness.tokens.customer}`)
      .send(payload);

    expect([200, 201]).toContain(second.status);
    expect(second.body.paymentId).toBe(first.body.paymentId);
    expect(second.body.paymentReference).toBe(first.body.paymentReference);
    expect(second.body.status).toBe('Completed');

    // Exactly 1 payment, 1 hold, 1 final charge, 1 biller attempt, 1 notification event
    expect(harness.stores.payments.size).toBe(1);
    expect(harness.spies.placeHold).toHaveBeenCalledTimes(1);
    expect(harness.spies.finalizeCharge).toHaveBeenCalledTimes(1);
    expect(harness.stores.attempts.get(first.body.paymentId)).toHaveLength(1);
    expect(harness.events.completed).toHaveLength(1);

    // Wallet charged exactly once: 1000.00 - 352.50 = 647.50 available, 0.00 held
    const wallet = harness.stores.wallets.get(HARD_CASE_IDS.customerWalletId)!;
    expect(wallet.availableBalance).toBe('647.50');
    expect(wallet.heldBalance).toBe('0.00');
  });
});
