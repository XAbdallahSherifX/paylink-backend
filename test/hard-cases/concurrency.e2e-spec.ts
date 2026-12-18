import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ELECTROCO_FIXTURES } from '../../mock-billers/fixtures.js';
import { compareMoney } from '../../src/common/utils/money.util.js';
import {
  HARD_CASE_IDS,
  createHardCaseHarness,
  type HardCaseHarness,
} from './hard-cases.harness.js';

describe('Hard Case 4 — Concurrent payments on the same wallet', () => {
  let harness: HardCaseHarness;

  beforeAll(async () => {
    harness = await createHardCaseHarness();
  });

  afterAll(async () => {
    await harness.close();
  });

  beforeEach(() => {
    harness.reset();
    // 400.00 EGP available; each 350.00 bill + 2.50 fee = 352.50 EGP total
    harness.setWalletBalance(HARD_CASE_IDS.customerWalletId, '400.00', '0.00');
    harness.setHoldDelayMs(30);
  });

  it('allows exactly one 352.50 EGP payment (47.50 EGP remaining) and rejects the concurrent second without negative balance', async () => {
    const [res1, res2] = await Promise.all([
      request(harness.app.getHttpServer())
        .post('/payments')
        .set('Authorization', `Bearer ${harness.tokens.customer}`)
        .send({
          billerId: HARD_CASE_IDS.electroCoBillerId,
          serviceId: HARD_CASE_IDS.electroCoServiceId,
          customerIdentifier: ELECTROCO_FIXTURES.MTR_SUCCESS,
          billAmount: '350.00',
          idempotencyKey: 'hc4-concurrent-1',
        }),
      request(harness.app.getHttpServer())
        .post('/payments')
        .set('Authorization', `Bearer ${harness.tokens.customer}`)
        .send({
          billerId: HARD_CASE_IDS.electroCoBillerId,
          serviceId: HARD_CASE_IDS.electroCoServiceId,
          customerIdentifier: ELECTROCO_FIXTURES.MTR_SUCCESS,
          billAmount: '350.00',
          idempotencyKey: 'hc4-concurrent-2',
        }),
    ]);

    expect([200, 201]).toContain(res1.status);
    expect([200, 201]).toContain(res2.status);
    const bodyStatuses = (
      [res1.body.status, res2.body.status] as string[]
    ).sort((a, b) => a.localeCompare(b));
    expect(bodyStatuses).toEqual(['Completed', 'Rejected']);

    const allPayments = [...harness.stores.payments.values()];
    const completed = allPayments.filter((p) => p.status === 'Completed');
    const rejected = allPayments.filter((p) => p.status === 'Rejected');
    expect(completed).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const wallet = harness.stores.wallets.get(HARD_CASE_IDS.customerWalletId)!;
    expect(wallet.availableBalance).toBe('47.50');
    expect(wallet.heldBalance).toBe('0.00');
    expect(compareMoney(wallet.availableBalance, '0.00')).toBeGreaterThanOrEqual(
      0,
    );
  });
});
