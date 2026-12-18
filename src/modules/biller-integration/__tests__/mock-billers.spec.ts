import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  DEFAULT_HARD_CASE_2_TIMEOUT_MS,
  ELECTROCO_FIXTURES,
  NETCO_SAMPLE_RESULT_CSV,
  createAquaCoMockServer,
  createElectroCoMockServer,
  createTopUpNetMockServer,
  type MockBillerServerHandle,
} from '../../../../mock-billers/index.js';
import { AquaCoAdapter } from '../adapters/aquaco/aquaco.adapter.js';
import { ElectroCoAdapter } from '../adapters/electroco/electroco.adapter.js';
import { parseNetCoResultCsv } from '../adapters/netco/netco.csv.js';
import { TopUpNetAdapter } from '../adapters/topupnet/topupnet.adapter.js';
import { DEFAULT_TOPUPNET_CONFIG } from '../adapters/topupnet/topupnet.config.js';
import { BILLER_RESULT_STATUS } from '../dto/biller-result.dto.js';
import { topUpNetCallbackDtoSchema } from '../dto/topupnet-callback.dto.js';
import { CANONICAL_BILLER_ERROR_CODES } from '../errors/biller-error.types.js';
import { BillerHttpClientRegistry } from '../http/biller-http-client.registry.js';

interface ReceivedCallback {
  readonly headers: http.IncomingHttpHeaders;
  readonly rawBody: string;
  readonly parsed: Record<string, unknown>;
}

async function startCallbackReceiver(): Promise<{
  url: string;
  received: ReceivedCallback[];
  waitForCount: (count: number, timeoutMs?: number) => Promise<void>;
  close: () => Promise<void>;
}> {
  const received: ReceivedCallback[] = [];
  const waiters: Array<{ count: number; resolve: () => void }> = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(
        typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk,
      );
    });
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      received.push({
        headers: req.headers,
        rawBody,
        parsed: JSON.parse(rawBody) as Record<string, unknown>,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ received: true }));

      for (let i = waiters.length - 1; i >= 0; i--) {
        if (received.length >= waiters[i]!.count) {
          waiters[i]!.resolve();
          waiters.splice(i, 1);
        }
      }
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${addr.port}/callbacks/topupnet`,
    received,
    waitForCount(count: number, timeoutMs = 2_000): Promise<void> {
      if (received.length >= count) {
        return Promise.resolve();
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new Error(
              `Timed out waiting for ${count} callback(s); received ${received.length}`,
            ),
          );
        }, timeoutMs);

        waiters.push({
          count,
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
        });
      });
    },
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

describe('Mock Biller Servers & Fixtures — End-to-End Adapter Integration', () => {
  const webhookSecret = 'mock-topupnet-e2e-webhook-secret';
  let electroServer: MockBillerServerHandle;
  let aquaServer: MockBillerServerHandle;
  let topUpServer: MockBillerServerHandle;
  let callbackReceiver: Awaited<ReturnType<typeof startCallbackReceiver>>;
  let registry: BillerHttpClientRegistry;

  beforeAll(async () => {
    callbackReceiver = await startCallbackReceiver();

    // Use a fast 350ms timeout trigger paired with 150ms client timeout in E2E tests
    // while verifying the default constant is strictly 12,000ms for Hard Case 2.
    electroServer = await createElectroCoMockServer({
      port: 0,
      timeoutDelayMs: 350,
    });
    aquaServer = await createAquaCoMockServer({
      port: 0,
      defaultDelayMs: 25,
      timeoutDelayMs: 350,
    });
    topUpServer = await createTopUpNetMockServer({
      port: 0,
      webhookSecret,
      callbackUrl: callbackReceiver.url,
      callbackDelayMs: 20,
      duplicateCallbackIntervalMs: 25,
      timeoutDelayMs: 350,
    });
  });

  beforeEach(() => {
    registry = new BillerHttpClientRegistry();
    callbackReceiver.received.length = 0;
  });

  afterEach(() => {
    registry.onModuleDestroy();
  });

  afterAll(async () => {
    await Promise.all([
      electroServer.close(),
      aquaServer.close(),
      topUpServer.close(),
      callbackReceiver.close(),
    ]);
  });

  it('defines a 12-second default timeout trigger for Hard Case 2 and valid NetCo sample result CSV fixtures', () => {
    expect(DEFAULT_HARD_CASE_2_TIMEOUT_MS).toBe(12_000);
    expect(ELECTROCO_FIXTURES.MTR_SUCCESS).toBe('MTR-1001');

    const parsedNetCo = parseNetCoResultCsv(NETCO_SAMPLE_RESULT_CSV);
    expect(parsedNetCo.rowErrors).toHaveLength(0);
    expect(parsedNetCo.rows.some((r) => r.outcome === 'Confirmed')).toBe(true);
    expect(parsedNetCo.rows.some((r) => r.outcome === 'Refused')).toBe(true);
  });

  it('integrates ElectroCoAdapter over real HTTP with ElectroCo mock (immediate success, duplicate check, requery, and Hard Case 2 timeout)', async () => {
    const client = registry.getOrCreateClient(
      'biller-electroco',
      electroServer.baseUrl,
      { timeoutMs: 150 },
    );
    const adapter = new ElectroCoAdapter({
      billerId: 'biller-electroco',
      httpClient: client,
    });

    // Reset mock counters before verifying wire counts
    electroServer.reset();
    expect(electroServer.getRequestCount()).toBe(0);

    // 1. Inquiry immediate success
    const inquiry = await adapter.inquire({
      billerId: 'biller-electroco',
      serviceId: 'svc-elec',
      customerIdentifier: 'MTR-1001',
    });
    expect(inquiry).toMatchObject({
      status: BILLER_RESULT_STATUS.Confirmed,
      customerIdentifier: 'MTR-1001',
      dueAmount: '350.25',
      currency: 'EGP',
    });

    // 2. Payment immediate confirmation
    const paid = await adapter.pay({
      paymentReference: 'PAY-E2E-ELC-1',
      idempotencyKey: 'idem-e2e-elc-1',
      billerId: 'biller-electroco',
      serviceId: 'svc-elec',
      customerIdentifier: 'MTR-1001',
      amount: '350.25',
      currency: 'EGP',
    });
    expect(paid).toMatchObject({
      status: BILLER_RESULT_STATUS.Confirmed,
      paymentReference: 'PAY-E2E-ELC-1',
      amount: '350.25',
      currency: 'EGP',
    });

    // 3. Requery returns Confirmed
    const requeried = await adapter.requery('PAY-E2E-ELC-1');
    expect(requeried).toMatchObject({
      status: BILLER_RESULT_STATUS.Confirmed,
      paymentReference: 'PAY-E2E-ELC-1',
      amount: '350.25',
    });

    // 4. Duplicate reference with different idempotency key -> Refused (DUPLICATE_PAYMENT)
    const duplicate = await adapter.pay({
      paymentReference: 'PAY-E2E-ELC-1',
      idempotencyKey: 'idem-e2e-elc-different',
      billerId: 'biller-electroco',
      serviceId: 'svc-elec',
      customerIdentifier: 'MTR-1001',
      amount: '350.25',
      currency: 'EGP',
    });
    expect(duplicate).toMatchObject({
      status: BILLER_RESULT_STATUS.Refused,
      canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.DUPLICATE_PAYMENT,
      rawBillerErrorCode: 'ELC_DUPLICATE_PAYMENT',
    });

    // 5. Hard Case 2 deterministic timeout trigger (must send strictly 1 wire request)
    const timedOut = await adapter.pay({
      paymentReference: 'PAY-E2E-ELC-TIMEOUT',
      idempotencyKey: 'idem-e2e-elc-timeout',
      billerId: 'biller-electroco',
      serviceId: 'svc-elec',
      customerIdentifier: 'MTR-TIMEOUT',
      amount: '100.00',
      currency: 'EGP',
    });
    expect(timedOut).toMatchObject({
      status: BILLER_RESULT_STATUS.Timeout,
      paymentReference: 'PAY-E2E-ELC-TIMEOUT',
      canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT,
    });

    // Server-side wire request counters (local handle + /__mock/stats HTTP endpoint)
    expect(electroServer.getRequestCount()).toBe(5);
    expect(
      electroServer.getRequestCount({
        method: 'POST',
        pathPrefix: '/v2/transactions/settle',
      }),
    ).toBe(3);
    const statsRes = await fetch(`${electroServer.baseUrl}/__mock/stats`);
    expect(statsRes.status).toBe(200);
    const statsBody = (await statsRes.json()) as {
      service: string;
      totalRequests: number;
    };
    expect(statsBody).toMatchObject({
      service: 'electroco-mock',
      totalRequests: 5,
    });
  });

  it('integrates AquaCoAdapter over real SOAP/XML HTTP with AquaCo mock (success, Hard Case 3 overpayment XML & SOAP Fault refusals, and Hard Case 2 timeout)', async () => {
    const client = registry.getOrCreateClient(
      'biller-aquaco',
      aquaServer.baseUrl,
      { timeoutMs: 150 },
    );
    const adapter = new AquaCoAdapter({
      billerId: 'biller-aquaco',
      httpClient: client,
    });

    // 1. SOAP inquiry success
    const inquiry = await adapter.inquire({
      billerId: 'biller-aquaco',
      serviceId: 'svc-water',
      customerIdentifier: 'WTR-2001',
    });
    expect(inquiry).toMatchObject({
      status: BILLER_RESULT_STATUS.Confirmed,
      customerIdentifier: 'WTR-2001',
      customerName: 'Tarek & Sons Co.',
      dueAmount: '320.50',
      allowsOverpayment: false,
      currency: 'EGP',
    });

    // 2. Hard Case 3: Overpayment (400.00 > 320.50) -> XML ERR_OVERPAYMENT -> canonical Refused
    const overpayXml = await adapter.pay({
      paymentReference: 'PAY-E2E-AQ-OVERPAY-1',
      idempotencyKey: 'idem-e2e-aq-overpay-1',
      billerId: 'biller-aquaco',
      serviceId: 'svc-water',
      customerIdentifier: 'WTR-2001',
      amount: '400.00',
      currency: 'EGP',
    });
    expect(overpayXml).toMatchObject({
      status: BILLER_RESULT_STATUS.Refused,
      paymentReference: 'PAY-E2E-AQ-OVERPAY-1',
      canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.OVERPAYMENT_NOT_ALLOWED,
      rawBillerErrorCode: 'ERR_OVERPAYMENT',
    });

    // 3. Hard Case 3 (SOAP Fault variant): HTTP 500 SOAP Fault with ERR_OVERPAYMENT -> Refused
    const overpayFault = await adapter.pay({
      paymentReference: 'PAY-E2E-AQ-OVERPAY-FAULT',
      idempotencyKey: 'idem-e2e-aq-overpay-fault',
      billerId: 'biller-aquaco',
      serviceId: 'svc-water',
      customerIdentifier: 'WTR-OVERPAY-FAULT',
      amount: '400.00',
      currency: 'EGP',
    });
    expect(overpayFault).toMatchObject({
      status: BILLER_RESULT_STATUS.Refused,
      paymentReference: 'PAY-E2E-AQ-OVERPAY-FAULT',
      canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.OVERPAYMENT_NOT_ALLOWED,
      rawBillerErrorCode: 'ERR_OVERPAYMENT',
    });

    // 4. Exact amount payment -> Confirmed + requery Confirmed
    const paid = await adapter.pay({
      paymentReference: 'PAY-E2E-AQ-OK',
      idempotencyKey: 'idem-e2e-aq-ok',
      billerId: 'biller-aquaco',
      serviceId: 'svc-water',
      customerIdentifier: 'WTR-2001',
      amount: '320.50',
      currency: 'EGP',
    });
    expect(paid).toMatchObject({
      status: BILLER_RESULT_STATUS.Confirmed,
      paymentReference: 'PAY-E2E-AQ-OK',
      amount: '320.50',
    });

    const requeried = await adapter.requery('PAY-E2E-AQ-OK');
    expect(requeried).toMatchObject({
      status: BILLER_RESULT_STATUS.Confirmed,
      paymentReference: 'PAY-E2E-AQ-OK',
      amount: '320.50',
    });

    // 5. Hard Case 2 timeout trigger
    const timedOut = await adapter.pay({
      paymentReference: 'PAY-E2E-AQ-TIMEOUT',
      idempotencyKey: 'idem-e2e-aq-timeout',
      billerId: 'biller-aquaco',
      serviceId: 'svc-water',
      customerIdentifier: 'WTR-TIMEOUT',
      amount: '320.50',
      currency: 'EGP',
    });
    expect(timedOut).toMatchObject({
      status: BILLER_RESULT_STATUS.Timeout,
      paymentReference: 'PAY-E2E-AQ-TIMEOUT',
      canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT,
    });
  });

  it('integrates TopUpNetAdapter over real HTTP with TopUpNet mock (async Accepted, HMAC-signed callback, Hard Case 6 duplicate callbacks, invalid signature, and lost callback requery)', async () => {
    const client = registry.getOrCreateClient(
      'biller-topupnet',
      topUpServer.baseUrl,
      { timeoutMs: 150 },
    );
    const adapter = new TopUpNetAdapter({
      billerId: 'biller-topupnet',
      httpClient: client,
      config: {
        ...DEFAULT_TOPUPNET_CONFIG,
        callbackWebhookSecret: webhookSecret,
      },
    });

    // 1. Normal async payment -> Accepted + 1 valid HMAC-signed { result: 'success' } callback
    topUpServer.reset();
    const accepted = await adapter.pay({
      paymentReference: 'PAY-E2E-TUN-1',
      idempotencyKey: 'idem-e2e-tun-1',
      billerId: 'biller-topupnet',
      serviceId: 'svc-mobile',
      customerIdentifier: '+201001234567',
      amount: '75.00',
      currency: 'EGP',
    });
    expect(accepted).toMatchObject({
      status: BILLER_RESULT_STATUS.Accepted,
      paymentReference: 'PAY-E2E-TUN-1',
      amount: '75.00',
    });

    await callbackReceiver.waitForCount(1);
    const firstCb = callbackReceiver.received[0]!;
    expect(topUpNetCallbackDtoSchema.parse(firstCb.parsed)).toEqual({
      paymentReference: 'PAY-E2E-TUN-1',
      result: 'success',
      billerTransactionId: expect.stringMatching(/^TUN-TXN-\d+$/),
    });
    expect(
      adapter.verifyCallbackSignature(firstCb.headers, firstCb.rawBody),
    ).toBe(true);

    // 1b. Async refusal trigger -> Accepted + valid HMAC-signed { result: 'failed', errorCode } callback
    callbackReceiver.received.length = 0;
    const asyncRefuseAccepted = await adapter.pay({
      paymentReference: 'PAY-E2E-TUN-ASYNC_FAIL-1',
      idempotencyKey: 'idem-e2e-tun-fail-1',
      billerId: 'biller-topupnet',
      serviceId: 'svc-mobile',
      customerIdentifier: '+201000000500',
      amount: '40.00',
      currency: 'EGP',
    });
    expect(asyncRefuseAccepted.status).toBe(BILLER_RESULT_STATUS.Accepted);
    await callbackReceiver.waitForCount(1);
    const failCb = callbackReceiver.received[0]!;
    expect(topUpNetCallbackDtoSchema.parse(failCb.parsed)).toEqual({
      paymentReference: 'PAY-E2E-TUN-ASYNC_FAIL-1',
      result: 'failed',
      billerTransactionId: expect.stringMatching(/^TUN-TXN-\d+$/),
      errorCode: 'TUN_LINE_SUSPENDED',
    });
    expect(
      adapter.verifyCallbackSignature(failCb.headers, failCb.rawBody),
    ).toBe(true);

    // 2. Hard Case 6: Duplicate callbacks trigger -> emits 2 identical valid HMAC-signed callbacks
    callbackReceiver.received.length = 0;
    const dupAccepted = await adapter.pay({
      paymentReference: 'PAY-E2E-TUN-DUP_CALLBACK-1',
      idempotencyKey: 'idem-e2e-tun-dup-1',
      billerId: 'biller-topupnet',
      serviceId: 'svc-mobile',
      customerIdentifier: '+201000000006',
      amount: '50.00',
      currency: 'EGP',
    });
    expect(dupAccepted.status).toBe(BILLER_RESULT_STATUS.Accepted);

    await callbackReceiver.waitForCount(2);
    expect(callbackReceiver.received).toHaveLength(2);
    expect(callbackReceiver.received[0]!.rawBody).toBe(
      callbackReceiver.received[1]!.rawBody,
    );
    expect(
      topUpNetCallbackDtoSchema.parse(callbackReceiver.received[0]!.parsed).result,
    ).toBe('success');
    expect(
      adapter.verifyCallbackSignature(
        callbackReceiver.received[0]!.headers,
        callbackReceiver.received[0]!.rawBody,
      ),
    ).toBe(true);
    expect(
      adapter.verifyCallbackSignature(
        callbackReceiver.received[1]!.headers,
        callbackReceiver.received[1]!.rawBody,
      ),
    ).toBe(true);

    // 3. Invalid signature callback trigger -> rejected by verifyCallbackSignature
    callbackReceiver.received.length = 0;
    await adapter.pay({
      paymentReference: 'PAY-E2E-TUN-BAD_SIG-1',
      idempotencyKey: 'idem-e2e-tun-badsig-1',
      billerId: 'biller-topupnet',
      serviceId: 'svc-mobile',
      customerIdentifier: '+201001234567',
      amount: '25.00',
      currency: 'EGP',
    });
    await callbackReceiver.waitForCount(1);
    expect(
      adapter.verifyCallbackSignature(
        callbackReceiver.received[0]!.headers,
        callbackReceiver.received[0]!.rawBody,
      ),
    ).toBe(false);

    // 4. Silent/lost callback trigger -> requery resolves Confirmed
    callbackReceiver.received.length = 0;
    await adapter.pay({
      paymentReference: 'PAY-E2E-TUN-NO_CALLBACK-1',
      idempotencyKey: 'idem-e2e-tun-nocb-1',
      billerId: 'biller-topupnet',
      serviceId: 'svc-mobile',
      customerIdentifier: '+201001234567',
      amount: '60.00',
      currency: 'EGP',
    });
    const requeried = await adapter.requery('PAY-E2E-TUN-NO_CALLBACK-1');
    expect(requeried).toMatchObject({
      status: BILLER_RESULT_STATUS.Confirmed,
      paymentReference: 'PAY-E2E-TUN-NO_CALLBACK-1',
      amount: '60.00',
    });
    expect(callbackReceiver.received).toHaveLength(0);

    // 5. Hard Case 2 timeout trigger
    const timedOut = await adapter.pay({
      paymentReference: 'PAY-E2E-TUN-TIMEOUT',
      idempotencyKey: 'idem-e2e-tun-timeout',
      billerId: 'biller-topupnet',
      serviceId: 'svc-mobile',
      customerIdentifier: '+201000000012',
      amount: '30.00',
      currency: 'EGP',
    });
    expect(timedOut).toMatchObject({
      status: BILLER_RESULT_STATUS.Timeout,
      paymentReference: 'PAY-E2E-TUN-TIMEOUT',
      canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT,
    });
  });

  it('maintains QA3 fault isolation across all 3 real mock servers when AquaCo times out concurrently', async () => {
    const electroAdapter = new ElectroCoAdapter({
      billerId: 'biller-electroco-iso',
      httpClient: registry.getOrCreateClient(
        'biller-electroco-iso',
        electroServer.baseUrl,
        { timeoutMs: 200 },
      ),
    });
    const aquaAdapter = new AquaCoAdapter({
      billerId: 'biller-aquaco-iso',
      httpClient: registry.getOrCreateClient(
        'biller-aquaco-iso',
        aquaServer.baseUrl,
        { timeoutMs: 200 },
      ),
    });
    const topUpAdapter = new TopUpNetAdapter({
      billerId: 'biller-topupnet-iso',
      httpClient: registry.getOrCreateClient(
        'biller-topupnet-iso',
        topUpServer.baseUrl,
        { timeoutMs: 200 },
      ),
      config: {
        ...DEFAULT_TOPUPNET_CONFIG,
        callbackWebhookSecret: webhookSecret,
      },
    });

    const slowAquaPromise = aquaAdapter.pay({
      paymentReference: 'PAY-ISO-AQ-TIMEOUT',
      idempotencyKey: 'idem-iso-aq-timeout',
      billerId: 'biller-aquaco-iso',
      serviceId: 'svc-water',
      customerIdentifier: 'WTR-TIMEOUT',
      amount: '100.00',
      currency: 'EGP',
    });

    const fastStart = performance.now();
    const [electroRes, topUpRes] = await Promise.all([
      electroAdapter.pay({
        paymentReference: 'PAY-ISO-ELC-FAST',
        idempotencyKey: 'idem-iso-elc-fast',
        billerId: 'biller-electroco-iso',
        serviceId: 'svc-elec',
        customerIdentifier: 'MTR-1002',
        amount: '125.00',
        currency: 'EGP',
      }),
      topUpAdapter.pay({
        paymentReference: 'PAY-ISO-TUN-NO_CALLBACK-FAST',
        idempotencyKey: 'idem-iso-tun-fast',
        billerId: 'biller-topupnet-iso',
        serviceId: 'svc-mobile',
        customerIdentifier: '+201001234567',
        amount: '40.00',
        currency: 'EGP',
      }),
    ]);
    const fastElapsedMs = performance.now() - fastStart;

    expect(electroRes.status).toBe(BILLER_RESULT_STATUS.Confirmed);
    expect(topUpRes.status).toBe(BILLER_RESULT_STATUS.Accepted);
    expect(fastElapsedMs).toBeLessThan(180);

    const aquaRes = await slowAquaPromise;
    expect(aquaRes.status).toBe(BILLER_RESULT_STATUS.Timeout);
    expect(aquaServer.getRequestCount()).toBeGreaterThanOrEqual(1);
    expect(topUpServer.getRequestCount()).toBeGreaterThanOrEqual(1);
  });
});
