import crypto from 'node:crypto';
import type http from 'node:http';
import {
  DEFAULT_HARD_CASE_2_TIMEOUT_MS,
  DEFAULT_TOPUPNET_WEBHOOK_SECRET,
  TOPUPNET_FIXTURES,
} from './fixtures.js';
import {
  delayAbortable,
  getHeaderString,
  postWebhookCallback,
  readRequestBody,
  sendJson,
  startMockHttpServer,
  type MockBillerServerHandle,
} from './http-server.util.js';

export interface TopUpNetMockOptions {
  readonly host?: string;
  readonly port?: number;
  /** Shared secret used to HMAC-SHA256 sign emitted webhook callbacks. */
  readonly webhookSecret?: string;
  /** Default PayLink webhook URL receiving asynchronous callbacks. */
  readonly callbackUrl?: string;
  /** Delay before emitting the first async callback (default 100 ms). */
  readonly callbackDelayMs?: number;
  /** Number of duplicate callbacks emitted for Hard Case 6 (default 2). */
  readonly duplicateCallbackCount?: number;
  /** Interval between duplicate callbacks in ms (default 50 ms). */
  readonly duplicateCallbackIntervalMs?: number;
  /** Delay applied to Hard Case 2 timeout triggers (default 12,000 ms). */
  readonly timeoutDelayMs?: number;
}

interface StoredTopUpRecord {
  readonly paymentReference: string;
  readonly topupId: string;
  readonly receiptNumber: string;
  readonly amount: string;
  status: 'PENDING' | 'DELIVERED' | 'FAILED';
  errorCode?: string;
  completedAt?: string;
}

function signCallbackBody(rawBody: string, secret: string): string {
  const hex = crypto
    .createHmac('sha256', secret)
    .update(Buffer.from(rawBody, 'utf8'))
    .digest('hex');
  return `sha256=${hex}`;
}

function isTimeoutTrigger(
  scenario: string | null,
  msisdn: string,
  paymentReference: string,
): boolean {
  if (scenario?.toLowerCase() === 'timeout') {
    return true;
  }
  return (
    msisdn === TOPUPNET_FIXTURES.MSISDN_TIMEOUT ||
    msisdn.toUpperCase().includes('TIMEOUT') ||
    paymentReference.toUpperCase().includes('TIMEOUT')
  );
}

/**
 * Lightweight TopUpNet async REST/JSON + HMAC-SHA256 callback emitter mock server.
 *
 * Deterministic triggers:
 * - Normal async payment (`+201001234567`): returns HTTP 202 `ACCEPTED`, then emits 1 valid HMAC-signed `{ paymentReference, result: 'success', billerTransactionId }` callback.
 * - Hard Case 6 duplicate callbacks (`+201000000006`, `*DUP_CALLBACK*`, `*DUPLICATE_CALLBACK*`, or `x-mock-scenario: duplicate-callback`):
 *   emits the identical HMAC-signed `{ result: 'success' }` callback twice.
 * - Invalid signature callback (`*BAD_SIG*` or `x-mock-scenario: invalid-signature`): emits callback with forged HMAC signature.
 * - Async refusal callback (`+201000000500`, `*ASYNC_FAIL*`, or `x-mock-scenario: async-refuse`): emits HMAC-signed `{ paymentReference, result: 'failed', billerTransactionId, errorCode }` callback.
 * - Lost/silent callback (`*NO_CALLBACK*` or `x-mock-scenario: no-callback`): skips callback while `GET /topups/:ref` resolves `DELIVERED`.
 * - Hard Case 2 12-second timeout (`+201000000012`, `*TIMEOUT*`, or `x-mock-scenario: timeout`).
 */
export async function createTopUpNetMockServer(
  options: TopUpNetMockOptions = {},
): Promise<MockBillerServerHandle> {
  const webhookSecret =
    options.webhookSecret ?? DEFAULT_TOPUPNET_WEBHOOK_SECRET;
  const defaultCallbackUrl = options.callbackUrl;
  const callbackDelayMs = options.callbackDelayMs ?? 100;
  const duplicateCallbackCount = options.duplicateCallbackCount ?? 2;
  const duplicateCallbackIntervalMs = options.duplicateCallbackIntervalMs ?? 50;
  const timeoutDelayMs =
    options.timeoutDelayMs ?? DEFAULT_HARD_CASE_2_TIMEOUT_MS;

  const records = new Map<string, StoredTopUpRecord>();
  const activeTimers = new Set<NodeJS.Timeout>();
  let sequence = 1;

  const scheduleTimer = (delayMs: number, fn: () => void): void => {
    const timer = setTimeout(() => {
      activeTimers.delete(timer);
      fn();
    }, delayMs);
    activeTimers.add(timer);
  };

  const handler = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;
    const method = (req.method ?? 'GET').toUpperCase();
    const scenario = getHeaderString(req, 'x-mock-scenario');

    if (method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { status: 'ok', service: 'topupnet-mock' });
      return;
    }

    if (method === 'POST' && pathname === '/__mock/reset') {
      for (const timer of activeTimers) {
        clearTimeout(timer);
      }
      activeTimers.clear();
      records.clear();
      sequence = 1;
      sendJson(res, 200, { reset: true });
      return;
    }

    // POST /topups/inquire
    if (method === 'POST' && pathname.endsWith('/topups/inquire')) {
      const rawBody = await readRequestBody(req);
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        sendJson(res, 400, { status: 'REFUSED', errorCode: 'TUN_BAD_REQUEST' });
        return;
      }

      const msisdn = typeof body.msisdn === 'string' ? body.msisdn.trim() : '';

      if (isTimeoutTrigger(scenario, msisdn, '')) {
        const completed = await delayAbortable(
          timeoutDelayMs,
          req,
          res,
          activeTimers,
        );
        if (!completed) {
          return;
        }
      }

      if (msisdn === TOPUPNET_FIXTURES.MSISDN_INVALID) {
        sendJson(res, 422, {
          status: 'REFUSED',
          errorCode: 'TUN_INVALID_MSISDN',
        });
        return;
      }

      if (msisdn === TOPUPNET_FIXTURES.MSISDN_SUSPENDED) {
        sendJson(res, 422, {
          status: 'REFUSED',
          errorCode: 'TUN_LINE_SUSPENDED',
        });
        return;
      }

      sendJson(res, 200, {
        status: 'CONFIRMED',
        msisdn,
        subscriberName: 'TopUpNet Prepaid Line',
        dueAmount: '0.00',
        minimumAmount: '10.00',
        maximumAmount: '1000.00',
        allowsPartialPayment: true,
        allowsOverpayment: true,
      });
      return;
    }

    // POST /topups (async accept + webhook callback emission)
    if (method === 'POST' && pathname.endsWith('/topups')) {
      const rawBody = await readRequestBody(req);
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        sendJson(res, 400, { status: 'REFUSED', errorCode: 'TUN_BAD_REQUEST' });
        return;
      }

      const msisdn = typeof body.msisdn === 'string' ? body.msisdn.trim() : '';
      const paymentReference =
        typeof body.paymentReference === 'string'
          ? body.paymentReference.trim()
          : '';
      const amount =
        typeof body.amount === 'string' ? body.amount.trim() : '0.00';

      if (isTimeoutTrigger(scenario, msisdn, paymentReference)) {
        const completed = await delayAbortable(
          timeoutDelayMs,
          req,
          res,
          activeTimers,
        );
        if (!completed) {
          return;
        }
      }

      if (msisdn === TOPUPNET_FIXTURES.MSISDN_INVALID) {
        sendJson(res, 422, {
          status: 'REFUSED',
          errorCode: 'TUN_INVALID_MSISDN',
        });
        return;
      }

      if (msisdn === TOPUPNET_FIXTURES.MSISDN_SUSPENDED) {
        sendJson(res, 422, {
          status: 'REFUSED',
          errorCode: 'TUN_LINE_SUSPENDED',
        });
        return;
      }

      const seq = sequence++;
      const topupId = `TUN-TXN-${String(seq).padStart(6, '0')}`;
      const receiptNumber = `TUN-RCP-${String(seq).padStart(6, '0')}`;
      const acceptedAt = new Date().toISOString();

      const upperRef = paymentReference.toUpperCase();
      const lowerScenario = scenario?.toLowerCase() ?? '';

      const isNoCallback =
        lowerScenario === 'no-callback' || upperRef.includes('NO_CALLBACK');
      const isDuplicateCallback =
        lowerScenario === 'duplicate-callback' ||
        msisdn === TOPUPNET_FIXTURES.MSISDN_DUPLICATE_CALLBACK ||
        upperRef.includes('DUP_CALLBACK') ||
        upperRef.includes('DUPLICATE_CALLBACK');
      const isAsyncRefuse =
        lowerScenario === 'async-refuse' ||
        msisdn === TOPUPNET_FIXTURES.MSISDN_ASYNC_REFUSE ||
        upperRef.includes('ASYNC_FAIL');
      const isBadSignature =
        lowerScenario === 'invalid-signature' || upperRef.includes('BAD_SIG');

      const record: StoredTopUpRecord = {
        paymentReference,
        topupId,
        receiptNumber,
        amount,
        status: isNoCallback ? 'DELIVERED' : 'PENDING',
        ...(isNoCallback ? { completedAt: acceptedAt } : {}),
      };
      records.set(paymentReference, record);

      // Respond immediately with HTTP 202 Accepted
      sendJson(res, 202, {
        status: 'ACCEPTED',
        topupId,
        amount,
        acceptedAt,
      });

      const targetCallbackUrl =
        getHeaderString(req, 'x-callback-url') ?? defaultCallbackUrl;

      if (isNoCallback || !targetCallbackUrl) {
        return;
      }

      const completedAt = new Date().toISOString();
      const callbackPayload = isAsyncRefuse
        ? {
            paymentReference,
            result: 'failed' as const,
            billerTransactionId: topupId,
            errorCode: 'TUN_LINE_SUSPENDED',
          }
        : {
            paymentReference,
            result: 'success' as const,
            billerTransactionId: topupId,
          };

      const callbackRawBody = JSON.stringify(callbackPayload);
      const signature = isBadSignature
        ? signCallbackBody(callbackRawBody, 'forged-wrong-secret')
        : signCallbackBody(callbackRawBody, webhookSecret);

      const emitCount = isDuplicateCallback ? duplicateCallbackCount : 1;

      for (let attempt = 0; attempt < emitCount; attempt++) {
        const delay = callbackDelayMs + attempt * duplicateCallbackIntervalMs;
        scheduleTimer(delay, () => {
          if (isAsyncRefuse) {
            record.status = 'FAILED';
            record.errorCode = 'TUN_LINE_SUSPENDED';
            record.completedAt = completedAt;
          } else {
            record.status = 'DELIVERED';
            record.completedAt = completedAt;
          }

          void postWebhookCallback(targetCallbackUrl, callbackRawBody, {
            'x-topupnet-signature': signature,
          });
        });
      }
      return;
    }

    // GET /topups/:paymentReference
    const requeryMatch = /\/topups\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && requeryMatch) {
      const paymentReference = decodeURIComponent(requeryMatch[1]!);

      if (isTimeoutTrigger(scenario, '', paymentReference)) {
        const completed = await delayAbortable(
          timeoutDelayMs,
          req,
          res,
          activeTimers,
        );
        if (!completed) {
          return;
        }
      }

      const record = records.get(paymentReference);
      if (!record) {
        sendJson(res, 404, {
          status: 'REFUSED',
          errorCode: 'TUN_TOPUP_NOT_FOUND',
        });
        return;
      }

      if (record.status === 'FAILED') {
        sendJson(res, 200, {
          status: 'FAILED',
          topupId: record.topupId,
          errorCode: record.errorCode ?? 'TUN_LINE_SUSPENDED',
        });
        return;
      }

      if (record.status === 'DELIVERED') {
        sendJson(res, 200, {
          status: 'DELIVERED',
          topupId: record.topupId,
          receiptNumber: record.receiptNumber,
          amount: record.amount,
          completedAt: record.completedAt ?? new Date().toISOString(),
        });
        return;
      }

      sendJson(res, 200, {
        status: 'PENDING',
        topupId: record.topupId,
        amount: record.amount,
      });
      return;
    }

    sendJson(res, 404, { errorCode: 'MOCK_ROUTE_NOT_FOUND' });
  };

  return startMockHttpServer({
    name: 'topupnet-mock',
    host: options.host,
    port: options.port,
    activeTimers,
    onReset: () => {
      records.clear();
      sequence = 1;
    },
    handler,
  });
}
