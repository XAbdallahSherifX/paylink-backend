import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ELECTROCO_FIXTURES } from '../../mock-billers/fixtures.js';
import {
  HARD_CASE_IDS,
  createHardCaseHarness,
  type HardCaseHarness,
} from './hard-cases.harness.js';

describe('Hard Case 2 — Live biller timeout', () => {
  let harness: HardCaseHarness;

  beforeAll(async () => {
    // 250ms client timeout vs 1500ms ElectroCo MTR-TIMEOUT delay simulates >10s live timeout cleanly
    harness = await createHardCaseHarness({
      billerTimeoutMs: 250,
      mockTimeoutDelayMs: 1_500,
    });
  });

  afterAll(async () => {
    await harness.close();
  });

  beforeEach(() => {
    harness.reset();
  });

  it('transitions to Unknown, keeps funds locked in heldBalance (zero auto-refund), and schedules retry', async () => {
    const res = await request(harness.app.getHttpServer())
      .post('/payments')
      .set('Authorization', `Bearer ${harness.tokens.customer}`)
      .send({
        billerId: HARD_CASE_IDS.electroCoBillerId,
        serviceId: HARD_CASE_IDS.electroCoServiceId,
        customerIdentifier: ELECTROCO_FIXTURES.MTR_TIMEOUT,
        billAmount: '350.00',
        idempotencyKey: 'hc2-timeout-001',
      });

    expect([200, 201, 202]).toContain(res.status);
    expect(res.body.status).toBe('Unknown');

    const stored = harness.stores.payments.get(res.body.paymentId)!;
    expect(stored.status).toBe('Unknown');
    expect(stored.nextRetryAt).not.toBeNull();

    // Funds strictly held (zero auto-refund, zero finalize)
    const wallet = harness.stores.wallets.get(HARD_CASE_IDS.customerWalletId)!;
    expect(wallet.availableBalance).toBe('647.50');
    expect(wallet.heldBalance).toBe('352.50');
    expect(harness.spies.releaseHold).not.toHaveBeenCalled();
    expect(harness.spies.finalizeCharge).not.toHaveBeenCalled();

    // Zero premature notifications while Unknown
    expect(harness.events.completed).toHaveLength(0);
    expect(harness.events.failed).toHaveLength(0);

    // Timeout recorded in PaymentAttempt
    const attempts = harness.stores.attempts.get(stored.paymentId) ?? [];
    expect(attempts).toHaveLength(1);
    expect(attempts[0].outcome).toBe('Timeout');
  });
});
