import crypto from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test } from '@nestjs/testing';
import { vi } from 'vitest';
import type { DrizzleDb } from '../../../database/db.types.js';
import type { BillerAdapter } from '../../../database/schema/index.js';
import { TopUpNetAdapter } from '../adapters/topupnet/topupnet.adapter.js';
import {
  DEFAULT_TOPUPNET_CONFIG,
  loadTopUpNetConfig,
} from '../adapters/topupnet/topupnet.config.js';
import {
  computeTopUpNetCallbackSignature,
  verifyTopUpNetCallbackSignature,
} from '../adapters/topupnet/topupnet.hmac.js';
import { BillerIntegrationModule } from '../biller-integration.module.js';
import { BILLER_RESULT_STATUS } from '../dto/biller-result.dto.js';
import { CANONICAL_BILLER_ERROR_CODES } from '../errors/biller-error.types.js';
import { BillerAdapterFactory } from '../factory/biller-adapter.factory.js';
import { BillerHttpClient } from '../http/biller-http.client.js';
import type {
  BillerHttpTransport,
  BillerHttpTransportRequest,
  BillerHttpTransportResponse,
} from '../http/biller-http-client.types.js';
import { BillerAdapterRepository } from '../repositories/biller-adapter.repository.js';

function createAsyncRestMockTransport(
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

describe('TopUpNetAdapter (Async REST/JSON + HMAC Verification)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('Asynchronous REST/JSON pay, requery, and inquiry', () => {
    it('returns canonical Accepted DTO on initial HTTP 202 acknowledgment with exact DECIMAL(19, 2) amount', async () => {
      let capturedReq: BillerHttpTransportRequest | undefined;
      const { transport } = createAsyncRestMockTransport((req) => {
        capturedReq = req;
        return {
          statusCode: 202,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            status: 'ACCEPTED',
            topupId: 'TUN-ASYNC-20261213-01',
            amount: '75.00',
            acceptedAt: '2026-12-13T22:00:00.000Z',
          }),
        };
      });

      const client = new BillerHttpClient(
        'biller-topupnet',
        'http://topupnet.local/api',
        { transport },
      );
      const adapter = new TopUpNetAdapter({
        billerId: 'biller-topupnet',
        httpClient: client,
      });

      const result = await adapter.pay({
        paymentReference: 'PAY-TUN-001',
        idempotencyKey: 'idem-tun-001',
        billerId: 'biller-topupnet',
        serviceId: 'svc-mobile',
        customerIdentifier: '+201001234567',
        amount: '75.00',
        currency: 'EGP',
      });

      expect(capturedReq?.method).toBe('POST');
      expect(capturedReq?.url.toString()).toBe(
        'http://topupnet.local/api/topups',
      );
      expect(capturedReq?.headers['idempotency-key']).toBe('idem-tun-001');
      expect(JSON.parse(capturedReq?.body ?? '{}')).toEqual({
        paymentReference: 'PAY-TUN-001',
        idempotencyKey: 'idem-tun-001',
        msisdn: '+201001234567',
        amount: '75.00',
        currency: 'EGP',
      });

      expect(result).toEqual({
        status: BILLER_RESULT_STATUS.Accepted,
        paymentReference: 'PAY-TUN-001',
        billerTransactionId: 'TUN-ASYNC-20261213-01',
        amount: '75.00',
        currency: 'EGP',
        acceptedAt: new Date('2026-12-13T22:00:00.000Z'),
      });

      client.destroy();
    });

    it('resolves Unknown payments via requery across Confirmed, Accepted (still pending), Refused (404/failed), and TechnicalError (5xx)', async () => {
      const responses: BillerHttpTransportResponse[] = [
        {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            status: 'DELIVERED',
            topupId: 'TUN-TXN-1',
            receiptNumber: 'TUN-RCP-1',
            amount: '50.00',
            completedAt: '2026-12-13T22:05:00.000Z',
          }),
        },
        {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            status: 'PENDING',
            topupId: 'TUN-TXN-2',
          }),
        },
        {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            status: 'FAILED',
            topupId: 'TUN-TXN-3',
            errorCode: 'TUN_LINE_SUSPENDED',
          }),
        },
        {
          statusCode: 404,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            errorCode: 'TUN_TOPUP_NOT_FOUND',
          }),
        },
        {
          statusCode: 503,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            errorCode: 'TUN_CARRIER_UNAVAILABLE',
          }),
        },
      ];

      let idx = 0;
      const requestedUrls: string[] = [];
      const { transport } = createAsyncRestMockTransport((req) => {
        requestedUrls.push(req.url.toString());
        return responses[idx++]!;
      });

      const client = new BillerHttpClient(
        'biller-topupnet',
        'http://topupnet.local/api',
        { transport },
      );
      const adapter = new TopUpNetAdapter({
        billerId: 'biller-topupnet',
        httpClient: client,
      });

      expect(await adapter.requery('PAY-TUN-R1')).toEqual({
        status: BILLER_RESULT_STATUS.Confirmed,
        paymentReference: 'PAY-TUN-R1',
        billerTransactionId: 'TUN-TXN-1',
        amount: '50.00',
        currency: 'EGP',
        confirmedAt: new Date('2026-12-13T22:05:00.000Z'),
        receiptNumber: 'TUN-RCP-1',
      });

      expect(await adapter.requery('PAY-TUN-R2')).toMatchObject({
        status: BILLER_RESULT_STATUS.Accepted,
        paymentReference: 'PAY-TUN-R2',
        billerTransactionId: 'TUN-TXN-2',
        amount: null,
        currency: 'EGP',
      });

      const failed = await adapter.requery('PAY-TUN-R3');
      expect(failed).toMatchObject({
        status: BILLER_RESULT_STATUS.Refused,
        paymentReference: 'PAY-TUN-R3',
        billerTransactionId: 'TUN-TXN-3',
        canonicalErrorCode:
          CANONICAL_BILLER_ERROR_CODES.ACCOUNT_INACTIVE_OR_SUSPENDED,
        rawBillerErrorCode: 'TUN_LINE_SUSPENDED',
      });
      if (failed.status === BILLER_RESULT_STATUS.Refused) {
        expect(failed.customerSafeReason).not.toContain('TUN_LINE_SUSPENDED');
      }

      expect(await adapter.requery('PAY-TUN-R4')).toMatchObject({
        status: BILLER_RESULT_STATUS.NotFound,
        paymentReference: 'PAY-TUN-R4',
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.PAYMENT_NOT_FOUND,
        rawBillerErrorCode: 'TUN_TOPUP_NOT_FOUND',
      });

      expect(await adapter.requery('PAY-TUN-R5')).toMatchObject({
        status: BILLER_RESULT_STATUS.TechnicalError,
        paymentReference: 'PAY-TUN-R5',
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_UNAVAILABLE,
        rawBillerErrorCode: 'TUN_CARRIER_UNAVAILABLE',
        httpStatus: 503,
      });

      expect(requestedUrls).toEqual([
        'http://topupnet.local/api/topups/PAY-TUN-R1',
        'http://topupnet.local/api/topups/PAY-TUN-R2',
        'http://topupnet.local/api/topups/PAY-TUN-R3',
        'http://topupnet.local/api/topups/PAY-TUN-R4',
        'http://topupnet.local/api/topups/PAY-TUN-R5',
      ]);

      client.destroy();
    });

    it('handles inquiry, immediate pay refusals, malformed JSON, and strict 10-second timeout', async () => {
      vi.useFakeTimers();

      let call = 0;
      const { transport } = createAsyncRestMockTransport((req) => {
        call++;
        if (call === 1) {
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              status: 'CONFIRMED',
              msisdn: '+201001234567',
              subscriberName: 'Prepaid Line',
              dueAmount: '0.00',
              minimumAmount: '10.00',
              maximumAmount: '1000.00',
              allowsPartialPayment: true,
              allowsOverpayment: true,
            }),
          };
        }
        if (call === 2) {
          return {
            statusCode: 422,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              status: 'REFUSED',
              errorCode: 'TUN_INVALID_MSISDN',
            }),
          };
        }
        if (call === 3) {
          return {
            statusCode: 202,
            headers: { 'content-type': 'application/json' },
            body: 'not-valid-json{{{',
          };
        }
        // Call 4 hangs until 10s timeout
        return new Promise((_resolve, reject) => {
          req.signal.addEventListener(
            'abort',
            () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true },
          );
        });
      });

      const client = new BillerHttpClient(
        'biller-topupnet',
        'http://topupnet.local/api',
        { transport },
      );
      const adapter = new TopUpNetAdapter({
        billerId: 'biller-topupnet',
        httpClient: client,
      });

      const inquiry = await adapter.inquire({
        billerId: 'biller-topupnet',
        serviceId: 'svc-mobile',
        customerIdentifier: '+201001234567',
      });
      expect(inquiry).toMatchObject({
        status: BILLER_RESULT_STATUS.Confirmed,
        customerIdentifier: '+201001234567',
        dueAmount: '0.00',
        minimumAmount: '10.00',
        maximumAmount: '1000.00',
        currency: 'EGP',
      });

      const refused = await adapter.pay({
        paymentReference: 'PAY-TUN-BAD',
        idempotencyKey: 'idem-tun-bad',
        billerId: 'biller-topupnet',
        serviceId: 'svc-mobile',
        customerIdentifier: '000',
        amount: '50.00',
        currency: 'EGP',
      });
      expect(refused).toMatchObject({
        status: BILLER_RESULT_STATUS.Refused,
        paymentReference: 'PAY-TUN-BAD',
        canonicalErrorCode:
          CANONICAL_BILLER_ERROR_CODES.INVALID_CUSTOMER_IDENTIFIER,
        rawBillerErrorCode: 'TUN_INVALID_MSISDN',
      });

      const malformed = await adapter.pay({
        paymentReference: 'PAY-TUN-PARSE',
        idempotencyKey: 'idem-tun-parse',
        billerId: 'biller-topupnet',
        serviceId: 'svc-mobile',
        customerIdentifier: '+201001234567',
        amount: '50.00',
        currency: 'EGP',
      });
      expect(malformed).toMatchObject({
        status: BILLER_RESULT_STATUS.TechnicalError,
        paymentReference: 'PAY-TUN-PARSE',
        canonicalErrorCode:
          CANONICAL_BILLER_ERROR_CODES.INVALID_BILLER_RESPONSE,
        rawBillerErrorCode: 'TOPUPNET_INVALID_JSON',
      });

      const timeoutPromise = adapter.pay({
        paymentReference: 'PAY-TUN-TIMEOUT',
        idempotencyKey: 'idem-tun-timeout',
        billerId: 'biller-topupnet',
        serviceId: 'svc-mobile',
        customerIdentifier: '+201001234567',
        amount: '50.00',
        currency: 'EGP',
      });
      await vi.advanceTimersByTimeAsync(10_000);
      const timedOut = await timeoutPromise;

      expect(timedOut).toMatchObject({
        status: BILLER_RESULT_STATUS.Timeout,
        paymentReference: 'PAY-TUN-TIMEOUT',
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT,
        rawBillerErrorCode: 'ETIMEDOUT',
      });

      client.destroy();
    });
  });

  describe('Task 8: TopUpNet HMAC Webhook Signature Verification', () => {
    const webhookSecret = 'topupnet-super-secret-webhook-key-2026';
    const rawBody = JSON.stringify({
      paymentReference: 'PAY-TUN-001',
      topupId: 'TUN-ASYNC-20261213-01',
      status: 'CONFIRMED',
      amount: '75.00',
    });

    const createAdapterWithSecret = (secret?: string) => {
      const client = new BillerHttpClient(
        'biller-topupnet',
        'http://topupnet.local/api',
      );
      const adapter = new TopUpNetAdapter({
        billerId: 'biller-topupnet',
        httpClient: client,
        config: {
          ...DEFAULT_TOPUPNET_CONFIG,
          callbackWebhookSecret: secret,
        },
      });
      return { adapter, client };
    };

    it('accepts a callback payload carrying a valid HMAC signature (bare hex and sha256= prefixed, case-insensitive header, string or Buffer body)', () => {
      const { adapter, client } = createAdapterWithSecret(webhookSecret);
      try {
        const bareHex = computeTopUpNetCallbackSignature(
          rawBody,
          webhookSecret,
        );
        const prefixedHex = computeTopUpNetCallbackSignature(
          rawBody,
          webhookSecret,
          { prefixed: true },
        );

        expect(
          adapter.verifyCallbackSignature(
            { 'x-topupnet-signature': bareHex },
            rawBody,
          ),
        ).toBe(true);

        expect(
          adapter.verifyCallbackSignature(
            { 'X-TopUpNet-Signature': prefixedHex },
            Buffer.from(rawBody, 'utf8'),
          ),
        ).toBe(true);

        // Uppercase hex also valid
        expect(
          adapter.verifyCallbackSignature(
            { 'X-TOPUPNET-SIGNATURE': `sha256=${bareHex.toUpperCase()}` },
            rawBody,
          ),
        ).toBe(true);
      } finally {
        client.destroy();
      }
    });

    it('rejects a callback payload carrying an invalid, forged, malformed, or wrong-algorithm HMAC signature', () => {
      const { adapter, client } = createAdapterWithSecret(webhookSecret);
      try {
        const wrongSecretSig = computeTopUpNetCallbackSignature(
          rawBody,
          'wrong-secret-key',
        );
        const sha1Forged = `sha1=${crypto.createHmac('sha1', webhookSecret).update(rawBody).digest('hex')}`;

        expect(
          adapter.verifyCallbackSignature(
            { 'x-topupnet-signature': wrongSecretSig },
            rawBody,
          ),
        ).toBe(false);

        expect(
          adapter.verifyCallbackSignature(
            { 'x-topupnet-signature': sha1Forged },
            rawBody,
          ),
        ).toBe(false);

        expect(
          adapter.verifyCallbackSignature(
            { 'x-topupnet-signature': 'not-even-hex' },
            rawBody,
          ),
        ).toBe(false);

        // Wrong length hex (truncated)
        expect(
          adapter.verifyCallbackSignature(
            { 'x-topupnet-signature': 'abcd1234' },
            rawBody,
          ),
        ).toBe(false);
      } finally {
        client.destroy();
      }
    });

    it('rejects a callback payload when the HMAC signature header is missing, undefined, or blank', () => {
      const { adapter, client } = createAdapterWithSecret(webhookSecret);
      try {
        expect(adapter.verifyCallbackSignature({}, rawBody)).toBe(false);
        expect(
          adapter.verifyCallbackSignature(
            { 'x-topupnet-signature': undefined },
            rawBody,
          ),
        ).toBe(false);
        expect(
          adapter.verifyCallbackSignature(
            { 'x-topupnet-signature': '   ' },
            rawBody,
          ),
        ).toBe(false);
        expect(
          adapter.verifyCallbackSignature(
            { 'x-topupnet-signature': [] },
            rawBody,
          ),
        ).toBe(false);
      } finally {
        client.destroy();
      }
    });

    it('rejects a callback payload whose raw body was tampered with after signing', () => {
      const { adapter, client } = createAdapterWithSecret(webhookSecret);
      try {
        const validSig = computeTopUpNetCallbackSignature(
          rawBody,
          webhookSecret,
          { prefixed: true },
        );
        const tamperedBody = rawBody.replace('"75.00"', '"75.01"');

        expect(
          adapter.verifyCallbackSignature(
            { 'x-topupnet-signature': validSig },
            tamperedBody,
          ),
        ).toBe(false);
      } finally {
        client.destroy();
      }
    });

    it('fails closed when no webhook secret is configured', () => {
      const { adapter, client } = createAdapterWithSecret(undefined);
      try {
        const anySig = computeTopUpNetCallbackSignature(rawBody, 'anything');
        expect(
          adapter.verifyCallbackSignature(
            { 'x-topupnet-signature': anySig },
            rawBody,
          ),
        ).toBe(false);
        expect(
          verifyTopUpNetCallbackSignature(
            { 'x-topupnet-signature': anySig },
            rawBody,
            { secret: '   ' },
          ),
        ).toBe(false);
      } finally {
        client.destroy();
      }
    });

    it('loads externalized TopUpNet webhook secret and header name from env with safe defaults', () => {
      const defaultCfg = loadTopUpNetConfig({});
      expect(defaultCfg.callbackWebhookSecret).toBeUndefined();
      expect(defaultCfg.signatureHeaderName).toBe('x-topupnet-signature');

      const customCfg = loadTopUpNetConfig({
        TOPUPNET_WEBHOOK_SECRET: '  env-secret-123  ',
        TOPUPNET_SIGNATURE_HEADER: 'X-Custom-TopUp-Sig',
      });
      expect(customCfg.callbackWebhookSecret).toBe('env-secret-123');
      expect(customCfg.signatureHeaderName).toBe('x-custom-topup-sig');
    });
    it('maps HTTP 401 and 403 failures to TechnicalError across inquire, pay, and requery (never Refused)', async () => {
      const responses: BillerHttpTransportResponse[] = [
        {
          statusCode: 401,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ errorCode: 'TUN_UNAUTHORIZED' }),
        },
        {
          statusCode: 403,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ errorCode: 'TUN_FORBIDDEN' }),
        },
        {
          statusCode: 401,
          headers: { 'content-type': 'application/json' },
          body: '',
        },
      ];
      let idx = 0;
      const { transport } = createAsyncRestMockTransport(() => responses[idx++]!);
      const client = new BillerHttpClient(
        'biller-topupnet',
        'http://topupnet.local/api',
        { transport },
      );
      const adapter = new TopUpNetAdapter({
        billerId: 'biller-topupnet',
        httpClient: client,
      });

      expect(
        await adapter.inquire({
          billerId: 'biller-topupnet',
          serviceId: 'svc-mobile',
          customerIdentifier: '+201001234567',
        }),
      ).toMatchObject({
        status: BILLER_RESULT_STATUS.TechnicalError,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR,
        rawBillerErrorCode: 'TUN_UNAUTHORIZED',
        httpStatus: 401,
      });

      expect(
        await adapter.pay({
          paymentReference: 'PAY-TUN-403',
          idempotencyKey: 'idem-tun-403',
          billerId: 'biller-topupnet',
          serviceId: 'svc-mobile',
          customerIdentifier: '+201001234567',
          amount: '50.00',
          currency: 'EGP',
        }),
      ).toMatchObject({
        status: BILLER_RESULT_STATUS.TechnicalError,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR,
        rawBillerErrorCode: 'TUN_FORBIDDEN',
        httpStatus: 403,
      });

      expect(await adapter.requery('PAY-TUN-401')).toMatchObject({
        status: BILLER_RESULT_STATUS.TechnicalError,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR,
        rawBillerErrorCode: 'HTTP_401',
        httpStatus: 401,
      });

      client.destroy();
    });
  });

  describe('NestJS DI & BillerAdapterFactory integration', () => {
    it('resolves TopUpNetAdapter via BillerAdapterFactory inside BillerIntegrationModule', async () => {
      const mockDb = {} as unknown as DrizzleDb;
      const adapterRow: BillerAdapter = {
        adapterId: 'adapter-tun-1',
        billerId: 'biller-topupnet-uuid',
        adapterType: 'ASYNC_REST',
        endpointUrl: 'http://topupnet.local/api',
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
      vi.spyOn(repo, 'findByBillerIdWithCode').mockResolvedValueOnce({
        ...adapterRow,
        billerCode: 'TopUpNet',
        billerName: 'TopUpNet',
        billerIsActive: true,
      });
      vi.spyOn(repo, 'findByBillerCode').mockResolvedValueOnce({
        ...adapterRow,
        billerCode: 'TopUpNet',
        billerName: 'TopUpNet',
        billerIsActive: true,
      });

      const factory = moduleRef.get(BillerAdapterFactory);
      const resolvedById = await factory.resolve('biller-topupnet-uuid');
      const resolvedByCode = await factory.resolveByBillerCode('TopUpNet');

      expect(resolvedById).toBeInstanceOf(TopUpNetAdapter);
      expect(resolvedByCode).toBeInstanceOf(TopUpNetAdapter);
      expect(resolvedByCode.adapterType).toBe('ASYNC_REST');

      await moduleRef.close();
    });
  });
});
