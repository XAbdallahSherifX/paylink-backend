import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { vi } from 'vitest';
import type { BillerAdapterType } from '../../../database/schema/index.js';
import { BaseLiveBillerAdapter } from '../adapters/base-live-biller.adapter.js';
import { STRICT_BILLER_TIMEOUT_MS } from '../constants/biller-integration.constants.js';
import {
  BILLER_RESULT_STATUS,
  type BillerInquiryInput,
  type BillerInquiryResult,
  type BillerPaymentInput,
  type BillerPaymentResult,
  type BillerRequeryResult,
} from '../dto/biller-result.dto.js';
import { toCanonicalEgpAmount } from '../dto/egp-money.schema.js';
import { createBillerErrorMapper } from '../errors/biller-error-mapper.js';
import { CANONICAL_BILLER_ERROR_CODES } from '../errors/biller-error.types.js';
import {
  BillerConfigurationError,
  BillerHttpNetworkError,
  BillerHttpTimeoutError,
  BillerResponseParseError,
} from '../errors/biller-integration.errors.js';
import { BillerHttpClient } from '../http/biller-http.client.js';
import { BillerHttpClientRegistry } from '../http/biller-http-client.registry.js';
import { loadBillerTimeoutMs } from '../http/biller-http.config.js';
import type {
  BillerHttpTransport,
  BillerHttpTransportRequest,
  BillerHttpTransportResponse,
} from '../http/biller-http-client.types.js';

class StubLiveBillerAdapter extends BaseLiveBillerAdapter {
  constructor(
    billerId: string,
    adapterType: BillerAdapterType,
    httpClient: BillerHttpClient,
    private readonly behavior: {
      forceParseError?: boolean;
      forceUnexpectedError?: boolean;
    } = {},
  ) {
    super({
      billerId,
      adapterType,
      httpClient,
      errorMapper: createBillerErrorMapper({
        codeMap: {
          ERR_BAD_METER: CANONICAL_BILLER_ERROR_CODES.INVALID_CUSTOMER_IDENTIFIER,
        },
      }),
    });
  }

  protected async performInquiry(
    input: BillerInquiryInput,
  ): Promise<BillerInquiryResult> {
    const res = await this.httpClient.post('/inquire', {
      body: JSON.stringify({ meter: input.customerIdentifier }),
      headers: { 'content-type': 'application/json' },
    });

    if (this.behavior.forceParseError) {
      throw new BillerResponseParseError(
        'Malformed biller payload <broken>',
        'MALFORMED_XML',
      );
    }

    const parsed = JSON.parse(res.body) as { due: string };
    return {
      status: BILLER_RESULT_STATUS.Confirmed,
      customerIdentifier: input.customerIdentifier,
      dueAmount: toCanonicalEgpAmount(parsed.due),
      currency: 'EGP',
    };
  }

  protected async performPayment(
    input: BillerPaymentInput,
  ): Promise<BillerPaymentResult> {
    if (this.behavior.forceUnexpectedError) {
      throw new Error('Sensitive internal DB connection string leaked!');
    }

    const res = await this.httpClient.post('/pay', {
      body: JSON.stringify({
        ref: input.paymentReference,
        amount: input.amount,
      }),
      headers: { 'content-type': 'application/json' },
    });

    const parsed = JSON.parse(res.body) as {
      txnId?: string;
      amount?: string;
      errorCode?: string;
    };

    if (parsed.errorCode) {
      const mapped = this.errorMapper.map(parsed.errorCode);
      return {
        status: BILLER_RESULT_STATUS.Refused,
        paymentReference: input.paymentReference,
        billerTransactionId: null,
        canonicalErrorCode: mapped.canonicalCode,
        customerSafeReason: mapped.customerSafeReason,
        rawBillerErrorCode: mapped.rawBillerErrorCode,
      };
    }

    return {
      status: BILLER_RESULT_STATUS.Confirmed,
      paymentReference: input.paymentReference,
      billerTransactionId: parsed.txnId ?? 'TXN-OK',
      amount: toCanonicalEgpAmount(parsed.amount ?? input.amount),
      currency: 'EGP',
      confirmedAt: new Date('2026-12-13T18:00:00.000Z'),
    };
  }

  protected async performRequery(
    paymentReference: string,
  ): Promise<BillerRequeryResult> {
    const res = await this.httpClient.get(`/status/${paymentReference}`);
    const parsed = JSON.parse(res.body) as { txnId: string; amount?: string };
    return {
      status: BILLER_RESULT_STATUS.Confirmed,
      paymentReference,
      billerTransactionId: parsed.txnId,
      amount: parsed.amount ? toCanonicalEgpAmount(parsed.amount) : null,
      currency: 'EGP',
      confirmedAt: new Date('2026-12-13T18:00:00.000Z'),
    };
  }
}

function createAbortAwareHangingTransport(
  onAbort?: () => void,
): BillerHttpTransport {
  return {
    execute: vi.fn(
      (req: BillerHttpTransportRequest): Promise<BillerHttpTransportResponse> =>
        new Promise((_resolve, reject) => {
          const rejectAborted = () => {
            onAbort?.();
            const abortErr = new Error('The operation was aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
          };
          if (req.signal.aborted) {
            rejectAborted();
            return;
          }
          req.signal.addEventListener('abort', rejectAborted, { once: true });
        }),
    ),
  };
}

function createDelayedTransport(
  delayMs: number,
  responseBody: string,
  statusCode = 200,
): BillerHttpTransport {
  return {
    execute: vi.fn(
      (req: BillerHttpTransportRequest): Promise<BillerHttpTransportResponse> =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve({
              statusCode,
              headers: { 'content-type': 'application/json' },
              body: responseBody,
            });
          }, delayMs);

          req.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              const abortErr = new Error('The operation was aborted');
              abortErr.name = 'AbortError';
              reject(abortErr);
            },
            { once: true },
          );
        }),
    ),
  };
}

function createFailingTransport(code: string): BillerHttpTransport {
  return {
    execute: vi.fn(async () => {
      throw new BillerHttpNetworkError('biller-down', `connect ${code}`, code);
    }),
  };
}

async function startLocalServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
  };
}

async function closeLocalServer(server: http.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

describe('Biller Timeout Enforcement (Hard Case 2) & Concurrent Fault Isolation (QA3)', () => {
  describe('Hard Case 2: Strict 10-second timeout enforcement', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('defaults to 10,000 ms and rejects timeout configurations above 10,000 ms or <= 0 ms', async () => {
      expect(STRICT_BILLER_TIMEOUT_MS).toBe(10_000);

      const defaultClient = new BillerHttpClient(
        'biller-default',
        'http://127.0.0.1:4001',
      );
      expect(defaultClient.timeoutMs).toBe(10_000);
      defaultClient.destroy();

      expect(
        () =>
          new BillerHttpClient('biller-bad-high', 'http://127.0.0.1:4001', {
            timeoutMs: 10_001,
          }),
      ).toThrow(BillerConfigurationError);

      expect(
        () =>
          new BillerHttpClient('biller-bad-zero', 'http://127.0.0.1:4001', {
            timeoutMs: 0,
          }),
      ).toThrow(BillerConfigurationError);

      const validClient = new BillerHttpClient(
        'biller-override-check',
        'http://127.0.0.1:4001',
        { transport: createDelayedTransport(10, '{}') },
      );
      await expect(
        validClient.get('/health', { timeoutMs: 15_000 }),
      ).rejects.toThrow(BillerConfigurationError);
      validClient.destroy();
    });

    it('aborts a hanging BillerHttpClient request at exactly 10,000 ms and not at 9,999 ms', async () => {
      vi.useFakeTimers();
      let aborted = false;
      const transport = createAbortAwareHangingTransport(() => {
        aborted = true;
      });

      const client = new BillerHttpClient(
        'electroco',
        'http://electroco.local/api/v1',
        { transport },
      );

      let settled = false;
      const promise = client
        .post('/pay', { body: '{}' })
        .catch((err: unknown) => {
          settled = true;
          return err;
        });

      await vi.advanceTimersByTimeAsync(9_999);
      expect(settled).toBe(false);
      expect(aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      const err = await promise;

      expect(settled).toBe(true);
      expect(aborted).toBe(true);
      expect(err).toBeInstanceOf(BillerHttpTimeoutError);
      const timeoutErr = err as BillerHttpTimeoutError;
      expect(timeoutErr.billerId).toBe('electroco');
      expect(timeoutErr.timeoutMs).toBe(10_000);
      expect(timeoutErr.elapsedMs).toBeGreaterThanOrEqual(10_000);

      client.destroy();
    });

    it('allows slow biller responses completing before 10,000 ms (e.g., 9,500 ms) to succeed', async () => {
      vi.useFakeTimers();
      const transport = createDelayedTransport(9_500, '{"ok":true}');
      const client = new BillerHttpClient(
        'aquaco',
        'http://aquaco.local/soap',
        { transport },
      );

      const responsePromise = client.post('', { body: '<soap/>' });
      await vi.advanceTimersByTimeAsync(9_500);
      const response = await responsePromise;

      expect(response.statusCode).toBe(200);
      expect(response.body).toBe('{"ok":true}');
      expect(response.elapsedMs).toBeGreaterThanOrEqual(9_500);

      client.destroy();
    });

    it('returns canonical Timeout DTOs for inquire, pay, and requery when the 10-second deadline expires', async () => {
      vi.useFakeTimers();
      const client = new BillerHttpClient(
        'hanging-biller',
        'http://hanging.local',
        { transport: createAbortAwareHangingTransport() },
      );
      const adapter = new StubLiveBillerAdapter(
        'hanging-biller',
        'REST_JSON',
        client,
      );

      const inquirePromise = adapter.inquire({
        billerId: 'hanging-biller',
        serviceId: 'svc-1',
        customerIdentifier: 'MTR-01',
      });
      const payPromise = adapter.pay({
        paymentReference: 'PAY-TIMEOUT-1',
        idempotencyKey: 'idem-timeout-1',
        billerId: 'hanging-biller',
        serviceId: 'svc-1',
        customerIdentifier: 'MTR-01',
        amount: '100.00',
        currency: 'EGP',
      });
      const requeryPromise = adapter.requery('PAY-TIMEOUT-1');

      await vi.advanceTimersByTimeAsync(10_000);

      const [inquireRes, payRes, requeryRes] = await Promise.all([
        inquirePromise,
        payPromise,
        requeryPromise,
      ]);

      expect(inquireRes).toMatchObject({
        status: BILLER_RESULT_STATUS.Timeout,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT,
        rawBillerErrorCode: 'ETIMEDOUT',
      });

      expect(payRes).toMatchObject({
        status: BILLER_RESULT_STATUS.Timeout,
        paymentReference: 'PAY-TIMEOUT-1',
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT,
        rawBillerErrorCode: 'ETIMEDOUT',
      });
      if (payRes.status === BILLER_RESULT_STATUS.Timeout) {
        expect(payRes.elapsedMs).toBeGreaterThanOrEqual(10_000);
      }

      expect(requeryRes).toMatchObject({
        status: BILLER_RESULT_STATUS.Timeout,
        paymentReference: 'PAY-TIMEOUT-1',
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT,
        rawBillerErrorCode: 'ETIMEDOUT',
      });

      client.destroy();
    });

    it('enforces total wall-clock timeout against real HTTP slow-headers and slow-body (Slowloris) servers', async () => {
      const { server, baseUrl } = await startLocalServer((req, res) => {
        if (req.url === '/api/v1/slow-headers') {
          // Never write headers or end response
          return;
        }
        if (req.url === '/api/v1/slow-body') {
          // Sends 200 headers immediately, writes 1 chunk, then stalls forever
          res.writeHead(200, { 'content-type': 'application/json' });
          res.write('{"partial":');
          return;
        }
        if (req.url === '/api/v1/abrupt-close') {
          // Sends headers + partial chunk, then resets socket abruptly
          res.writeHead(200, {
            'content-type': 'application/json',
            'content-length': '100',
          });
          res.write('{"cut":');
          res.socket?.destroy();
          return;
        }
        if (req.url === '/api/v1/fast') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(404);
        res.end();
      });

      const client = new BillerHttpClient('real-http-biller', `${baseUrl}/api/v1`, {
        timeoutMs: 150,
      });

      try {
        // Fast call preserves /api/v1 base path
        const fastRes = await client.get('/fast');
        expect(fastRes.statusCode).toBe(200);
        expect(JSON.parse(fastRes.body)).toEqual({ ok: true });

        // Rejects absolute URLs in relative path to prevent baseUrl bypass
        await expect(
          client.get('http://127.0.0.1:9999/evil'),
        ).rejects.toThrow(BillerConfigurationError);

        // Slow headers aborts cleanly
        await expect(client.get('/slow-headers')).rejects.toThrow(
          BillerHttpTimeoutError,
        );

        // Slowloris body stall STILL aborts cleanly under total wall-clock deadline
        await expect(client.get('/slow-body')).rejects.toThrow(
          BillerHttpTimeoutError,
        );

        // Premature socket reset mid-body fails fast with BillerHttpNetworkError
        await expect(client.get('/abrupt-close')).rejects.toThrow(
          BillerHttpNetworkError,
        );
      } finally {
        client.destroy();
        await closeLocalServer(server);
      }
    });
  });

  describe('QA3: Fault isolation across concurrent adapters', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('allocates strictly independent HTTP client instances and socket Agents per billerId', () => {
      const registry = new BillerHttpClientRegistry();

      try {
        const electroClient = registry.getOrCreateClient(
          'biller-electroco',
          'http://electroco.local/v1',
        );
        const aquaClient = registry.getOrCreateClient(
          'biller-aquaco',
          'http://aquaco.local/soap',
        );
        const electroClientAgain = registry.getOrCreateClient(
          'biller-electroco',
          'http://electroco.local/v1',
        );

        expect(electroClient).toBe(electroClientAgain);
        expect(electroClient).not.toBe(aquaClient);

        const electroAgents = electroClient.getAgents();
        const aquaAgents = aquaClient.getAgents();
        expect(electroAgents.httpAgent).not.toBe(aquaAgents.httpAgent);
        expect(electroAgents.httpsAgent).not.toBe(aquaAgents.httpsAgent);
      } finally {
        registry.onModuleDestroy();
      }
    });

    it('keeps a healthy adapter fast and unaffected while another hangs to 10s timeout and a third fails with network error', async () => {
      vi.useFakeTimers();

      const hangingClient = new BillerHttpClient(
        'biller-hanging',
        'http://hanging.local',
        { transport: createAbortAwareHangingTransport() },
      );
      const healthyClient = new BillerHttpClient(
        'biller-healthy',
        'http://healthy.local',
        {
          transport: createDelayedTransport(
            25,
            JSON.stringify({ txnId: 'HEALTHY-1', amount: '120.00' }),
          ),
        },
      );
      const downClient = new BillerHttpClient(
        'biller-down',
        'http://down.local',
        { transport: createFailingTransport('ECONNREFUSED') },
      );

      const hangingAdapter = new StubLiveBillerAdapter(
        'biller-hanging',
        'SOAP_XML',
        hangingClient,
      );
      const healthyAdapter = new StubLiveBillerAdapter(
        'biller-healthy',
        'REST_JSON',
        healthyClient,
      );
      const downAdapter = new StubLiveBillerAdapter(
        'biller-down',
        'ASYNC_REST',
        downClient,
      );

      const completionOrder: string[] = [];

      const hangingPromise = hangingAdapter
        .pay({
          paymentReference: 'PAY-HANG',
          idempotencyKey: 'idem-hang',
          billerId: 'biller-hanging',
          serviceId: 'svc-a',
          customerIdentifier: 'ACC-A',
          amount: '200.00',
          currency: 'EGP',
        })
        .then((res) => {
          completionOrder.push('hanging');
          return res;
        });

      const healthyPromise = healthyAdapter
        .pay({
          paymentReference: 'PAY-HEALTHY',
          idempotencyKey: 'idem-healthy',
          billerId: 'biller-healthy',
          serviceId: 'svc-b',
          customerIdentifier: 'MTR-B',
          amount: '120.00',
          currency: 'EGP',
        })
        .then((res) => {
          completionOrder.push('healthy');
          return res;
        });

      const downPromise = downAdapter
        .pay({
          paymentReference: 'PAY-DOWN',
          idempotencyKey: 'idem-down',
          billerId: 'biller-down',
          serviceId: 'svc-c',
          customerIdentifier: 'MOB-C',
          amount: '50.00',
          currency: 'EGP',
        })
        .then((res) => {
          completionOrder.push('down');
          return res;
        });

      // After only 30ms, healthy & down have already finished while hanging is still waiting
      await vi.advanceTimersByTimeAsync(30);

      const healthyResult = await healthyPromise;
      const downResult = await downPromise;

      expect(healthyResult.status).toBe(BILLER_RESULT_STATUS.Confirmed);
      expect(downResult).toMatchObject({
        status: BILLER_RESULT_STATUS.TechnicalError,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_UNAVAILABLE,
        rawBillerErrorCode: 'ECONNREFUSED',
      });
      expect(completionOrder).not.toContain('hanging');

      // Advance remaining 9,970ms for hanging biller to hit 10,000ms timeout
      await vi.advanceTimersByTimeAsync(9_970);
      const hangingResult = await hangingPromise;

      expect(hangingResult).toMatchObject({
        status: BILLER_RESULT_STATUS.Timeout,
        paymentReference: 'PAY-HANG',
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT,
      });
      expect(completionOrder[completionOrder.length - 1]).toBe('hanging');

      hangingClient.destroy();
      healthyClient.destroy();
      downClient.destroy();
    });

    it('isolates real HTTP socket pools so saturating a hanging biller never blocks concurrent calls to a healthy biller', async () => {
      const degraded = await startLocalServer((_req, _res) => {
        // Deliberately never respond (simulates hung TCP sockets)
      });
      const healthy = await startLocalServer((_req, res) => {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ txnId: 'FAST-TXN', amount: '80.00' }));
        }, 10);
      });

      const registry = new BillerHttpClientRegistry();

      try {
        // Degraded biller has tight socket pool (maxSockets: 2) and 250ms timeout
        const degradedClient = registry.getOrCreateClient(
          'biller-degraded',
          degraded.baseUrl,
          { timeoutMs: 250, maxSockets: 2 },
        );
        const healthyClient = registry.getOrCreateClient(
          'biller-healthy-live',
          healthy.baseUrl,
          { timeoutMs: 2_000, maxSockets: 5 },
        );

        const degradedAdapter = new StubLiveBillerAdapter(
          'biller-degraded',
          'SOAP_XML',
          degradedClient,
        );
        const healthyAdapter = new StubLiveBillerAdapter(
          'biller-healthy-live',
          'REST_JSON',
          healthyClient,
        );

        // Saturate degraded biller with 4 concurrent hanging calls (2x its maxSockets)
        const degradedPromises = Array.from({ length: 4 }, (_, i) =>
          degradedAdapter.pay({
            paymentReference: `PAY-DEG-${i}`,
            idempotencyKey: `idem-deg-${i}`,
            billerId: 'biller-degraded',
            serviceId: 'svc-deg',
            customerIdentifier: `ACC-${i}`,
            amount: '100.00',
            currency: 'EGP',
          }),
        );

        // Simultaneously dispatch 5 concurrent calls to the healthy biller
        const healthyStart = performance.now();
        const healthyResults = await Promise.all(
          Array.from({ length: 5 }, (_, i) =>
            healthyAdapter.pay({
              paymentReference: `PAY-OK-${i}`,
              idempotencyKey: `idem-ok-${i}`,
              billerId: 'biller-healthy-live',
              serviceId: 'svc-ok',
              customerIdentifier: `MTR-${i}`,
              amount: '80.00',
              currency: 'EGP',
            }),
          ),
        );
        const healthyDurationMs = performance.now() - healthyStart;

        // Healthy biller completes rapidly without waiting for degraded biller's 250ms timeout
        expect(healthyDurationMs).toBeLessThan(200);
        for (const res of healthyResults) {
          expect(res.status).toBe(BILLER_RESULT_STATUS.Confirmed);
        }

        // All degraded calls cleanly resolve to canonical Timeout
        const degradedResults = await Promise.all(degradedPromises);
        for (const res of degradedResults) {
          expect(res.status).toBe(BILLER_RESULT_STATUS.Timeout);
        }
      } finally {
        registry.onModuleDestroy();
        await Promise.all([
          closeLocalServer(degraded.server),
          closeLocalServer(healthy.server),
        ]);
      }
    });

    it('translates parse errors and unexpected adapter errors into safe TechnicalError DTOs without leaking internals', async () => {
      const client = new BillerHttpClient(
        'biller-buggy',
        'http://buggy.local',
        { transport: createDelayedTransport(1, '{"due":"50.00"}') },
      );

      const parseErrorAdapter = new StubLiveBillerAdapter(
        'biller-buggy',
        'SOAP_XML',
        client,
        { forceParseError: true },
      );

      const inquiryResult = await parseErrorAdapter.inquire({
        billerId: 'biller-buggy',
        serviceId: 'svc-1',
        customerIdentifier: 'ACC-1',
      });

      expect(inquiryResult).toMatchObject({
        status: BILLER_RESULT_STATUS.TechnicalError,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.INVALID_BILLER_RESPONSE,
        rawBillerErrorCode: 'MALFORMED_XML',
      });
      if (inquiryResult.status === BILLER_RESULT_STATUS.TechnicalError) {
        expect(inquiryResult.customerSafeReason).not.toContain('<broken>');
        expect(inquiryResult.customerSafeReason).not.toContain('MALFORMED_XML');
      }

      const unexpectedErrorAdapter = new StubLiveBillerAdapter(
        'biller-buggy',
        'REST_JSON',
        client,
        { forceUnexpectedError: true },
      );

      const payResult = await unexpectedErrorAdapter.pay({
        paymentReference: 'PAY-UNEXP-1',
        idempotencyKey: 'idem-unexp-1',
        billerId: 'biller-buggy',
        serviceId: 'svc-1',
        customerIdentifier: 'MTR-1',
        amount: '50.00',
        currency: 'EGP',
      });

      expect(payResult).toMatchObject({
        status: BILLER_RESULT_STATUS.TechnicalError,
        paymentReference: 'PAY-UNEXP-1',
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR,
      });
      if (payResult.status === BILLER_RESULT_STATUS.TechnicalError) {
        expect(payResult.customerSafeReason).not.toContain(
          'Sensitive internal DB',
        );
      }

      client.destroy();
    });

    it('rejects invalid monetary inputs before issuing any outbound HTTP call and maps refusal codes safely', async () => {
      const executeSpy = vi.fn(
        async (): Promise<BillerHttpTransportResponse> => ({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ errorCode: 'ERR_BAD_METER' }),
        }),
      );
      const transport: BillerHttpTransport = { execute: executeSpy };
      const client = new BillerHttpClient(
        'biller-validate',
        'http://validate.local',
        { transport },
      );
      const adapter = new StubLiveBillerAdapter(
        'biller-validate',
        'REST_JSON',
        client,
      );

      // Invalid amount ('0.00') must fail validation without calling transport
      await expect(
        adapter.pay({
          paymentReference: 'PAY-BAD-AMT',
          idempotencyKey: 'idem-bad-amt',
          billerId: 'biller-validate',
          serviceId: 'svc-1',
          customerIdentifier: 'MTR-1',
          amount: '0.00',
          currency: 'EGP',
        }),
      ).rejects.toThrow();
      expect(executeSpy).not.toHaveBeenCalled();

      // Valid input reaches transport and maps proprietary ERR_BAD_METER -> canonical Refused
      const refused = await adapter.pay({
        paymentReference: 'PAY-REF-1',
        idempotencyKey: 'idem-ref-1',
        billerId: 'biller-validate',
        serviceId: 'svc-1',
        customerIdentifier: 'MTR-UNKNOWN',
        amount: '75.00',
        currency: 'EGP',
      });
      expect(executeSpy).toHaveBeenCalledTimes(1);
      expect(refused).toMatchObject({
        status: BILLER_RESULT_STATUS.Refused,
        paymentReference: 'PAY-REF-1',
        billerTransactionId: null,
        canonicalErrorCode:
          CANONICAL_BILLER_ERROR_CODES.INVALID_CUSTOMER_IDENTIFIER,
        rawBillerErrorCode: 'ERR_BAD_METER',
      });
      if (refused.status === BILLER_RESULT_STATUS.Refused) {
        expect(refused.customerSafeReason).not.toContain('ERR_BAD_METER');
      }

      client.destroy();
    });

    it('issues strictly 1 outbound HTTP wire request (zero auto-retries) on 5xx, 429, network resets, and timeouts', async () => {
      for (const statusCode of [500, 502, 503, 429]) {
        const executeSpy = vi.fn(
          async (): Promise<BillerHttpTransportResponse> => ({
            statusCode,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: `HTTP_${statusCode}` }),
          }),
        );
        const client = new BillerHttpClient(
          `biller-${statusCode}`,
          'http://biller.local',
          { transport: { execute: executeSpy } },
        );
        const res = await client.post('/pay', { body: '{}' });
        expect(res.statusCode).toBe(statusCode);
        expect(executeSpy).toHaveBeenCalledTimes(1);
        client.destroy();
      }

      const failSpy = vi.fn(async () => {
        throw new BillerHttpNetworkError('biller-reset', 'socket hang up', 'ECONNRESET');
      });
      const resetClient = new BillerHttpClient('biller-reset', 'http://biller.local', {
        transport: { execute: failSpy },
      });
      await expect(resetClient.post('/pay', { body: '{}' })).rejects.toThrow(
        BillerHttpNetworkError,
      );
      expect(failSpy).toHaveBeenCalledTimes(1);
      resetClient.destroy();

      let wireCalls = 0;
      const { server, baseUrl } = await startLocalServer((_req, _res) => {
        wireCalls += 1;
        // Hang until client timeout
      });
      const realTimeoutClient = new BillerHttpClient('real-once', baseUrl, {
        timeoutMs: 80,
      });
      try {
        await expect(realTimeoutClient.post('/pay', { body: '{}' })).rejects.toThrow(
          BillerHttpTimeoutError,
        );
        expect(wireCalls).toBe(1);
      } finally {
        realTimeoutClient.destroy();
        await closeLocalServer(server);
      }
    });

    it('loads BILLER_TIMEOUT_MS config with default 10,000 ms, accepts valid overrides <= 10,000 ms, and rejects invalid values', () => {
      expect(loadBillerTimeoutMs({})).toBe(10_000);
      expect(loadBillerTimeoutMs({ BILLER_TIMEOUT_MS: '   ' })).toBe(10_000);
      expect(loadBillerTimeoutMs({ BILLER_TIMEOUT_MS: '4500' })).toBe(4_500);

      for (const bad of ['0', '-50', '10001', '12.5', 'abc']) {
        expect(() => loadBillerTimeoutMs({ BILLER_TIMEOUT_MS: bad })).toThrow(
          BillerConfigurationError,
        );
      }
    });
  });
});
