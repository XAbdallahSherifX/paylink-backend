import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { computeTopUpNetCallbackSignature } from '../../src/modules/biller-integration/adapters/topupnet/topupnet.hmac.js';
import {
  HARD_CASE_IDS,
  createHardCaseHarness,
  type HardCaseHarness,
} from './hard-cases.harness.js';

describe('Hard Case 6 — Duplicate TopUpNet callback (sequential & concurrent)', () => {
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

  function seedTopUpNetAgentPayment(ref: string): string {
    const paymentId = randomUUID();
    const now = new Date();
    harness.setWalletBalance(HARD_CASE_IDS.agentWalletId, '1797.00', '203.00');
    harness.stores.payments.set(paymentId, {
      paymentId,
      idempotencyKey: `idem-${ref}`,
      paymentReference: ref,
      customerId: HARD_CASE_IDS.agentId,
      agentId: HARD_CASE_IDS.agentId,
      serviceId: HARD_CASE_IDS.topUpNetServiceId,
      customerIdentifier: '+201001234567',
      billAmount: '200.00',
      serviceFee: '3.00',
      totalAmount: '203.00',
      agentCommission: '1.20',
      status: 'SentToBiller',
      failureReason: null,
      retryCount: 0,
      nextRetryAt: null,
      version: 2,
      createdAt: now,
      updatedAt: now,
    });
    return paymentId;
  }

  it('rejects unsigned callback with 401 and handles sequential + concurrent duplicate success callbacks idempotently', async () => {
    const paymentId = seedTopUpNetAgentPayment('PAY-20261218-HC61');
    const body = JSON.stringify({
      paymentReference: 'PAY-20261218-HC61',
      result: 'success',
      billerTransactionId: 'TOP-TXN-HC61',
    });
    const sig = computeTopUpNetCallbackSignature(body, harness.webhookSecret);

    // Unsigned callback -> 401
    await request(harness.app.getHttpServer())
      .post('/callbacks/topupnet')
      .set('Content-Type', 'application/json')
      .send(body)
      .expect(401);

    // Concurrent duplicate callbacks -> both 200 OK, applied exactly once
    const [r1, r2] = await Promise.all([
      request(harness.app.getHttpServer())
        .post('/callbacks/topupnet')
        .set('Content-Type', 'application/json')
        .set('x-topupnet-signature', sig)
        .send(body),
      request(harness.app.getHttpServer())
        .post('/callbacks/topupnet')
        .set('Content-Type', 'application/json')
        .set('x-topupnet-signature', sig)
        .send(body),
    ]);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(
      ([r1.body.status, r2.body.status] as string[]).sort((a, b) =>
        a.localeCompare(b),
      ),
    ).toEqual(['DuplicateIgnored', 'Processed']);

    // Sequential 3rd duplicate -> 200 OK, DuplicateIgnored
    const r3 = await request(harness.app.getHttpServer())
      .post('/callbacks/topupnet')
      .set('Content-Type', 'application/json')
      .set('x-topupnet-signature', sig)
      .send(body)
      .expect(200);
    expect(r3.body.status).toBe('DuplicateIgnored');

    // Single charge, single commission credit, single COMPLETED event
    expect(harness.stores.payments.get(paymentId)!.status).toBe('Completed');
    expect(harness.spies.finalizeCharge).toHaveBeenCalledTimes(1);
    expect(harness.spies.creditCommission).toHaveBeenCalledTimes(1);
    expect(harness.events.completed).toHaveLength(1);

    const agentWallet = harness.stores.wallets.get(HARD_CASE_IDS.agentWalletId)!;
    expect(agentWallet.heldBalance).toBe('0.00');
    expect(agentWallet.availableBalance).toBe('1798.20');
  });
});
