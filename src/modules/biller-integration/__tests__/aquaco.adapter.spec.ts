import { getDrizzleToken } from '@nestjs/drizzle';
import { Test } from '@nestjs/testing';
import { vi } from 'vitest';
import type { DrizzleDb } from '../../../database/db.types.js';
import type { BillerAdapter } from '../../../database/schema/index.js';
import { AquaCoAdapter } from '../adapters/aquaco/aquaco.adapter.js';
import {
  buildAquaCoInquirySoapRequest,
  buildAquaCoPaymentSoapRequest,
  escapeXml,
} from '../adapters/aquaco/aquaco.xml.js';
import { BillerIntegrationModule } from '../biller-integration.module.js';
import { BILLER_RESULT_STATUS } from '../dto/biller-result.dto.js';
import {
  CANONICAL_BILLER_ERROR_CODES,
  CANONICAL_ERROR_MESSAGES,
} from '../errors/biller-error.types.js';
import { BillerAdapterFactory } from '../factory/biller-adapter.factory.js';
import { BillerHttpClient } from '../http/biller-http.client.js';
import type {
  BillerHttpTransport,
  BillerHttpTransportRequest,
  BillerHttpTransportResponse,
} from '../http/biller-http-client.types.js';
import { BillerAdapterRepository } from '../repositories/biller-adapter.repository.js';

function createSoapMockTransport(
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

describe('AquaCoAdapter (SOAP-Style XML over HTTP — Hard Case 3)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('SOAP/XML serialization & injection protection', () => {
    it('escapes XML special characters to prevent XML injection in SOAP envelopes', () => {
      expect(escapeXml(`A&B <tag> "quoted" 'single'`)).toBe(
        'A&amp;B &lt;tag&gt; &quot;quoted&quot; &apos;single&apos;',
      );

      const xml = buildAquaCoInquirySoapRequest('ACC-1<Injected>2&3');
      expect(xml).toContain(
        '<aq:SubscriberAccountNo>ACC-1&lt;Injected&gt;2&amp;3</aq:SubscriberAccountNo>',
      );
      expect(xml).not.toContain('<Injected>');

      const payXml = buildAquaCoPaymentSoapRequest({
        paymentReference: 'PAY-1',
        idempotencyKey: 'idem-&-1',
        customerIdentifier: 'ACC-100',
        amount: '320.50',
        currency: 'EGP',
      });
      expect(payXml).toContain('<aq:PaidAmountEGP>320.50</aq:PaidAmountEGP>');
      expect(payXml).toContain(
        '<aq:IdempotencyToken>idem-&amp;-1</aq:IdempotencyToken>',
      );
    });
  });

  describe('SOAP/XML inquiry, payment, and requery (including slower 2-4s latency)', () => {
    it('parses a valid SOAP/XML inquiry response (with 3s latency and XML entities) into a canonical Confirmed DTO with exact DECIMAL(19, 2) dueAmount', async () => {
      vi.useFakeTimers();
      let capturedReq: BillerHttpTransportRequest | undefined;

      const { transport } = createSoapMockTransport(
        (req) =>
          new Promise((resolve) => {
            capturedReq = req;
            setTimeout(() => {
              resolve({
                statusCode: 200,
                headers: { 'content-type': 'text/xml; charset=utf-8' },
                body: `<?xml version="1.0" encoding="UTF-8"?>
                  <soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.eg/billing/soap">
                    <soap:Body>
                      <aq:InquireWaterBillResponse>
                        <aq:OperationStatus>CONFIRMED</aq:OperationStatus>
                        <aq:SubscriberAccountNo>WTR-204060</aq:SubscriberAccountNo>
                        <aq:SubscriberName>Tarek &amp; Sons Co.</aq:SubscriberName>
                        <aq:OutstandingBalanceEGP>320.5</aq:OutstandingBalanceEGP>
                        <aq:MinimumPayableEGP>320.50</aq:MinimumPayableEGP>
                        <aq:MaximumPayableEGP>320.50</aq:MaximumPayableEGP>
                        <aq:AllowPartialPayment>false</aq:AllowPartialPayment>
                        <aq:AllowOverpayment>false</aq:AllowOverpayment>
                        <aq:DueDate>2026-12-28</aq:DueDate>
                        <aq:InquiryRef>AQ-INQ-9001</aq:InquiryRef>
                      </aq:InquireWaterBillResponse>
                    </soap:Body>
                  </soap:Envelope>`,
              });
            }, 3_000);
          }),
      );

      const client = new BillerHttpClient(
        'biller-aquaco',
        'http://aquaco.local/soap/billing',
        { transport },
      );
      const adapter = new AquaCoAdapter({
        billerId: 'biller-aquaco',
        httpClient: client,
      });

      const inquiryPromise = adapter.inquire({
        billerId: 'biller-aquaco',
        serviceId: 'svc-water',
        customerIdentifier: 'WTR-204060',
      });

      await vi.advanceTimersByTimeAsync(3_000);
      const result = await inquiryPromise;

      expect(capturedReq?.method).toBe('POST');
      expect(capturedReq?.url.toString()).toBe(
        'http://aquaco.local/soap/billing',
      );
      expect(capturedReq?.headers['content-type']).toContain('text/xml');
      expect(capturedReq?.headers.soapaction).toBe(
        '"http://aquaco.eg/billing/soap/InquireWaterBill"',
      );
      expect(capturedReq?.body).toContain(
        '<aq:SubscriberAccountNo>WTR-204060</aq:SubscriberAccountNo>',
      );

      expect(result).toEqual({
        status: BILLER_RESULT_STATUS.Confirmed,
        customerIdentifier: 'WTR-204060',
        customerName: 'Tarek & Sons Co.',
        dueAmount: '320.50',
        currency: 'EGP',
        minimumAmount: '320.50',
        maximumAmount: '320.50',
        allowsPartialPayment: false,
        allowsOverpayment: false,
        dueDate: '2026-12-28',
        billerInquiryReference: 'AQ-INQ-9001',
      });

      client.destroy();
    });

    it('parses a valid SOAP/XML payment confirmation response (4s latency) into a canonical Confirmed DTO', async () => {
      vi.useFakeTimers();
      let capturedReq: BillerHttpTransportRequest | undefined;

      const { transport } = createSoapMockTransport(
        (req) =>
          new Promise((resolve) => {
            capturedReq = req;
            setTimeout(() => {
              resolve({
                statusCode: 200,
                headers: { 'content-type': 'text/xml; charset=utf-8' },
                body: `<?xml version="1.0" encoding="UTF-8"?>
                  <soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.eg/billing/soap">
                    <soapenv:Body>
                      <aq:SubmitWaterPaymentResponse>
                        <aq:OperationStatus>CONFIRMED</aq:OperationStatus>
                        <aq:AquaTransactionId>AQ-TXN-20261213-77</aq:AquaTransactionId>
                        <aq:AquaReceiptNo>AQ-RCP-5544</aq:AquaReceiptNo>
                        <aq:PaidAmountEGP>320.50</aq:PaidAmountEGP>
                        <aq:ConfirmedAt>2026-12-13T21:15:00.000Z</aq:ConfirmedAt>
                      </aq:SubmitWaterPaymentResponse>
                    </soapenv:Body>
                  </soapenv:Envelope>`,
              });
            }, 4_000);
          }),
      );

      const client = new BillerHttpClient(
        'biller-aquaco',
        'http://aquaco.local/soap/billing',
        { transport },
      );
      const adapter = new AquaCoAdapter({
        billerId: 'biller-aquaco',
        httpClient: client,
      });

      const payPromise = adapter.pay({
        paymentReference: 'PAY-AQ-001',
        idempotencyKey: 'idem-aq-001',
        billerId: 'biller-aquaco',
        serviceId: 'svc-water',
        customerIdentifier: 'WTR-204060',
        amount: '320.50',
        currency: 'EGP',
      });

      await vi.advanceTimersByTimeAsync(4_000);
      const result = await payPromise;

      expect(capturedReq?.headers.soapaction).toBe(
        '"http://aquaco.eg/billing/soap/SubmitWaterPayment"',
      );
      expect(capturedReq?.body).toContain(
        '<aq:ExternalReference>PAY-AQ-001</aq:ExternalReference>',
      );
      expect(capturedReq?.body).toContain(
        '<aq:PaidAmountEGP>320.50</aq:PaidAmountEGP>',
      );

      expect(result).toEqual({
        status: BILLER_RESULT_STATUS.Confirmed,
        paymentReference: 'PAY-AQ-001',
        billerTransactionId: 'AQ-TXN-20261213-77',
        amount: '320.50',
        currency: 'EGP',
        confirmedAt: new Date('2026-12-13T21:15:00.000Z'),
        receiptNumber: 'AQ-RCP-5544',
      });

      client.destroy();
    });

    it('performs SOAP/XML requery and maps Confirmed, Accepted, Refused (ERR_PAYMENT_NOT_FOUND), and TechnicalError (server fault)', async () => {
      const responses: BillerHttpTransportResponse[] = [
        {
          statusCode: 200,
          headers: { 'content-type': 'text/xml' },
          body: `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.eg/billing/soap">
            <soap:Body>
              <aq:QueryPaymentStatusResponse>
                <aq:OperationStatus>CONFIRMED</aq:OperationStatus>
                <aq:AquaTransactionId>AQ-TXN-101</aq:AquaTransactionId>
                <aq:PaidAmountEGP>185.00</aq:PaidAmountEGP>
                <aq:ConfirmedAt>2026-12-13T21:20:00.000Z</aq:ConfirmedAt>
                <aq:AquaReceiptNo>AQ-RCP-101</aq:AquaReceiptNo>
              </aq:QueryPaymentStatusResponse>
            </soap:Body>
          </soap:Envelope>`,
        },
        {
          statusCode: 200,
          headers: { 'content-type': 'text/xml' },
          body: `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.eg/billing/soap">
            <soap:Body>
              <aq:QueryPaymentStatusResponse>
                <aq:OperationStatus>PROCESSING</aq:OperationStatus>
                <aq:AquaTransactionId>AQ-TXN-102</aq:AquaTransactionId>
              </aq:QueryPaymentStatusResponse>
            </soap:Body>
          </soap:Envelope>`,
        },
        {
          statusCode: 200,
          headers: { 'content-type': 'text/xml' },
          body: `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.eg/billing/soap">
            <soap:Body>
              <aq:QueryPaymentStatusResponse>
                <aq:OperationStatus>NOT_FOUND</aq:OperationStatus>
                <aq:ErrorCode>ERR_PAYMENT_NOT_FOUND</aq:ErrorCode>
              </aq:QueryPaymentStatusResponse>
            </soap:Body>
          </soap:Envelope>`,
        },
        {
          statusCode: 500,
          headers: { 'content-type': 'text/xml' },
          body: `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
            <soap:Body>
              <soap:Fault>
                <faultcode>soap:Server</faultcode>
                <faultstring>Oracle JDBC pool exhausted</faultstring>
              </soap:Fault>
            </soap:Body>
          </soap:Envelope>`,
        },
      ];

      let idx = 0;
      const { transport } = createSoapMockTransport(() => responses[idx++]!);
      const client = new BillerHttpClient(
        'biller-aquaco',
        'http://aquaco.local/soap/billing',
        { transport },
      );
      const adapter = new AquaCoAdapter({
        billerId: 'biller-aquaco',
        httpClient: client,
      });

      expect(await adapter.requery('PAY-AQ-R1')).toEqual({
        status: BILLER_RESULT_STATUS.Confirmed,
        paymentReference: 'PAY-AQ-R1',
        billerTransactionId: 'AQ-TXN-101',
        amount: '185.00',
        currency: 'EGP',
        confirmedAt: new Date('2026-12-13T21:20:00.000Z'),
        receiptNumber: 'AQ-RCP-101',
      });

      expect(await adapter.requery('PAY-AQ-R2')).toMatchObject({
        status: BILLER_RESULT_STATUS.Accepted,
        paymentReference: 'PAY-AQ-R2',
        billerTransactionId: 'AQ-TXN-102',
        amount: null,
        currency: 'EGP',
      });

      expect(await adapter.requery('PAY-AQ-R3')).toMatchObject({
        status: BILLER_RESULT_STATUS.NotFound,
        paymentReference: 'PAY-AQ-R3',
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.PAYMENT_NOT_FOUND,
        rawBillerErrorCode: 'ERR_PAYMENT_NOT_FOUND',
      });

      const serverFault = await adapter.requery('PAY-AQ-R4');
      expect(serverFault).toMatchObject({
        status: BILLER_RESULT_STATUS.TechnicalError,
        paymentReference: 'PAY-AQ-R4',
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR,
        rawBillerErrorCode: 'soap:Server',
        httpStatus: 500,
      });
      if (serverFault.status === BILLER_RESULT_STATUS.TechnicalError) {
        expect(serverFault.customerSafeReason).not.toContain('Oracle JDBC');
      }

      client.destroy();
    });
  });

  describe('Hard Case 3: Overpayment error mapping & XML error handling', () => {
    it('maps application-level AquaCo XML ERR_OVERPAYMENT to Refused (OVERPAYMENT_NOT_ALLOWED) while preserving rawBillerErrorCode', async () => {
      const { transport } = createSoapMockTransport(() => ({
        statusCode: 200,
        headers: { 'content-type': 'text/xml' },
        body: `<?xml version="1.0" encoding="UTF-8"?>
          <soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.eg/billing/soap">
            <soap:Body>
              <aq:SubmitWaterPaymentResponse>
                <aq:OperationStatus>REFUSED</aq:OperationStatus>
                <aq:ErrorCode>ERR_OVERPAYMENT</aq:ErrorCode>
                <aq:ErrorMessage>Submitted 500.00 EGP exceeds bill due 320.50 EGP in WaterBillingDB</aq:ErrorMessage>
              </aq:SubmitWaterPaymentResponse>
            </soap:Body>
          </soap:Envelope>`,
      }));

      const client = new BillerHttpClient(
        'biller-aquaco',
        'http://aquaco.local/soap/billing',
        { transport },
      );
      const adapter = new AquaCoAdapter({
        billerId: 'biller-aquaco',
        httpClient: client,
      });

      const result = await adapter.pay({
        paymentReference: 'PAY-OVERPAY-1',
        idempotencyKey: 'idem-overpay-1',
        billerId: 'biller-aquaco',
        serviceId: 'svc-water',
        customerIdentifier: 'WTR-204060',
        amount: '500.00',
        currency: 'EGP',
      });

      expect(result).toEqual({
        status: BILLER_RESULT_STATUS.Refused,
        paymentReference: 'PAY-OVERPAY-1',
        billerTransactionId: null,
        canonicalErrorCode:
          CANONICAL_BILLER_ERROR_CODES.OVERPAYMENT_NOT_ALLOWED,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[
            CANONICAL_BILLER_ERROR_CODES.OVERPAYMENT_NOT_ALLOWED
          ],
        rawBillerErrorCode: 'ERR_OVERPAYMENT',
      });
      if (result.status === BILLER_RESULT_STATUS.Refused) {
        expect(result.customerSafeReason).not.toContain('ERR_OVERPAYMENT');
        expect(result.customerSafeReason).not.toContain('WaterBillingDB');
      }

      client.destroy();
    });

    it('maps HTTP 500 SOAP Fault containing detail ERR_OVERPAYMENT to Refused (OVERPAYMENT_NOT_ALLOWED) rather than TechnicalError', async () => {
      const { transport } = createSoapMockTransport(() => ({
        statusCode: 500,
        headers: { 'content-type': 'text/xml' },
        body: `<?xml version="1.0" encoding="UTF-8"?>
          <soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.eg/billing/soap">
            <soap:Body>
              <soap:Fault>
                <faultcode>soap:Client</faultcode>
                <faultstring>Overpayment rejected by AquaCo billing core</faultstring>
                <detail>
                  <aq:BillingFault>
                    <aq:RejectionCode>ERR_OVERPAYMENT</aq:RejectionCode>
                  </aq:BillingFault>
                </detail>
              </soap:Fault>
            </soap:Body>
          </soap:Envelope>`,
      }));

      const client = new BillerHttpClient(
        'biller-aquaco',
        'http://aquaco.local/soap/billing',
        { transport },
      );
      const adapter = new AquaCoAdapter({
        billerId: 'biller-aquaco',
        httpClient: client,
      });

      const result = await adapter.pay({
        paymentReference: 'PAY-OVERPAY-FAULT',
        idempotencyKey: 'idem-overpay-fault',
        billerId: 'biller-aquaco',
        serviceId: 'svc-water',
        customerIdentifier: 'WTR-204060',
        amount: '900.00',
        currency: 'EGP',
      });

      expect(result).toEqual({
        status: BILLER_RESULT_STATUS.Refused,
        paymentReference: 'PAY-OVERPAY-FAULT',
        billerTransactionId: null,
        canonicalErrorCode:
          CANONICAL_BILLER_ERROR_CODES.OVERPAYMENT_NOT_ALLOWED,
        customerSafeReason:
          CANONICAL_ERROR_MESSAGES[
            CANONICAL_BILLER_ERROR_CODES.OVERPAYMENT_NOT_ALLOWED
          ],
        rawBillerErrorCode: 'ERR_OVERPAYMENT',
      });

      client.destroy();
    });

    it('maps other proprietary AquaCo XML refusal codes safely while preserving rawBillerErrorCode', async () => {
      const responses: BillerHttpTransportResponse[] = [
        {
          statusCode: 200,
          headers: { 'content-type': 'text/xml' },
          body: `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.eg/billing/soap">
            <soap:Body>
              <aq:InquireWaterBillResponse>
                <aq:OperationStatus>REFUSED</aq:OperationStatus>
                <aq:ErrorCode>ERR_ACCOUNT_NOT_FOUND</aq:ErrorCode>
              </aq:InquireWaterBillResponse>
            </soap:Body>
          </soap:Envelope>`,
        },
        {
          statusCode: 200,
          headers: { 'content-type': 'text/xml' },
          body: `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.eg/billing/soap">
            <soap:Body>
              <aq:SubmitWaterPaymentResponse>
                <aq:OperationStatus>REFUSED</aq:OperationStatus>
                <aq:ErrorCode>AQ_CUSTOM_LOCK_881</aq:ErrorCode>
              </aq:SubmitWaterPaymentResponse>
            </soap:Body>
          </soap:Envelope>`,
        },
      ];

      let idx = 0;
      const { transport } = createSoapMockTransport(() => responses[idx++]!);
      const client = new BillerHttpClient(
        'biller-aquaco',
        'http://aquaco.local/soap/billing',
        { transport },
      );
      const adapter = new AquaCoAdapter({
        billerId: 'biller-aquaco',
        httpClient: client,
      });

      const notFound = await adapter.inquire({
        billerId: 'biller-aquaco',
        serviceId: 'svc-water',
        customerIdentifier: 'WTR-MISSING',
      });
      expect(notFound).toMatchObject({
        status: BILLER_RESULT_STATUS.Refused,
        canonicalErrorCode:
          CANONICAL_BILLER_ERROR_CODES.INVALID_CUSTOMER_IDENTIFIER,
        rawBillerErrorCode: 'ERR_ACCOUNT_NOT_FOUND',
      });

      const unknownCode = await adapter.pay({
        paymentReference: 'PAY-AQ-UNK',
        idempotencyKey: 'idem-aq-unk',
        billerId: 'biller-aquaco',
        serviceId: 'svc-water',
        customerIdentifier: 'WTR-204060',
        amount: '100.00',
        currency: 'EGP',
      });
      expect(unknownCode).toMatchObject({
        status: BILLER_RESULT_STATUS.Refused,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_REFUSED,
        rawBillerErrorCode: 'AQ_CUSTOM_LOCK_881',
      });
      if (unknownCode.status === BILLER_RESULT_STATUS.Refused) {
        expect(unknownCode.customerSafeReason).not.toContain(
          'AQ_CUSTOM_LOCK_881',
        );
      }

      client.destroy();
    });

    it('maps malformed XML, mismatched tags, and XXE/DOCTYPE payloads to TechnicalError (INVALID_BILLER_RESPONSE) without leaking raw XML', async () => {
      const badPayloads = [
        '<soap:Envelope><soap:Body><aq:Unclosed></soap:Envelope>',
        '{"unexpected":"json instead of xml"}',
        '<!DOCTYPE foo [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]><soap:Envelope><soap:Body><aq:X>&xxe;</aq:X></soap:Body></soap:Envelope>',
      ];

      let idx = 0;
      const { transport } = createSoapMockTransport(() => ({
        statusCode: 200,
        headers: { 'content-type': 'text/xml' },
        body: badPayloads[idx++]!,
      }));

      const client = new BillerHttpClient(
        'biller-aquaco',
        'http://aquaco.local/soap/billing',
        { transport },
      );
      const adapter = new AquaCoAdapter({
        billerId: 'biller-aquaco',
        httpClient: client,
      });

      for (let i = 0; i < badPayloads.length; i++) {
        const res = await adapter.pay({
          paymentReference: `PAY-BAD-XML-${i}`,
          idempotencyKey: `idem-bad-xml-${i}`,
          billerId: 'biller-aquaco',
          serviceId: 'svc-water',
          customerIdentifier: 'WTR-204060',
          amount: '100.00',
          currency: 'EGP',
        });

        expect(res).toMatchObject({
          status: BILLER_RESULT_STATUS.TechnicalError,
          paymentReference: `PAY-BAD-XML-${i}`,
          canonicalErrorCode:
            CANONICAL_BILLER_ERROR_CODES.INVALID_BILLER_RESPONSE,
        });
        if (res.status === BILLER_RESULT_STATUS.TechnicalError) {
          expect(res.customerSafeReason).not.toContain('<soap:');
          expect(res.customerSafeReason).not.toContain('DOCTYPE');
          expect(res.customerSafeReason).not.toContain('file:///');
        }
      }

      client.destroy();
    });

    it('enforces strict 10-second timeout on hanging AquaCo SOAP calls and returns canonical Timeout DTO', async () => {
      vi.useFakeTimers();
      const { transport } = createSoapMockTransport(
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
        'biller-aquaco',
        'http://aquaco.local/soap/billing',
        { transport },
      );
      const adapter = new AquaCoAdapter({
        billerId: 'biller-aquaco',
        httpClient: client,
      });

      const payPromise = adapter.pay({
        paymentReference: 'PAY-AQ-TIMEOUT',
        idempotencyKey: 'idem-aq-timeout',
        billerId: 'biller-aquaco',
        serviceId: 'svc-water',
        customerIdentifier: 'WTR-204060',
        amount: '320.50',
        currency: 'EGP',
      });

      await vi.advanceTimersByTimeAsync(10_000);
      const result = await payPromise;

      expect(result).toMatchObject({
        status: BILLER_RESULT_STATUS.Timeout,
        paymentReference: 'PAY-AQ-TIMEOUT',
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT,
        rawBillerErrorCode: 'ETIMEDOUT',
      });

      client.destroy();
    });

    it('maps HTTP 401 and 403 authentication/authorization failures to TechnicalError across inquire, pay, and requery (never Refused)', async () => {
      const responses: BillerHttpTransportResponse[] = [
        {
          statusCode: 401,
          headers: { 'content-type': 'text/xml' },
          body: '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><soap:Fault><faultcode>soap:Client</faultcode><faultstring>Invalid credentials</faultstring></soap:Fault></soap:Body></soap:Envelope>',
        },
        {
          statusCode: 403,
          headers: { 'content-type': 'text/xml' },
          body: '',
        },
        {
          statusCode: 401,
          headers: { 'content-type': 'text/xml' },
          body: '',
        },
      ];
      let idx = 0;
      const { transport } = createSoapMockTransport(() => responses[idx++]!);
      const client = new BillerHttpClient(
        'biller-aquaco',
        'http://aquaco.local/soap/billing',
        { transport },
      );
      const adapter = new AquaCoAdapter({
        billerId: 'biller-aquaco',
        httpClient: client,
      });

      const inq = await adapter.inquire({
        billerId: 'biller-aquaco',
        serviceId: 'svc-water',
        customerIdentifier: 'WTR-204060',
      });
      expect(inq).toMatchObject({
        status: BILLER_RESULT_STATUS.TechnicalError,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR,
        httpStatus: 401,
      });

      const payRes = await adapter.pay({
        paymentReference: 'PAY-AQ-403',
        idempotencyKey: 'idem-aq-403',
        billerId: 'biller-aquaco',
        serviceId: 'svc-water',
        customerIdentifier: 'WTR-204060',
        amount: '320.50',
        currency: 'EGP',
      });
      expect(payRes).toMatchObject({
        status: BILLER_RESULT_STATUS.TechnicalError,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR,
        rawBillerErrorCode: 'HTTP_403',
        httpStatus: 403,
      });

      const reqRes = await adapter.requery('PAY-AQ-401');
      expect(reqRes).toMatchObject({
        status: BILLER_RESULT_STATUS.TechnicalError,
        canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.TECHNICAL_ERROR,
        rawBillerErrorCode: 'HTTP_401',
        httpStatus: 401,
      });

      client.destroy();
    });
  });

  describe('NestJS DI & BillerAdapterFactory integration', () => {
    it('resolves AquaCoAdapter via BillerAdapterFactory inside BillerIntegrationModule', async () => {
      const mockDb = {} as unknown as DrizzleDb;
      const adapterRow: BillerAdapter = {
        adapterId: 'adapter-aq-1',
        billerId: 'biller-aquaco-uuid',
        adapterType: 'SOAP_XML',
        endpointUrl: 'http://aquaco.local/soap/billing',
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
        billerCode: 'AquaCo',
        billerName: 'AquaCo',
        billerIsActive: true,
      });
      vi.spyOn(repo, 'findByBillerCode').mockResolvedValueOnce({
        ...adapterRow,
        billerCode: 'AquaCo',
        billerName: 'AquaCo',
        billerIsActive: true,
      });

      const factory = moduleRef.get(BillerAdapterFactory);
      const resolvedById = await factory.resolve('biller-aquaco-uuid');
      const resolvedByCode = await factory.resolveByBillerCode('AquaCo');

      expect(resolvedById).toBeInstanceOf(AquaCoAdapter);
      expect(resolvedByCode).toBeInstanceOf(AquaCoAdapter);
      expect(resolvedByCode.adapterType).toBe('SOAP_XML');

      await moduleRef.close();
    });
  });
});
