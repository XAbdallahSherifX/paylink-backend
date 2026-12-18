import crypto from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test } from '@nestjs/testing';
import { vi } from 'vitest';
import type { DrizzleDb } from '../../../database/db.types.js';
import type { BillerAdapter } from '../../../database/schema/index.js';
import { createElectroCoMockServer } from '../../../../mock-billers/electroco.mock.js';
import { ElectroCoAdapter } from '../adapters/electroco/electroco.adapter.js';
import {
  DEFAULT_DEV_ELECTROCO_V2_SIGNING_SECRET,
  DEFAULT_ELECTROCO_V1_CONFIG,
  DEFAULT_ELECTROCO_V2_CONFIG,
  ELECTROCO_CONFIG,
  egpToPiasters,
  loadElectroCoConfig,
  piastersToEgp,
  type ElectroCoConfig,
} from '../adapters/electroco/electroco.config.js';
import { BillerIntegrationModule } from '../biller-integration.module.js';
import { BILLER_RESULT_STATUS } from '../dto/biller-result.dto.js';
import { CANONICAL_BILLER_ERROR_CODES } from '../errors/biller-error.types.js';
import { BillerConfigurationError } from '../errors/biller-integration.errors.js';
import { BillerAdapterFactory } from '../factory/biller-adapter.factory.js';
import { BillerHttpClient } from '../http/biller-http.client.js';
import type {
  BillerHttpTransport,
  BillerHttpTransportRequest,
  BillerHttpTransportResponse,
} from '../http/biller-http-client.types.js';
import { BillerAdapterRepository } from '../repositories/biller-adapter.repository.js';

function createMockTransport(
  handler: (
    req: BillerHttpTransportRequest,
  ) => Promise<BillerHttpTransportResponse> | BillerHttpTransportResponse,
): {
  transport: BillerHttpTransport;
  executeSpy: ReturnType<typeof vi.fn>;
} {
  const executeSpy = vi.fn(
    async (
      req: BillerHttpTransportRequest,
    ): Promise<BillerHttpTransportResponse> => handler(req),
  );
  return {
    transport: { execute: executeSpy },
    executeSpy,
  };
}

function expectedHmac(
  secret: string,
  method: string,
  path: string,
  timestamp: string,
  body: string,
): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`${method.toUpperCase()}\n${path}\n${timestamp}\n${body}`)
    .digest('hex');
}

describe('ElectroCoAdapter (Phase 2 API v2 — Isolated Change Request)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('Exact decimal currency conversion helpers (EGP <-> piasters)', () => {
    it('converts EGP DECIMAL(19, 2) strings to exact integer piasters without IEEE-754 drift', () => {
      // Classic IEEE-754 float multiplication traps: 19.99 * 100 = 1998.9999999999998, 1.15 * 100 = 114.99999999999999
      expect(egpToPiasters('19.99')).toBe(1999);
      expect(egpToPiasters('1.15')).toBe(115);
      expect(egpToPiasters('0.10')).toBe(10);
      expect(egpToPiasters('0.30')).toBe(30);
      expect(egpToPiasters('350.25')).toBe(35025);
      expect(egpToPiasters('0.00')).toBe(0);

      expect(() => egpToPiasters('-1.00')).toThrow(RangeError);
      expect(() => egpToPiasters('10.005')).toThrow(RangeError);
    });

    it('converts integer piasters back to exact DECIMAL(19, 2) EGP strings without float drift', () => {
      expect(piastersToEgp(1999)).toBe('19.99');
      expect(piastersToEgp(115)).toBe('1.15');
      expect(piastersToEgp(30)).toBe('0.30');
      expect(piastersToEgp(42550)).toBe('425.50');
      expect(piastersToEgp(0)).toBe('0.00');
      expect(piastersToEgp('123456')).toBe('1234.56');

      expect(() => piastersToEgp(-1)).toThrow(RangeError);
      expect(() => piastersToEgp(12.5)).toThrow(RangeError);
      expect(() => piastersToEgp(Number.NaN)).toThrow(RangeError);
    });
  });

  describe('API v2 active default: renamed fields, piaster integers, and mandatory HMAC signing', () => {
    it('performs signed v2 bill inquiry by meter_id and converts piaster integers to exact canonical EGP strings', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-18T00:00:00.000Z'));

      let capturedReq: BillerHttpTransportRequest | undefined;
      const { transport } = createMockTransport((req) => {
        capturedReq = req;
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            tx_status: 'CONFIRMED',
            meter_id: 'MTR-900100',
            subscriber_name: 'Nadia Mansour',
            due_amount_piasters: 35025,
            min_amount_piasters: 5000,
            max_amount_piasters: 35025,
            partial_allowed: true,
            overpay_allowed: false,
            bill_due_date: '2026-12-25',
            lookup_ref: 'ELC-V2-INQ-77',
          }),
        };
      });

      const client = new BillerHttpClient(
        'biller-electroco',
        'http://electroco.local',
        { transport },
      );
      // Uses default config (now v2!)
      const adapter = new ElectroCoAdapter({
        billerId: 'biller-electroco',
        httpClient: client,
      });

      const result = await adapter.inquire({
        billerId: 'biller-electroco',
        serviceId: 'svc-elec',
        customerIdentifier: 'MTR-900100',
      });

      expect(capturedReq?.method).toBe('POST');
      expect(capturedReq?.url.toString()).toBe(
        'http://electroco.local/v2/meters/lookup',
      );
      expect(capturedReq?.headers['x-electroco-api-version']).toBe('v2');
      expect(JSON.parse(capturedReq?.body ?? '{}')).toEqual({
        meter_id: 'MTR-900100',
      });

      const expectedTs = '2026-12-18T00:00:00.000Z';
      expect(capturedReq?.headers['x-electroco-timestamp']).toBe(expectedTs);
      expect(capturedReq?.headers['x-electroco-signature']).toBe(
        expectedHmac(
          DEFAULT_DEV_ELECTROCO_V2_SIGNING_SECRET,
          'POST',
          '/v2/meters/lookup',
          expectedTs,
          capturedReq?.body ?? '',
        ),
      );

      expect(result).toEqual({
        status: BILLER_RESULT_STATUS.Confirmed,
        customerIdentifier: 'MTR-900100',
        customerName: 'Nadia Mansour',
        dueAmount: '350.25',
        currency: 'EGP',
        minimumAmount: '50.00',
        maximumAmount: '350.25',
        allowsPartialPayment: true,
        allowsOverpayment: false,
        dueDate: '2026-12-25',
        billerInquiryReference: 'ELC-V2-INQ-77',
      });

      client.destroy();
    });

    it('performs signed v2 payment with renamed fields and exact EGP-to-piaster integer conversion (zero IEEE-754 drift)', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-18T00:10:00.000Z'));

      let capturedReq: BillerHttpTransportRequest | undefined;
      const { transport } = createMockTransport((req) => {
        capturedReq = req;
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            tx_status: 'CONFIRMED',
            provider_tx_id: 'ELC-V2-TXN-20261218-01',
            provider_receipt_no: 'ELC-V2-RCP-8881',
            settled_amount_piasters: 1999,
            settled_at: '2026-12-18T00:10:00.000Z',
          }),
        };
      });

      const client = new BillerHttpClient(
        'biller-electroco',
        'http://electroco.local',
        { transport },
      );
      const adapter = new ElectroCoAdapter({
        billerId: 'biller-electroco',
        httpClient: client,
      });

      // IEEE-754 trap: 19.99 * 100 in binary float would be 1998.9999999999998
      const result = await adapter.pay({
        paymentReference: 'PAY-20261218-0001',
        idempotencyKey: 'idem-electro-v2-001',
        billerId: 'biller-electroco',
        serviceId: 'svc-elec',
        customerIdentifier: 'MTR-900100',
        amount: '19.99',
        currency: 'EGP',
      });

      expect(capturedReq?.method).toBe('POST');
      expect(capturedReq?.url.toString()).toBe(
        'http://electroco.local/v2/transactions/settle',
      );
      expect(capturedReq?.headers['idempotency-key']).toBe(
        'idem-electro-v2-001',
      );
      expect(capturedReq?.headers['x-electroco-api-version']).toBe('v2');
      expect(JSON.parse(capturedReq?.body ?? '{}')).toEqual({
        meter_id: 'MTR-900100',
        merchant_ref: 'PAY-20261218-0001',
        client_idempotency_id: 'idem-electro-v2-001',
        amount_piasters: 1999,
        currency_iso: 'EGP',
      });

      const expectedTs = '2026-12-18T00:10:00.000Z';
      expect(capturedReq?.headers['x-electroco-timestamp']).toBe(expectedTs);
      expect(capturedReq?.headers['x-electroco-signature']).toBe(
        expectedHmac(
          DEFAULT_DEV_ELECTROCO_V2_SIGNING_SECRET,
          'POST',
          '/v2/transactions/settle',
          expectedTs,
          capturedReq?.body ?? '',
        ),
      );

      expect(result).toEqual({
        status: BILLER_RESULT_STATUS.Confirmed,
        paymentReference: 'PAY-20261218-0001',
        billerTransactionId: 'ELC-V2-TXN-20261218-01',
        amount: '19.99',
        currency: 'EGP',
        confirmedAt: new Date('2026-12-18T00:10:00.000Z'),
        receiptNumber: 'ELC-V2-RCP-8881',
      });

      client.destroy();
    });

    it('performs signed v2 requery and maps Confirmed (piasters -> EGP), Accepted, Refused (404), TechnicalError (5xx & 401 signature failure)', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-18T00:15:00.000Z'));

      const responses: BillerHttpTransportResponse[] = [
        {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            tx_status: 'CONFIRMED',
            provider_tx_id: 'ELC-V2-TXN-1',
            settled_amount_piasters: 12000,
            settled_at: '2026-12-18T00:05:00.000Z',
          }),
        },
        {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            tx_status: 'PENDING',
            provider_tx_id: 'ELC-V2-TXN-2',
          }),
        },
        {
          statusCode: 404,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            err_code: 'ELC_PAYMENT_NOT_FOUND',
          }),
        },
        {
          statusCode: 503,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            err_code: 'ELC_UPSTREAM_DOWN',
          }),
        },
        {
          statusCode: 401,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            tx_status: 'REFUSED',
            err_code: 'ELC_INVALID_SIGNATURE',
          }),
        },
      ];

      let callIndex = 0;
      const capturedRequests: BillerHttpTransportRequest[] = [];
      const { transport } = createMockTransport((req) => {
        capturedRequests.push(req);
        return responses[callIndex++]!;
      });

      const client = new BillerHttpClient(
        'biller-electroco',
        'http://electroco.local',
        { transport },
      );
      const adapter = new ElectroCoAdapter({
        billerId: 'biller-electroco',
        httpClient: client,
      });

      const confirmed = await adapter.requery('PAY-REQ-1');
      expect(confirmed).toEqual({
        status: BILLER_RESULT_STATUS.Confirmed,
        paymentReference: 'PAY-REQ-1',
        billerTransactionId: 'ELC-V2-TXN-1',
        amount: '120.00',
        currency: 'EGP',
        confirmedAt: new Date('2026-12-18T00:05:00.000Z'),
        receiptNumber: null,
      });

      // Verify GET requery request was also signed with HMAC-SHA256!
      const req1 = capturedRequests[0]!;
      expect(req1.url.toString()).toBe(
        'http://electroco.local/v2/transactions/PAY-REQ-1',
      );
      expect(req1.headers['x-electroco-signature']).toBe(
        expectedHmac(
          DEFAULT_DEV_ELECTROCO_V2_SIGNING_SECRET,
          'GET',
          '/v2/transactions/PAY-REQ-1',
          '2026-12-18T00:15:00.000Z',
          '',
        ),
      );

      const accepted = await adapter.requery('PAY-REQ-2');
      expect(accepted).toMatchObject({
        status: BILLER_RESULT_STATUS.Accepted,
        paymentReference: 'PAY-REQ-2',
        billerTransactionId: 'ELC-V2-TXN-2',
        amount: null,
        currency: 'EGP',
      });

      const notFound = await adapter.requery('PAY-REQ-3');
      expect(notFound).toMatchObject({
        status: BILLER_RESULT_STATUS.NotFound,
        paymentReference: 'PAY-REQ-3',
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.PAYMENT_NOT_FOUND,
        rawBillerErrorCode: 'ELC_PAYMENT_NOT_FOUND',
      });

      const unavailable = await adapter.requery('PAY-REQ-4');
      expect(unavailable).toMatchObject({
        status: BILLER_RESULT_STATUS.TechnicalError,
        paymentReference: 'PAY-REQ-4',
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_UNAVAILABLE,
        rawBillerErrorCode: 'ELC_UPSTREAM_DOWN',
        httpStatus: 503,
      });

      // Upstream 401 signature error maps to TechnicalError (not customer refusal)
      const authErr = await adapter.requery('PAY-REQ-5');
      expect(authErr).toMatchObject({
        status: BILLER_RESULT_STATUS.TechnicalError,
        paymentReference: 'PAY-REQ-5',
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR,
        rawBillerErrorCode: 'ELC_INVALID_SIGNATURE',
        httpStatus: 401,
      });

      client.destroy();
    });

    it('maps proprietary ElectroCo v2 err_code values to customer-safe reasons while preserving rawBillerErrorCode, and handles malformed JSON safely', async () => {
      const responses: BillerHttpTransportResponse[] = [
        {
          statusCode: 422,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            tx_status: 'REFUSED',
            err_code: 'ELC_METER_NOT_FOUND',
            message: 'Internal SQL meter lookup failed for MTR-404',
          }),
        },
        {
          statusCode: 409,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            tx_status: 'REFUSED',
            err_code: 'ELC_DUPLICATE_PAYMENT',
            provider_tx_id: 'ELC-V2-PREV-TXN',
          }),
        },
        {
          statusCode: 422,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            tx_status: 'REFUSED',
            err_code: 'ELC_PROPRIETARY_999',
          }),
        },
        {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: '<html>502 Bad Gateway not JSON</html>',
        },
      ];

      let idx = 0;
      const { transport } = createMockTransport(() => responses[idx++]!);
      const client = new BillerHttpClient(
        'biller-electroco',
        'http://electroco.local',
        { transport },
      );
      const adapter = new ElectroCoAdapter({
        billerId: 'biller-electroco',
        httpClient: client,
      });

      const badMeter = await adapter.inquire({
        billerId: 'biller-electroco',
        serviceId: 'svc-elec',
        customerIdentifier: 'MTR-404',
      });
      expect(badMeter).toMatchObject({
        status: BILLER_RESULT_STATUS.Refused,
        canonicalErrorCode:
          CANONICAL_BILLER_ERROR_CODES.INVALID_CUSTOMER_IDENTIFIER,
        rawBillerErrorCode: 'ELC_METER_NOT_FOUND',
      });
      if (badMeter.status === BILLER_RESULT_STATUS.Refused) {
        expect(badMeter.customerSafeReason).not.toContain('ELC_METER_NOT_FOUND');
        expect(badMeter.customerSafeReason).not.toContain('Internal SQL');
      }

      const duplicate = await adapter.pay({
        paymentReference: 'PAY-DUP-1',
        idempotencyKey: 'idem-dup-1',
        billerId: 'biller-electroco',
        serviceId: 'svc-elec',
        customerIdentifier: 'MTR-900100',
        amount: '100.00',
        currency: 'EGP',
      });
      expect(duplicate).toMatchObject({
        status: BILLER_RESULT_STATUS.Refused,
        paymentReference: 'PAY-DUP-1',
        billerTransactionId: 'ELC-V2-PREV-TXN',
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.DUPLICATE_PAYMENT,
        rawBillerErrorCode: 'ELC_DUPLICATE_PAYMENT',
      });

      const unknownRefusal = await adapter.pay({
        paymentReference: 'PAY-UNK-1',
        idempotencyKey: 'idem-unk-1',
        billerId: 'biller-electroco',
        serviceId: 'svc-elec',
        customerIdentifier: 'MTR-900100',
        amount: '100.00',
        currency: 'EGP',
      });
      expect(unknownRefusal).toMatchObject({
        status: BILLER_RESULT_STATUS.Refused,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_REFUSED,
        rawBillerErrorCode: 'ELC_PROPRIETARY_999',
      });
      if (unknownRefusal.status === BILLER_RESULT_STATUS.Refused) {
        expect(unknownRefusal.customerSafeReason).not.toContain(
          'ELC_PROPRIETARY_999',
        );
      }

      const malformed = await adapter.pay({
        paymentReference: 'PAY-MALFORMED-1',
        idempotencyKey: 'idem-malformed-1',
        billerId: 'biller-electroco',
        serviceId: 'svc-elec',
        customerIdentifier: 'MTR-900100',
        amount: '100.00',
        currency: 'EGP',
      });
      expect(malformed).toMatchObject({
        status: BILLER_RESULT_STATUS.TechnicalError,
        paymentReference: 'PAY-MALFORMED-1',
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.INVALID_BILLER_RESPONSE,
        rawBillerErrorCode: 'ELECTROCO_INVALID_JSON',
      });

      client.destroy();
    });

    it('enforces the strict 10-second timeout on hanging ElectroCo v2 calls and returns canonical Timeout DTO', async () => {
      vi.useFakeTimers();
      const { transport } = createMockTransport(
        (req) =>
          new Promise((_resolve, reject) => {
            req.signal.addEventListener(
              'abort',
              () => {
                const err = new Error('aborted');
                err.name = 'AbortError';
                reject(err);
              },
              { once: true },
            );
          }),
      );

      const client = new BillerHttpClient(
        'biller-electroco',
        'http://electroco.local',
        { transport },
      );
      const adapter = new ElectroCoAdapter({
        billerId: 'biller-electroco',
        httpClient: client,
      });

      const payPromise = adapter.pay({
        paymentReference: 'PAY-ELC-TIMEOUT',
        idempotencyKey: 'idem-elc-timeout',
        billerId: 'biller-electroco',
        serviceId: 'svc-elec',
        customerIdentifier: 'MTR-900100',
        amount: '50.00',
        currency: 'EGP',
      });

      await vi.advanceTimersByTimeAsync(10_000);
      const result = await payPromise;

      expect(result).toMatchObject({
        status: BILLER_RESULT_STATUS.Timeout,
        paymentReference: 'PAY-ELC-TIMEOUT',
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT,
        rawBillerErrorCode: 'ETIMEDOUT',
      });

      client.destroy();
    });
  });

  describe('Configuration defaults, mandatory v2 signing guards, and v1 rollback compatibility', () => {
    it('defaults loadElectroCoConfig() to v2 (piasters + mandatory signing + renamed v2 fields) and fails closed in production without a secret', () => {
      const defaultConfig = loadElectroCoConfig({});
      expect(defaultConfig.apiVersion).toBe('v2');
      expect(defaultConfig.currencyUnit).toBe('PIASTERS_INTEGER');
      expect(defaultConfig.signing.enabled).toBe(true);
      expect(defaultConfig.endpoints).toEqual(
        DEFAULT_ELECTROCO_V2_CONFIG.endpoints,
      );
      expect(defaultConfig.fieldNames).toEqual(
        DEFAULT_ELECTROCO_V2_CONFIG.fieldNames,
      );

      // Production MUST fail closed if ELECTROCO_SIGNING_SECRET is missing
      expect(() =>
        loadElectroCoConfig({
          NODE_ENV: 'production',
        }),
      ).toThrow(BillerConfigurationError);

      // Explicitly blank secret ALWAYS fails closed
      expect(() =>
        loadElectroCoConfig({
          ELECTROCO_SIGNING_SECRET: '   ',
        }),
      ).toThrow(BillerConfigurationError);

      // Disabling signing while on v2 MUST be rejected
      expect(() =>
        loadElectroCoConfig({
          ELECTROCO_API_VERSION: 'v2',
          ELECTROCO_SIGNING_ENABLED: 'false',
        }),
      ).toThrow(BillerConfigurationError);

      // Constructing ElectroCoAdapter with v2 & signing disabled throws immediately
      const client = new BillerHttpClient(
        'biller-electroco',
        'http://electroco.local',
      );
      try {
        const unsignedV2: ElectroCoConfig = {
          ...DEFAULT_ELECTROCO_V2_CONFIG,
          signing: {
            ...DEFAULT_ELECTROCO_V2_CONFIG.signing,
            enabled: false,
          },
        };
        expect(
          () =>
            new ElectroCoAdapter({
              billerId: 'biller-electroco',
              httpClient: client,
              config: unsignedV2,
            }),
        ).toThrow(BillerConfigurationError);
      } finally {
        client.destroy();
      }
    });

    it('still supports explicit rollback to API v1 via ELECTROCO_API_VERSION=v1 / DEFAULT_ELECTROCO_V1_CONFIG', async () => {
      const v1Config = loadElectroCoConfig({ ELECTROCO_API_VERSION: 'v1' });
      expect(v1Config.apiVersion).toBe('v1');
      expect(v1Config.currencyUnit).toBe('EGP_STRING');
      expect(v1Config.signing.enabled).toBe(false);
      expect(v1Config.fieldNames).toEqual(DEFAULT_ELECTROCO_V1_CONFIG.fieldNames);

      let capturedReq: BillerHttpTransportRequest | undefined;
      const { transport } = createMockTransport((req) => {
        capturedReq = req;
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            status: 'CONFIRMED',
            transactionId: 'ELC-V1-TXN-1',
            amount: '250.00',
            paidAt: '2026-12-18T00:00:00.000Z',
          }),
        };
      });

      const client = new BillerHttpClient(
        'biller-electroco',
        'http://electroco.local/api/v1',
        { transport },
      );
      const adapter = new ElectroCoAdapter({
        billerId: 'biller-electroco',
        httpClient: client,
        config: v1Config,
      });

      const res = await adapter.pay({
        paymentReference: 'PAY-V1-ROLLBACK',
        idempotencyKey: 'idem-v1-rollback',
        billerId: 'biller-electroco',
        serviceId: 'svc-elec',
        customerIdentifier: 'MTR-1001',
        amount: '250.00',
        currency: 'EGP',
      });

      expect(capturedReq?.url.toString()).toBe(
        'http://electroco.local/api/v1/payments',
      );
      expect(capturedReq?.headers['x-electroco-signature']).toBeUndefined();
      expect(JSON.parse(capturedReq?.body ?? '{}')).toEqual({
        meterNumber: 'MTR-1001',
        paymentReference: 'PAY-V1-ROLLBACK',
        idempotencyKey: 'idem-v1-rollback',
        amount: '250.00',
        currency: 'EGP',
      });
      expect(res.status).toBe(BILLER_RESULT_STATUS.Confirmed);

      client.destroy();
    });

    it('rejects requests with an invalid HMAC signature against the live ElectroCo v2 mock server and signs path-prefixed baseUrls accurately', async () => {
      const mockServer = await createElectroCoMockServer({
        port: 0,
        signingSecret: 'server-v2-secret',
      });

      const wrongSecretClient = new BillerHttpClient(
        'biller-electroco-bad-sig',
        mockServer.baseUrl,
      );
      try {
        const wrongSecretAdapter = new ElectroCoAdapter({
          billerId: 'biller-electroco-bad-sig',
          httpClient: wrongSecretClient,
          config: {
            ...DEFAULT_ELECTROCO_V2_CONFIG,
            signing: {
              ...DEFAULT_ELECTROCO_V2_CONFIG.signing,
              secret: 'wrong-client-secret',
            },
          },
        });

        const rejected = await wrongSecretAdapter.inquire({
          billerId: 'biller-electroco-bad-sig',
          serviceId: 'svc-elec',
          customerIdentifier: 'MTR-1001',
        });
        expect(rejected).toMatchObject({
          status: BILLER_RESULT_STATUS.TechnicalError,
          canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR,
          rawBillerErrorCode: 'ELC_INVALID_SIGNATURE',
          httpStatus: 401,
        });
      } finally {
        wrongSecretClient.destroy();
        await mockServer.close();
      }

      // Path-prefixed baseUrl signs the exact full request pathname
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-18T00:20:00.000Z'));

      let capturedReq: BillerHttpTransportRequest | undefined;
      const { transport } = createMockTransport((req) => {
        capturedReq = req;
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            tx_status: 'CONFIRMED',
            meter_id: 'MTR-1001',
            due_amount_piasters: 10000,
          }),
        };
      });

      const prefixedClient = new BillerHttpClient(
        'biller-electroco-prefixed',
        'http://electroco.local/partner',
        { transport },
      );
      try {
        const prefixedAdapter = new ElectroCoAdapter({
          billerId: 'biller-electroco-prefixed',
          httpClient: prefixedClient,
        });

        const res = await prefixedAdapter.inquire({
          billerId: 'biller-electroco-prefixed',
          serviceId: 'svc-elec',
          customerIdentifier: 'MTR-1001',
        });
        expect(res.status).toBe(BILLER_RESULT_STATUS.Confirmed);
        expect(capturedReq?.url.pathname).toBe('/partner/v2/meters/lookup');
        expect(capturedReq?.headers['x-electroco-signature']).toBe(
          expectedHmac(
            DEFAULT_DEV_ELECTROCO_V2_SIGNING_SECRET,
            'POST',
            '/partner/v2/meters/lookup',
            '2026-12-18T00:20:00.000Z',
            capturedReq?.body ?? '',
          ),
        );
      } finally {
        prefixedClient.destroy();
      }
    });
  });

  describe('NestJS DI & BillerAdapterFactory integration', () => {
    it('resolves ElectroCoAdapter wired with v2 config via BillerAdapterFactory inside BillerIntegrationModule', async () => {
      const mockDb = {} as unknown as DrizzleDb;
      const adapterRow: BillerAdapter = {
        adapterId: 'adapter-elc-1',
        billerId: 'biller-electroco-uuid',
        adapterType: 'REST_JSON',
        endpointUrl: 'http://electroco.local',
        isActive: true,
        updatedAt: new Date(),
      };

      const moduleRef = await Test.createTestingModule({
        imports: [BillerIntegrationModule],
      })
        .useMocker((token) => {
          if (token === getDrizzleToken()) {
            return mockDb;
          }
          return undefined;
        })
        .compile();

      const injectedConfig = moduleRef.get<ElectroCoConfig>(ELECTROCO_CONFIG);
      expect(injectedConfig.apiVersion).toBe('v2');
      expect(injectedConfig.currencyUnit).toBe('PIASTERS_INTEGER');
      expect(injectedConfig.signing.enabled).toBe(true);

      const repo = moduleRef.get(BillerAdapterRepository);
      vi.spyOn(repo, 'findByBillerIdWithCode').mockResolvedValueOnce({
        ...adapterRow,
        billerCode: 'ElectroCo',
        billerName: 'ElectroCo',
        billerIsActive: true,
      });
      vi.spyOn(repo, 'findByBillerCode').mockResolvedValueOnce({
        ...adapterRow,
        billerCode: 'ElectroCo',
        billerName: 'ElectroCo',
        billerIsActive: true,
      });

      const factory = moduleRef.get(BillerAdapterFactory);
      const resolvedById = await factory.resolve('biller-electroco-uuid');
      const resolvedByCode = await factory.resolveByBillerCode('ElectroCo');

      expect(resolvedById).toBeInstanceOf(ElectroCoAdapter);
      expect(resolvedByCode).toBeInstanceOf(ElectroCoAdapter);
      expect(resolvedByCode.adapterType).toBe('REST_JSON');

      await moduleRef.close();
    });
  });
});
