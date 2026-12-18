import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AQUACO_FIXTURES } from '../../mock-billers/fixtures.js';
import {
  HARD_CASE_IDS,
  createHardCaseHarness,
  type HardCaseHarness,
} from './hard-cases.harness.js';

describe('Hard Case 3 — Biller refusal with error code (AquaCo overpayment)', () => {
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

  it('transitions Failed -> Refunded, releases full hold, emits failure event with customer-safe reason, and logs raw code', async () => {
    const res = await request(harness.app.getHttpServer())
      .post('/payments')
      .set('Authorization', `Bearer ${harness.tokens.customer}`)
      .send({
        billerId: HARD_CASE_IDS.aquaCoBillerId,
        serviceId: HARD_CASE_IDS.aquaCoServiceId,
        customerIdentifier: AQUACO_FIXTURES.ACCOUNT_OVERPAY_XML,
        billAmount: '500.00',
        idempotencyKey: 'hc3-aquaco-refusal-001',
      });

    expect([200, 201, 422]).toContain(res.status);

    const [payment] = [...harness.stores.payments.values()];
    expect(payment).toBeDefined();
    expect(payment.status).toBe('Refunded');
    expect(payment.failureReason).toBeTruthy();

    // Hold released completely back to 1000.00 available, 0.00 held
    const wallet = harness.stores.wallets.get(HARD_CASE_IDS.customerWalletId)!;
    expect(wallet.availableBalance).toBe('1000.00');
    expect(wallet.heldBalance).toBe('0.00');
    expect(harness.spies.releaseHold).toHaveBeenCalledTimes(1);

    // Raw biller error code logged internally on PaymentAttempt
    const attempts = harness.stores.attempts.get(payment.paymentId) ?? [];
    expect(attempts).toHaveLength(1);
    expect(attempts[0].outcome).toBe('Refused');
    expect(attempts[0].errorCode).toBeTruthy();

    // Failure notification event emitted with customer-safe reason
    expect(harness.events.failed).toHaveLength(1);
    expect(harness.events.failed[0].paymentId).toBe(payment.paymentId);
    expect(harness.events.failed[0].failureReason).toBeTruthy();
    expect(harness.events.completed).toHaveLength(0);
  });
});
