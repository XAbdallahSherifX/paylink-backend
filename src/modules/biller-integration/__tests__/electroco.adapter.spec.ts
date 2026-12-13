import crypto from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test } from '@nestjs/testing';
import { vi } from 'vitest';
import type { DrizzleDb } from '../../../database/db.types.js';
import type { BillerAdapter } from '../../../database/schema/index.js';
import { ElectroCoAdapter } from '../adapters/electroco/electroco.adapter.js';
import {
  DEFAULT_ELECTROCO_V1_CONFIG,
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

describe('ElectroCoAdapter (REST/JSON — Isolated for Phase 2 v2)', () => {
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

  describe('Phase 1 (v1) synchronous REST/JSON inquiry, payment, and requery', () => {
    it('performs fast synchronous bill inquiry by meter number and returns canonical Confirmed DTO', async () => {
      let capturedReq: BillerHttpTransportRequest | undefined;
      const { transport } = createMockTransport((req) => {
        capturedReq = req;
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            status: 'CONFIRMED',
            meterNumber: 'MTR-900100',
            customerName: 'Nadia Mansour',
            dueAmount: '350.25',
            minimumAmount: '50.00',
            maximumAmount: '350.25',
            allowsPartialPayment: true,
            allowsOverpayment: false,
            dueDate: '2026-12-25',
            inquiryReference: 'ELC-INQ-77',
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
      });

      const result = await adapter.inquire({
        billerId: 'biller-electroco',
        serviceId: 'svc-elec',
        customerIdentifier: 'MTR-900100',
      });

      expect(capturedReq?.method).toBe('POST');
      expect(capturedReq?.url.toString()).toBe(
        'http://electroco.local/api/v1/bills/inquire',
      );
      expect(JSON.parse(capturedReq?.body ?? '{}')).toEqual({
        meterNumber: 'MTR-900100',
      });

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
        billerInquiryReference: 'ELC-INQ-77',
      });

      client.destroy();
    });

    it('performs immediate synchronous payment confirmation with exact EGP amount and Idempotency-Key header', async () => {
      let capturedReq: BillerHttpTransportRequest | undefined;
      const { transport } = createMockTransport((req) => {
        capturedReq = req;
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            status: 'CONFIRMED',
            transactionId: 'ELC-TXN-20261213-01',
            receiptNumber: 'ELC-RCP-8881',
            amount: '350.25',
            paidAt: '2026-12-13T20:00:00.000Z',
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
      });

      const result = await adapter.pay({
        paymentReference: 'PAY-20261213-0001',
        idempotencyKey: 'idem-electro-001',
        billerId: 'biller-electroco',
        serviceId: 'svc-elec',
        customerIdentifier: 'MTR-900100',
        amount: '350.25',
        currency: 'EGP',
      });

      expect(capturedReq?.method).toBe('POST');
      expect(capturedReq?.url.toString()).toBe(
        'http://electroco.local/api/v1/payments',
      );
      expect(capturedReq?.headers['idempotency-key']).toBe('idem-electro-001');
      expect(JSON.parse(capturedReq?.body ?? '{}')).toEqual({
        meterNumber: 'MTR-900100',
        paymentReference: 'PAY-20261213-0001',
        idempotencyKey: 'idem-electro-001',
        amount: '350.25',
        currency: 'EGP',
      });

      expect(result).toEqual({
        status: BILLER_RESULT_STATUS.Confirmed,
        paymentReference: 'PAY-20261213-0001',
        billerTransactionId: 'ELC-TXN-20261213-01',
        amount: '350.25',
        currency: 'EGP',
        confirmedAt: new Date('2026-12-13T20:00:00.000Z'),
        receiptNumber: 'ELC-RCP-8881',
      });

      client.destroy();
    });

    it('performs synchronous requery and maps Confirmed, Accepted, Refused (404/declined), and TechnicalError (5xx)', async () => {
      const responses: BillerHttpTransportResponse[] = [
        {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            status: 'CONFIRMED',
            transactionId: 'ELC-TXN-1',
            amount: '120.00',
            paidAt: '2026-12-13T20:05:00.000Z',
          }),
        },
        {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            status: 'PENDING',
            transactionId: 'ELC-TXN-2',
          }),
        },
        {
          statusCode: 404,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            errorCode: 'ELC_PAYMENT_NOT_FOUND',
          }),
        },
        {
          statusCode: 503,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            errorCode: 'ELC_UPSTREAM_DOWN',
          }),
        },
      ];

      let callIndex = 0;
      const requestedUrls: string[] = [];
      const { transport } = createMockTransport((req) => {
        requestedUrls.push(req.url.toString());
        return responses[callIndex++]!;
      });

      const client = new BillerHttpClient(
        'biller-electroco',
        'http://electroco.local/api/v1',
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
        billerTransactionId: 'ELC-TXN-1',
        amount: '120.00',
        currency: 'EGP',
        confirmedAt: new Date('2026-12-13T20:05:00.000Z'),
        receiptNumber: null,
      });

      const accepted = await adapter.requery('PAY-REQ-2');
      expect(accepted).toMatchObject({
        status: BILLER_RESULT_STATUS.Accepted,
        paymentReference: 'PAY-REQ-2',
        billerTransactionId: 'ELC-TXN-2',
        amount: null,
        currency: 'EGP',
      });

      const notFound = await adapter.requery('PAY-REQ-3');
      expect(notFound).toMatchObject({
        status: BILLER_RESULT_STATUS.Refused,
        paymentReference: 'PAY-REQ-3',
        billerTransactionId: null,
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

      expect(requestedUrls).toEqual([
        'http://electroco.local/api/v1/payments/PAY-REQ-1',
        'http://electroco.local/api/v1/payments/PAY-REQ-2',
        'http://electroco.local/api/v1/payments/PAY-REQ-3',
        'http://electroco.local/api/v1/payments/PAY-REQ-4',
      ]);

      client.destroy();
    });

    it('maps proprietary ElectroCo errors to customer-safe reasons while preserving rawBillerErrorCode, and handles malformed JSON safely', async () => {
      const responses: BillerHttpTransportResponse[] = [
        {
          statusCode: 422,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            status: 'REFUSED',
            errorCode: 'ELC_METER_NOT_FOUND',
            message: 'Internal SQL meter lookup failed for MTR-404',
          }),
        },
        {
          statusCode: 409,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            status: 'REFUSED',
            errorCode: 'ELC_DUPLICATE_PAYMENT',
            transactionId: 'ELC-PREV-TXN',
          }),
        },
        {
          statusCode: 422,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            status: 'REFUSED',
            errorCode: 'ELC_PROPRIETARY_999',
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
        'http://electroco.local/api/v1',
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
        billerTransactionId: 'ELC-PREV-TXN',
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

    it('enforces the strict 10-second timeout on hanging ElectroCo calls and returns canonical Timeout DTO', async () => {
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
        'http://electroco.local/api/v1',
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

  describe('Hard Case 8 & QA4: Phase 2 v2 isolation (renamed fields, piaster integers, HMAC request signing)', () => {
    it('supports API v2 field renames, exact EGP-to-piaster integer conversion, and HMAC request signing purely via ElectroCoConfig', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-13T21:30:00.000Z'));

      const signingSecret = 'electroco-v2-hmac-secret-key';
      const v2Config: ElectroCoConfig = {
        ...DEFAULT_ELECTROCO_V1_CONFIG,
        apiVersion: 'v2',
        currencyUnit: 'PIASTERS_INTEGER',
        endpoints: {
          inquire: '/v2/meters/lookup',
          pay: '/v2/transactions/settle',
          requery: '/v2/transactions/{paymentReference}',
        },
        fieldNames: {
          request: {
            meterNumber: 'meter_id',
            paymentReference: 'merchant_ref',
            idempotencyKey: 'client_idempotency_id',
            amount: 'amount_piasters',
            currency: 'currency_iso',
          },
          response: {
            status: 'tx_status',
            meterNumber: 'meter_id',
            customerName: 'subscriber_name',
            dueAmount: 'due_amount_piasters',
            minimumAmount: 'min_amount_piasters',
            maximumAmount: 'max_amount_piasters',
            allowsPartialPayment: 'partial_allowed',
            allowsOverpayment: 'overpay_allowed',
            dueDate: 'bill_due_date',
            inquiryReference: 'lookup_ref',
            transactionId: 'provider_tx_id',
            receiptNumber: 'provider_receipt_no',
            amount: 'settled_amount_piasters',
            paidAt: 'settled_at',
            errorCode: 'err_code',
          },
        },
        signing: {
          enabled: true,
          secret: signingSecret,
          headerName: 'x-electroco-signature',
          timestampHeaderName: 'x-electroco-timestamp',
        },
      };

      const capturedRequests: BillerHttpTransportRequest[] = [];
      const { transport } = createMockTransport((req) => {
        capturedRequests.push(req);
        if (req.url.pathname.endsWith('/v2/meters/lookup')) {
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              tx_status: 'CONFIRMED',
              meter_id: 'MTR-V2-001',
              subscriber_name: 'Karim Adel',
              due_amount_piasters: 42550,
              min_amount_piasters: 1000,
              max_amount_piasters: 42550,
              partial_allowed: true,
              overpay_allowed: false,
              bill_due_date: '2026-12-30',
              lookup_ref: 'V2-LKP-9',
            }),
          };
        }

        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            tx_status: 'CONFIRMED',
            provider_tx_id: 'ELC-V2-TXN-55',
            provider_receipt_no: 'ELC-V2-RCP-55',
            settled_amount_piasters: 1999,
            settled_at: '2026-12-13T21:30:00.000Z',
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
        config: v2Config,
      });

      // 1. Inquiry maps v2 piaster integer (42550) -> canonical EGP string '425.50'
      const inquiryResult = await adapter.inquire({
        billerId: 'biller-electroco',
        serviceId: 'svc-elec',
        customerIdentifier: 'MTR-V2-001',
      });
      expect(inquiryResult).toEqual({
        status: BILLER_RESULT_STATUS.Confirmed,
        customerIdentifier: 'MTR-V2-001',
        customerName: 'Karim Adel',
        dueAmount: '425.50',
        currency: 'EGP',
        minimumAmount: '10.00',
        maximumAmount: '425.50',
        allowsPartialPayment: true,
        allowsOverpayment: false,
        dueDate: '2026-12-30',
        billerInquiryReference: 'V2-LKP-9',
      });

      // 2. Payment sends renamed v2 fields + exact integer piasters (19.99 -> 1999) + HMAC signature
      const payResult = await adapter.pay({
        paymentReference: 'PAY-V2-001',
        idempotencyKey: 'idem-v2-001',
        billerId: 'biller-electroco',
        serviceId: 'svc-elec',
        customerIdentifier: 'MTR-V2-001',
        amount: '19.99',
        currency: 'EGP',
      });

      expect(payResult).toEqual({
        status: BILLER_RESULT_STATUS.Confirmed,
        paymentReference: 'PAY-V2-001',
        billerTransactionId: 'ELC-V2-TXN-55',
        amount: '19.99',
        currency: 'EGP',
        confirmedAt: new Date('2026-12-13T21:30:00.000Z'),
        receiptNumber: 'ELC-V2-RCP-55',
      });

      const payReq = capturedRequests[1]!;
      expect(payReq.url.toString()).toBe(
        'http://electroco.local/v2/transactions/settle',
      );
      expect(JSON.parse(payReq.body ?? '{}')).toEqual({
        meter_id: 'MTR-V2-001',
        merchant_ref: 'PAY-V2-001',
        client_idempotency_id: 'idem-v2-001',
        amount_piasters: 1999,
        currency_iso: 'EGP',
      });

      // Verify HMAC-SHA256 signature header matches canonical signing format
      const expectedTimestamp = '2026-12-13T21:30:00.000Z';
      const expectedSigningPayload = `POST\n/v2/transactions/settle\n${expectedTimestamp}\n${payReq.body}`;
      const expectedSignature = crypto
        .createHmac('sha256', signingSecret)
        .update(expectedSigningPayload)
        .digest('hex');

      expect(payReq.headers['x-electroco-timestamp']).toBe(expectedTimestamp);
      expect(payReq.headers['x-electroco-signature']).toBe(expectedSignature);

      client.destroy();
    });

    it('throws BillerConfigurationError when request signing is enabled without a signing secret', () => {
      expect(() =>
        loadElectroCoConfig({
          ELECTROCO_SIGNING_ENABLED: 'true',
        }),
      ).toThrow(BillerConfigurationError);

      const defaultConfig = loadElectroCoConfig({});
      expect(defaultConfig.apiVersion).toBe('v1');
      expect(defaultConfig.currencyUnit).toBe('EGP_STRING');
      expect(defaultConfig.signing.enabled).toBe(false);
    });
  });

  describe('NestJS DI & BillerAdapterFactory integration', () => {
    it('resolves ElectroCoAdapter via BillerAdapterFactory inside BillerIntegrationModule', async () => {
      const mockDb = {} as unknown as DrizzleDb;
      const adapterRow: BillerAdapter = {
        adapterId: 'adapter-elc-1',
        billerId: 'biller-electroco-uuid',
        adapterType: 'REST_JSON',
        endpointUrl: 'http://electroco.local/api/v1',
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

      const repo = moduleRef.get(BillerAdapterRepository);
      vi.spyOn(repo, 'findByBillerId').mockResolvedValueOnce(adapterRow);
      vi.spyOn(repo, 'findByBillerCode').mockResolvedValueOnce({
        ...adapterRow,
        billerCode: 'ElectroCo',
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
