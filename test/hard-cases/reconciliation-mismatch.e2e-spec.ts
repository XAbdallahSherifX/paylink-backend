import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  HARD_CASE_IDS,
  createHardCaseHarness,
  type HardCaseHarness,
} from './hard-cases.harness.js';

describe('Hard Case 7 — Settlement file lists a failed payment', () => {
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

  it('flags SettledButFailedInPayLink for Support review without mutating payment state or wallet balances', async () => {
    const paymentId = randomUUID();
    const settlementDate = '2026-12-17';
    const now = new Date('2026-12-17T12:00:00.000Z');

    harness.setWalletBalance(HARD_CASE_IDS.customerWalletId, '1000.00', '0.00');
    harness.stores.payments.set(paymentId, {
      paymentId,
      idempotencyKey: 'idem-hc7-001',
      paymentReference: 'PAY-20261217-HC07',
      customerId: HARD_CASE_IDS.customerId,
      agentId: null,
      serviceId: HARD_CASE_IDS.aquaCoServiceId,
      customerIdentifier: 'WTR-2001',
      billAmount: '200.00',
      serviceFee: '2.50',
      totalAmount: '202.50',
      agentCommission: '0.00',
      status: 'Failed',
      failureReason: 'Biller refused payment',
      retryCount: 0,
      nextRetryAt: null,
      version: 2,
      createdAt: now,
      updatedAt: now,
    });

    const csv = [
      'payment_reference,biller_reference,bill_amount,settlement_date,biller_status',
      `PAY-20261217-HC07,AQUA-SET-HC7,200.00,${settlementDate},SETTLED`,
    ].join('\n');

    // Customer role forbidden (403)
    await request(harness.app.getHttpServer())
      .get(`/reconciliation/reports/${settlementDate}`)
      .set('Authorization', `Bearer ${harness.tokens.customer}`)
      .expect(403);

    // Support uploads settlement file -> 200 OK with Hard Case 7 flagged
    const uploadRes = await request(harness.app.getHttpServer())
      .post('/reconciliation/upload')
      .set('Authorization', `Bearer ${harness.tokens.support}`)
      .send({
        billerId: HARD_CASE_IDS.aquaCoBillerId,
        settlementDate,
        fileName: `aquaco-${settlementDate}.csv`,
        content: csv,
      })
      .expect(200);

    expect(uploadRes.body.discrepancies).toHaveLength(1);
    expect(uploadRes.body.discrepancies[0]).toMatchObject({
      paymentId,
      paymentReference: 'PAY-20261217-HC07',
      discrepancyType: 'StatusMismatch',
      category: 'SettledButFailedInPayLink',
      paylinkStatus: 'Failed',
      billerStatus: 'SETTLED',
      isResolved: false,
    });

    // Support report exposes the discrepancy cleanly
    const reportRes = await request(harness.app.getHttpServer())
      .get(`/reconciliation/reports/${settlementDate}`)
      .set('Authorization', `Bearer ${harness.tokens.support}`)
      .expect(200);
    expect(reportRes.body.summary.discrepancyCount).toBe(1);
    expect(reportRes.body.discrepancies[0].category).toBe(
      'SettledButFailedInPayLink',
    );

    // Zero state or balance mutations
    expect(harness.stores.payments.get(paymentId)!.status).toBe('Failed');
    const wallet = harness.stores.wallets.get(HARD_CASE_IDS.customerWalletId)!;
    expect(wallet.availableBalance).toBe('1000.00');
    expect(wallet.heldBalance).toBe('0.00');
    expect(harness.events.completed).toHaveLength(0);
    expect(harness.events.failed).toHaveLength(0);
  });
});
