import type http from 'node:http';
import {
  DEFAULT_HARD_CASE_2_TIMEOUT_MS,
  ELECTROCO_BILL_CATALOG,
  ELECTROCO_FIXTURES,
} from './fixtures.js';
import {
  delayAbortable,
  getHeaderString,
  readRequestBody,
  sendJson,
  startMockHttpServer,
  type MockBillerServerHandle,
} from './http-server.util.js';

export interface ElectroCoMockOptions {
  readonly host?: string;
  readonly port?: number;
  /** Delay applied to Hard Case 2 timeout triggers (default 12,000 ms). */
  readonly timeoutDelayMs?: number;
}

interface StoredElectroCoPayment {
  readonly paymentReference: string;
  readonly idempotencyKey: string;
  readonly transactionId: string;
  readonly receiptNumber: string;
  readonly amount: string;
  readonly paidAt: string;
}

function isTimeoutTrigger(
  scenario: string | null,
  ...identifiers: Array<string | undefined>
): boolean {
  if (scenario?.toLowerCase() === 'timeout') {
    return true;
  }
  return identifiers.some(
    (id) => typeof id === 'string' && id.toUpperCase().includes('TIMEOUT'),
  );
}

/**
 * Lightweight ElectroCo REST/JSON mock server supporting deterministic triggers:
 * - Immediate success (`MTR-1001`, `MTR-1002`, or any normal meter)
 * - 12-second timeout for Hard Case 2 (`MTR-TIMEOUT`, `*TIMEOUT*`, or `x-mock-scenario: timeout`)
 * - Refusal triggers (`MTR-SUSPENDED`, `MTR-NOTFOUND`, duplicate paymentReference)
 * - Upstream 503 error (`MTR-ERROR` or `x-mock-scenario: 503`)
 */
export async function createElectroCoMockServer(
  options: ElectroCoMockOptions = {},
): Promise<MockBillerServerHandle> {
  const timeoutDelayMs =
    options.timeoutDelayMs ?? DEFAULT_HARD_CASE_2_TIMEOUT_MS;
  const payments = new Map<string, StoredElectroCoPayment>();
  const activeTimers = new Set<NodeJS.Timeout>();
  let sequence = 1;

  const handler = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;
    const method = (req.method ?? 'GET').toUpperCase();
    const scenario = getHeaderString(req, 'x-mock-scenario');

    if (method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { status: 'ok', service: 'electroco-mock' });
      return;
    }

    if (method === 'POST' && pathname === '/__mock/reset') {
      payments.clear();
      sequence = 1;
      sendJson(res, 200, { reset: true });
      return;
    }

    // POST /bills/inquire (or /api/v1/bills/inquire)
    if (method === 'POST' && pathname.endsWith('/bills/inquire')) {
      const rawBody = await readRequestBody(req);
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        sendJson(res, 400, {
          status: 'REFUSED',
          errorCode: 'ELC_INVALID_REQUEST',
        });
        return;
      }

      const meterNumber =
        typeof body.meterNumber === 'string' ? body.meterNumber.trim() : '';

      if (isTimeoutTrigger(scenario, meterNumber)) {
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

      if (
        scenario === '503' ||
        meterNumber === ELECTROCO_FIXTURES.MTR_UPSTREAM_ERROR
      ) {
        sendJson(res, 503, { errorCode: 'ELC_UPSTREAM_DOWN' });
        return;
      }

      if (meterNumber === ELECTROCO_FIXTURES.MTR_SUSPENDED) {
        sendJson(res, 422, {
          status: 'REFUSED',
          errorCode: 'ELC_METER_SUSPENDED',
        });
        return;
      }

      if (
        meterNumber === ELECTROCO_FIXTURES.MTR_NOT_FOUND ||
        meterNumber.toUpperCase().startsWith('MTR-404')
      ) {
        sendJson(res, 404, {
          status: 'REFUSED',
          errorCode: 'ELC_METER_NOT_FOUND',
        });
        return;
      }

      const fixture = ELECTROCO_BILL_CATALOG[meterNumber] ?? {
        meterNumber,
        customerName: 'ElectroCo Subscriber',
        dueAmount: '200.00',
        minimumAmount: '50.00',
        maximumAmount: '200.00',
        allowsPartialPayment: true,
        allowsOverpayment: false,
        dueDate: '2026-12-31',
      };

      sendJson(res, 200, {
        status: 'CONFIRMED',
        meterNumber: fixture.meterNumber,
        customerName: fixture.customerName,
        dueAmount: fixture.dueAmount,
        minimumAmount: fixture.minimumAmount,
        maximumAmount: fixture.maximumAmount,
        allowsPartialPayment: fixture.allowsPartialPayment,
        allowsOverpayment: fixture.allowsOverpayment,
        dueDate: fixture.dueDate,
        inquiryReference: `ELC-INQ-${sequence++}`,
      });
      return;
    }

    // POST /payments (or /api/v1/payments)
    if (method === 'POST' && pathname.endsWith('/payments')) {
      const rawBody = await readRequestBody(req);
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        sendJson(res, 400, {
          status: 'REFUSED',
          errorCode: 'ELC_INVALID_REQUEST',
        });
        return;
      }

      const meterNumber =
        typeof body.meterNumber === 'string' ? body.meterNumber.trim() : '';
      const paymentReference =
        typeof body.paymentReference === 'string'
          ? body.paymentReference.trim()
          : '';
      const idempotencyKey =
        typeof body.idempotencyKey === 'string'
          ? body.idempotencyKey.trim()
          : (getHeaderString(req, 'idempotency-key') ?? '');
      const amount =
        typeof body.amount === 'string' ? body.amount.trim() : '0.00';

      if (isTimeoutTrigger(scenario, meterNumber, paymentReference)) {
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

      if (
        scenario === '503' ||
        meterNumber === ELECTROCO_FIXTURES.MTR_UPSTREAM_ERROR
      ) {
        sendJson(res, 503, { errorCode: 'ELC_UPSTREAM_DOWN' });
        return;
      }

      if (meterNumber === ELECTROCO_FIXTURES.MTR_SUSPENDED) {
        sendJson(res, 422, {
          status: 'REFUSED',
          errorCode: 'ELC_METER_SUSPENDED',
        });
        return;
      }

      if (
        meterNumber === ELECTROCO_FIXTURES.MTR_NOT_FOUND ||
        meterNumber.toUpperCase().startsWith('MTR-404')
      ) {
        sendJson(res, 404, {
          status: 'REFUSED',
          errorCode: 'ELC_METER_NOT_FOUND',
        });
        return;
      }

      const existing = payments.get(paymentReference);
      if (existing) {
        if (existing.idempotencyKey === idempotencyKey) {
          sendJson(res, 200, {
            status: 'CONFIRMED',
            transactionId: existing.transactionId,
            receiptNumber: existing.receiptNumber,
            amount: existing.amount,
            paidAt: existing.paidAt,
          });
          return;
        }

        sendJson(res, 409, {
          status: 'REFUSED',
          errorCode: 'ELC_DUPLICATE_PAYMENT',
          transactionId: existing.transactionId,
        });
        return;
      }

      const seq = sequence++;
      const stored: StoredElectroCoPayment = {
        paymentReference,
        idempotencyKey,
        transactionId: `ELC-TXN-${String(seq).padStart(6, '0')}`,
        receiptNumber: `ELC-RCP-${String(seq).padStart(6, '0')}`,
        amount,
        paidAt: new Date().toISOString(),
      };
      payments.set(paymentReference, stored);

      sendJson(res, 200, {
        status: 'CONFIRMED',
        transactionId: stored.transactionId,
        receiptNumber: stored.receiptNumber,
        amount: stored.amount,
        paidAt: stored.paidAt,
      });
      return;
    }

    // GET /payments/:paymentReference
    const requeryMatch = /\/payments\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && requeryMatch) {
      const paymentReference = decodeURIComponent(requeryMatch[1]!);

      if (isTimeoutTrigger(scenario, paymentReference)) {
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

      if (scenario === '503') {
        sendJson(res, 503, { errorCode: 'ELC_UPSTREAM_DOWN' });
        return;
      }

      const stored = payments.get(paymentReference);
      if (!stored) {
        sendJson(res, 404, {
          status: 'REFUSED',
          errorCode: 'ELC_PAYMENT_NOT_FOUND',
        });
        return;
      }

      sendJson(res, 200, {
        status: 'CONFIRMED',
        transactionId: stored.transactionId,
        receiptNumber: stored.receiptNumber,
        amount: stored.amount,
        paidAt: stored.paidAt,
      });
      return;
    }

    sendJson(res, 404, { errorCode: 'MOCK_ROUTE_NOT_FOUND' });
  };

  return startMockHttpServer({
    name: 'electroco-mock',
    host: options.host,
    port: options.port,
    activeTimers,
    onReset: () => {
      payments.clear();
      sequence = 1;
    },
    handler,
  });
}
