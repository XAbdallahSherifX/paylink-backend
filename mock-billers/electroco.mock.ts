import crypto from 'node:crypto';
import type http from 'node:http';
import { Decimal } from 'decimal.js';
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

const MockDecimal = Decimal.clone({
  precision: 24,
  rounding: Decimal.ROUND_HALF_UP,
});

export const DEFAULT_ELECTROCO_V2_MOCK_SIGNING_SECRET =
  'paylink-dev-electroco-v2-signing-secret';

export interface ElectroCoMockOptions {
  readonly host?: string;
  readonly port?: number;
  /** Delay applied to Hard Case 2 timeout triggers (default 12,000 ms). */
  readonly timeoutDelayMs?: number;
  /** Shared HMAC-SHA256 secret used to authenticate API v2 requests. */
  readonly signingSecret?: string;
}

interface StoredElectroCoPayment {
  readonly merchantRef: string;
  readonly clientIdempotencyId: string;
  readonly providerTxId: string;
  readonly providerReceiptNo: string;
  readonly amountPiasters: number;
  readonly settledAt: string;
}

function egpStringToPiasters(egpAmount: string): number {
  const piasters = new MockDecimal(egpAmount).times(100);
  if (!piasters.isInteger() || piasters.isNegative()) {
    throw new RangeError(
      `Invalid EGP amount for ElectroCo v2 piaster conversion: "${egpAmount}"`,
    );
  }
  return piasters.toNumber();
}

function verifyElectroCoV2Signature(
  req: http.IncomingMessage,
  method: string,
  pathname: string,
  rawBody: string,
  signingSecret: string,
): boolean {
  const providedSig = getHeaderString(req, 'x-electroco-signature')?.trim();
  const timestamp = getHeaderString(req, 'x-electroco-timestamp')?.trim();

  if (!providedSig || !timestamp || !/^[0-9a-fA-F]+$/.test(providedSig)) {
    return false;
  }

  const canonicalPayload = `${method.toUpperCase()}\n${pathname}\n${timestamp}\n${rawBody}`;
  const expectedSig = crypto
    .createHmac('sha256', signingSecret)
    .update(canonicalPayload)
    .digest('hex');

  const providedBuf = Buffer.from(providedSig.toLowerCase(), 'hex');
  const expectedBuf = Buffer.from(expectedSig, 'hex');

  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(providedBuf, expectedBuf);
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
 * Lightweight ElectroCo API v2 REST/JSON mock server supporting:
 * - Renamed v2 endpoints & snake_case wire fields
 * - Exact integer piaster amounts (zero IEEE-754 floating-point math)
 * - Mandatory HMAC-SHA256 request signature verification on every call
 * - Deterministic triggers:
 *   - Immediate success (`MTR-1001`, `MTR-1002`, or any normal meter)
 *   - 12-second timeout for Hard Case 2 (`MTR-TIMEOUT`, `*TIMEOUT*`, or `x-mock-scenario: timeout`)
 *   - Refusal triggers (`MTR-SUSPENDED`, `MTR-NOTFOUND`, duplicate merchant_ref)
 *   - Upstream 503 error (`MTR-ERROR` or `x-mock-scenario: 503`)
 */
export async function createElectroCoMockServer(
  options: ElectroCoMockOptions = {},
): Promise<MockBillerServerHandle> {
  const timeoutDelayMs =
    options.timeoutDelayMs ?? DEFAULT_HARD_CASE_2_TIMEOUT_MS;
  const signingSecret =
    options.signingSecret?.trim() ||
    process.env.ELECTROCO_SIGNING_SECRET?.trim() ||
    DEFAULT_ELECTROCO_V2_MOCK_SIGNING_SECRET;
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
      sendJson(res, 200, {
        status: 'ok',
        service: 'electroco-mock',
        apiVersion: 'v2',
      });
      return;
    }

    if (method === 'POST' && pathname === '/__mock/reset') {
      payments.clear();
      sequence = 1;
      sendJson(res, 200, { reset: true });
      return;
    }

    // POST /v2/meters/lookup
    if (method === 'POST' && pathname.endsWith('/v2/meters/lookup')) {
      const rawBody = await readRequestBody(req);
      if (
        !verifyElectroCoV2Signature(
          req,
          method,
          pathname,
          rawBody,
          signingSecret,
        )
      ) {
        sendJson(res, 401, {
          tx_status: 'REFUSED',
          err_code: 'ELC_INVALID_SIGNATURE',
        });
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        sendJson(res, 400, {
          tx_status: 'REFUSED',
          err_code: 'ELC_INVALID_REQUEST',
        });
        return;
      }

      const meterId =
        typeof body.meter_id === 'string' ? body.meter_id.trim() : '';

      if (isTimeoutTrigger(scenario, meterId)) {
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
        meterId === ELECTROCO_FIXTURES.MTR_UPSTREAM_ERROR
      ) {
        sendJson(res, 503, { err_code: 'ELC_UPSTREAM_DOWN' });
        return;
      }

      if (meterId === ELECTROCO_FIXTURES.MTR_SUSPENDED) {
        sendJson(res, 422, {
          tx_status: 'REFUSED',
          err_code: 'ELC_METER_SUSPENDED',
        });
        return;
      }

      if (
        meterId === ELECTROCO_FIXTURES.MTR_NOT_FOUND ||
        meterId.toUpperCase().startsWith('MTR-404')
      ) {
        sendJson(res, 404, {
          tx_status: 'REFUSED',
          err_code: 'ELC_METER_NOT_FOUND',
        });
        return;
      }

      const fixture = ELECTROCO_BILL_CATALOG[meterId] ?? {
        meterNumber: meterId,
        customerName: 'ElectroCo Subscriber',
        dueAmount: '200.00',
        minimumAmount: '50.00',
        maximumAmount: '200.00',
        allowsPartialPayment: true,
        allowsOverpayment: false,
        dueDate: '2026-12-31',
      };

      sendJson(res, 200, {
        tx_status: 'CONFIRMED',
        meter_id: fixture.meterNumber,
        subscriber_name: fixture.customerName,
        due_amount_piasters: egpStringToPiasters(fixture.dueAmount),
        min_amount_piasters: egpStringToPiasters(fixture.minimumAmount),
        max_amount_piasters: egpStringToPiasters(fixture.maximumAmount),
        partial_allowed: fixture.allowsPartialPayment,
        overpay_allowed: fixture.allowsOverpayment,
        bill_due_date: fixture.dueDate,
        lookup_ref: `ELC-V2-INQ-${sequence++}`,
      });
      return;
    }

    // POST /v2/transactions/settle
    if (method === 'POST' && pathname.endsWith('/v2/transactions/settle')) {
      const rawBody = await readRequestBody(req);
      if (
        !verifyElectroCoV2Signature(
          req,
          method,
          pathname,
          rawBody,
          signingSecret,
        )
      ) {
        sendJson(res, 401, {
          tx_status: 'REFUSED',
          err_code: 'ELC_INVALID_SIGNATURE',
        });
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        sendJson(res, 400, {
          tx_status: 'REFUSED',
          err_code: 'ELC_INVALID_REQUEST',
        });
        return;
      }

      const meterId =
        typeof body.meter_id === 'string' ? body.meter_id.trim() : '';
      const merchantRef =
        typeof body.merchant_ref === 'string' ? body.merchant_ref.trim() : '';
      const clientIdempotencyId =
        typeof body.client_idempotency_id === 'string'
          ? body.client_idempotency_id.trim()
          : (getHeaderString(req, 'idempotency-key') ?? '');
      const rawAmountPiasters = body.amount_piasters;

      if (
        typeof rawAmountPiasters !== 'number' ||
        !Number.isInteger(rawAmountPiasters) ||
        rawAmountPiasters < 0
      ) {
        sendJson(res, 422, {
          tx_status: 'REFUSED',
          err_code: 'ELC_INVALID_AMOUNT',
        });
        return;
      }
      const amountPiasters = rawAmountPiasters;

      if (isTimeoutTrigger(scenario, meterId, merchantRef)) {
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
        meterId === ELECTROCO_FIXTURES.MTR_UPSTREAM_ERROR
      ) {
        sendJson(res, 503, { err_code: 'ELC_UPSTREAM_DOWN' });
        return;
      }

      if (meterId === ELECTROCO_FIXTURES.MTR_SUSPENDED) {
        sendJson(res, 422, {
          tx_status: 'REFUSED',
          err_code: 'ELC_METER_SUSPENDED',
        });
        return;
      }

      if (
        meterId === ELECTROCO_FIXTURES.MTR_NOT_FOUND ||
        meterId.toUpperCase().startsWith('MTR-404')
      ) {
        sendJson(res, 404, {
          tx_status: 'REFUSED',
          err_code: 'ELC_METER_NOT_FOUND',
        });
        return;
      }

      const existing = payments.get(merchantRef);
      if (existing) {
        if (existing.clientIdempotencyId === clientIdempotencyId) {
          sendJson(res, 200, {
            tx_status: 'CONFIRMED',
            provider_tx_id: existing.providerTxId,
            provider_receipt_no: existing.providerReceiptNo,
            settled_amount_piasters: existing.amountPiasters,
            settled_at: existing.settledAt,
          });
          return;
        }

        sendJson(res, 409, {
          tx_status: 'REFUSED',
          err_code: 'ELC_DUPLICATE_PAYMENT',
          provider_tx_id: existing.providerTxId,
        });
        return;
      }

      const seq = sequence++;
      const stored: StoredElectroCoPayment = {
        merchantRef,
        clientIdempotencyId,
        providerTxId: `ELC-V2-TXN-${String(seq).padStart(6, '0')}`,
        providerReceiptNo: `ELC-V2-RCP-${String(seq).padStart(6, '0')}`,
        amountPiasters,
        settledAt: new Date().toISOString(),
      };
      payments.set(merchantRef, stored);

      sendJson(res, 200, {
        tx_status: 'CONFIRMED',
        provider_tx_id: stored.providerTxId,
        provider_receipt_no: stored.providerReceiptNo,
        settled_amount_piasters: stored.amountPiasters,
        settled_at: stored.settledAt,
      });
      return;
    }

    // GET /v2/transactions/:merchantRef
    const requeryMatch = /\/v2\/transactions\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && requeryMatch) {
      if (
        !verifyElectroCoV2Signature(req, method, pathname, '', signingSecret)
      ) {
        sendJson(res, 401, {
          tx_status: 'REFUSED',
          err_code: 'ELC_INVALID_SIGNATURE',
        });
        return;
      }

      const merchantRef = decodeURIComponent(requeryMatch[1]!);

      if (isTimeoutTrigger(scenario, merchantRef)) {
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
        sendJson(res, 503, { err_code: 'ELC_UPSTREAM_DOWN' });
        return;
      }

      const stored = payments.get(merchantRef);
      if (!stored) {
        sendJson(res, 404, {
          tx_status: 'REFUSED',
          err_code: 'ELC_PAYMENT_NOT_FOUND',
        });
        return;
      }

      sendJson(res, 200, {
        tx_status: 'CONFIRMED',
        provider_tx_id: stored.providerTxId,
        provider_receipt_no: stored.providerReceiptNo,
        settled_amount_piasters: stored.amountPiasters,
        settled_at: stored.settledAt,
      });
      return;
    }

    sendJson(res, 404, { err_code: 'MOCK_ROUTE_NOT_FOUND' });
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
