import type http from 'node:http';
import { Decimal } from 'decimal.js';
import {
  AQUACO_BILL_CATALOG,
  AQUACO_FIXTURES,
  DEFAULT_HARD_CASE_2_TIMEOUT_MS,
} from './fixtures.js';
import {
  delayAbortable,
  getHeaderString,
  readRequestBody,
  sendJson,
  sendXml,
  startMockHttpServer,
  type MockBillerServerHandle,
} from './http-server.util.js';

const MockDecimal = Decimal.clone({
  precision: 24,
  rounding: Decimal.ROUND_HALF_UP,
});

export interface AquaCoMockOptions {
  readonly host?: string;
  readonly port?: number;
  /** Baseline SOAP latency in ms (0 in fast unit tests; e.g. 2500 in Docker Compose). */
  readonly defaultDelayMs?: number;
  /** Delay applied to Hard Case 2 timeout triggers (default 12,000 ms). */
  readonly timeoutDelayMs?: number;
}

interface StoredAquaCoPayment {
  readonly paymentReference: string;
  readonly transactionId: string;
  readonly receiptNumber: string;
  readonly amount: string;
  readonly confirmedAt: string;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractXmlTagText(xml: string, localTagName: string): string | null {
  const pattern = new RegExp(
    `<(?:[A-Za-z_][\\w.-]*:)?${localTagName}\\b[^>]*>([\\s\\S]*?)<\\/(?:[A-Za-z_][\\w.-]*:)?${localTagName}>`,
    'i',
  );
  const match = pattern.exec(xml);
  return match?.[1] !== undefined ? unescapeXml(match[1].trim()) : null;
}

function wrapSoapResponse(bodyXml: string): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.eg/billing/soap">',
    '  <soap:Body>',
    bodyXml,
    '  </soap:Body>',
    '</soap:Envelope>',
  ].join('\n');
}

function buildOverpaymentSoapFault(): string {
  return wrapSoapResponse(
    [
      '    <soap:Fault>',
      '      <faultcode>soap:Client</faultcode>',
      '      <faultstring>Overpayment rejected by AquaCo billing core</faultstring>',
      '      <detail>',
      '        <aq:BillingFault>',
      '          <aq:RejectionCode>ERR_OVERPAYMENT</aq:RejectionCode>',
      '        </aq:BillingFault>',
      '      </detail>',
      '    </soap:Fault>',
    ].join('\n'),
  );
}

function isTimeoutTrigger(
  scenario: string | null,
  ...identifiers: Array<string | null>
): boolean {
  if (scenario?.toLowerCase() === 'timeout') {
    return true;
  }
  return identifiers.some(
    (id) => typeof id === 'string' && id.toUpperCase().includes('TIMEOUT'),
  );
}

function isGreaterMoney(submitted: string, due: string): boolean {
  try {
    return new MockDecimal(submitted).gt(new MockDecimal(due));
  } catch {
    return false;
  }
}

/**
 * Lightweight AquaCo SOAP 1.1 XML over HTTP mock server supporting deterministic triggers:
 * - Immediate / slower SOAP success (`WTR-2001` due `320.50`, `WTR-2002` due `185.00`)
 * - Hard Case 3 overpayment refusal:
 *   - Submitting amount > `320.50` on `WTR-2001` or any amount on `WTR-OVERPAY` -> XML `ERR_OVERPAYMENT`
 *   - `WTR-OVERPAY-FAULT` or `x-mock-scenario: soap-fault-overpayment` -> HTTP 500 SOAP Fault with `ERR_OVERPAYMENT`
 * - Hard Case 2 12-second timeout (`WTR-TIMEOUT`, `*TIMEOUT*`, or `x-mock-scenario: timeout`)
 * - Account refusals (`WTR-NOTFOUND`, `WTR-SUSPENDED`) & malformed XML (`WTR-MALFORMED`)
 */
export async function createAquaCoMockServer(
  options: AquaCoMockOptions = {},
): Promise<MockBillerServerHandle> {
  const defaultDelayMs = options.defaultDelayMs ?? 0;
  const timeoutDelayMs =
    options.timeoutDelayMs ?? DEFAULT_HARD_CASE_2_TIMEOUT_MS;
  const payments = new Map<string, StoredAquaCoPayment>();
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
      sendJson(res, 200, { status: 'ok', service: 'aquaco-mock' });
      return;
    }

    if (method === 'POST' && pathname === '/__mock/reset') {
      payments.clear();
      sequence = 1;
      sendJson(res, 200, { reset: true });
      return;
    }

    if (method !== 'POST') {
      sendJson(res, 405, { errorCode: 'METHOD_NOT_ALLOWED' });
      return;
    }

    const rawXml = await readRequestBody(req);
    const soapAction = (getHeaderString(req, 'soapaction') ?? '').toLowerCase();

    const accountNo = extractXmlTagText(rawXml, 'SubscriberAccountNo');
    const paymentReference = extractXmlTagText(rawXml, 'ExternalReference');
    const paidAmount = extractXmlTagText(rawXml, 'PaidAmountEGP');

    const delayMs = isTimeoutTrigger(scenario, accountNo, paymentReference)
      ? timeoutDelayMs
      : defaultDelayMs;

    if (delayMs > 0) {
      const completed = await delayAbortable(delayMs, req, res, activeTimers);
      if (!completed) {
        return;
      }
    }

    if (
      accountNo === AQUACO_FIXTURES.ACCOUNT_MALFORMED_XML ||
      scenario === 'malformed-xml'
    ) {
      sendXml(res, 200, '<soap:Envelope><soap:Body><aq:Broken>');
      return;
    }

    // 1. Inquiry operation
    if (
      soapAction.includes('inquirewaterbill') ||
      rawXml.includes('InquireWaterBillRequest')
    ) {
      const subscriber = accountNo ?? '';
      if (subscriber === AQUACO_FIXTURES.ACCOUNT_NOT_FOUND) {
        sendXml(
          res,
          200,
          wrapSoapResponse(
            [
              '    <aq:InquireWaterBillResponse>',
              '      <aq:OperationStatus>REFUSED</aq:OperationStatus>',
              '      <aq:ErrorCode>ERR_ACCOUNT_NOT_FOUND</aq:ErrorCode>',
              '    </aq:InquireWaterBillResponse>',
            ].join('\n'),
          ),
        );
        return;
      }

      if (subscriber === AQUACO_FIXTURES.ACCOUNT_SUSPENDED) {
        sendXml(
          res,
          200,
          wrapSoapResponse(
            [
              '    <aq:InquireWaterBillResponse>',
              '      <aq:OperationStatus>REFUSED</aq:OperationStatus>',
              '      <aq:ErrorCode>ERR_ACCOUNT_SUSPENDED</aq:ErrorCode>',
              '    </aq:InquireWaterBillResponse>',
            ].join('\n'),
          ),
        );
        return;
      }

      const bill = AQUACO_BILL_CATALOG[subscriber] ?? {
        subscriberAccountNo: subscriber,
        subscriberName: 'AquaCo Customer',
        dueAmount: '150.00',
        allowsPartialPayment: false,
        allowsOverpayment: false,
        dueDate: '2026-12-31',
      };

      sendXml(
        res,
        200,
        wrapSoapResponse(
          [
            '    <aq:InquireWaterBillResponse>',
            '      <aq:OperationStatus>CONFIRMED</aq:OperationStatus>',
            `      <aq:SubscriberAccountNo>${escapeXml(bill.subscriberAccountNo)}</aq:SubscriberAccountNo>`,
            `      <aq:SubscriberName>${escapeXml(bill.subscriberName)}</aq:SubscriberName>`,
            `      <aq:OutstandingBalanceEGP>${escapeXml(bill.dueAmount)}</aq:OutstandingBalanceEGP>`,
            `      <aq:MinimumPayableEGP>${escapeXml(bill.dueAmount)}</aq:MinimumPayableEGP>`,
            `      <aq:MaximumPayableEGP>${escapeXml(bill.dueAmount)}</aq:MaximumPayableEGP>`,
            `      <aq:AllowPartialPayment>${String(bill.allowsPartialPayment)}</aq:AllowPartialPayment>`,
            `      <aq:AllowOverpayment>${String(bill.allowsOverpayment)}</aq:AllowOverpayment>`,
            `      <aq:DueDate>${escapeXml(bill.dueDate)}</aq:DueDate>`,
            `      <aq:InquiryRef>AQ-INQ-${sequence++}</aq:InquiryRef>`,
            '    </aq:InquireWaterBillResponse>',
          ].join('\n'),
        ),
      );
      return;
    }

    // 2. Payment operation
    if (
      soapAction.includes('submitwaterpayment') ||
      rawXml.includes('SubmitWaterPaymentRequest')
    ) {
      const subscriber = accountNo ?? '';
      const ref = paymentReference ?? `PAY-AQ-${sequence}`;
      const amount = paidAmount ?? '0.00';

      if (
        subscriber === AQUACO_FIXTURES.ACCOUNT_OVERPAY_SOAP_FAULT ||
        scenario === 'soap-fault-overpayment'
      ) {
        sendXml(res, 500, buildOverpaymentSoapFault());
        return;
      }

      const bill = AQUACO_BILL_CATALOG[subscriber];
      if (
        subscriber === AQUACO_FIXTURES.ACCOUNT_OVERPAY_XML ||
        scenario === 'overpayment' ||
        (bill !== undefined && isGreaterMoney(amount, bill.dueAmount))
      ) {
        sendXml(
          res,
          200,
          wrapSoapResponse(
            [
              '    <aq:SubmitWaterPaymentResponse>',
              '      <aq:OperationStatus>REFUSED</aq:OperationStatus>',
              '      <aq:ErrorCode>ERR_OVERPAYMENT</aq:ErrorCode>',
              '      <aq:ErrorMessage>Submitted payment exceeds AquaCo bill balance</aq:ErrorMessage>',
              '    </aq:SubmitWaterPaymentResponse>',
            ].join('\n'),
          ),
        );
        return;
      }

      if (subscriber === AQUACO_FIXTURES.ACCOUNT_NOT_FOUND) {
        sendXml(
          res,
          200,
          wrapSoapResponse(
            [
              '    <aq:SubmitWaterPaymentResponse>',
              '      <aq:OperationStatus>REFUSED</aq:OperationStatus>',
              '      <aq:ErrorCode>ERR_ACCOUNT_NOT_FOUND</aq:ErrorCode>',
              '    </aq:SubmitWaterPaymentResponse>',
            ].join('\n'),
          ),
        );
        return;
      }

      if (subscriber === AQUACO_FIXTURES.ACCOUNT_SUSPENDED) {
        sendXml(
          res,
          200,
          wrapSoapResponse(
            [
              '    <aq:SubmitWaterPaymentResponse>',
              '      <aq:OperationStatus>REFUSED</aq:OperationStatus>',
              '      <aq:ErrorCode>ERR_ACCOUNT_SUSPENDED</aq:ErrorCode>',
              '    </aq:SubmitWaterPaymentResponse>',
            ].join('\n'),
          ),
        );
        return;
      }

      const seq = sequence++;
      const stored: StoredAquaCoPayment = {
        paymentReference: ref,
        transactionId: `AQ-TXN-${String(seq).padStart(6, '0')}`,
        receiptNumber: `AQ-RCP-${String(seq).padStart(6, '0')}`,
        amount,
        confirmedAt: new Date().toISOString(),
      };
      payments.set(ref, stored);

      sendXml(
        res,
        200,
        wrapSoapResponse(
          [
            '    <aq:SubmitWaterPaymentResponse>',
            '      <aq:OperationStatus>CONFIRMED</aq:OperationStatus>',
            `      <aq:AquaTransactionId>${escapeXml(stored.transactionId)}</aq:AquaTransactionId>`,
            `      <aq:AquaReceiptNo>${escapeXml(stored.receiptNumber)}</aq:AquaReceiptNo>`,
            `      <aq:PaidAmountEGP>${escapeXml(stored.amount)}</aq:PaidAmountEGP>`,
            `      <aq:ConfirmedAt>${escapeXml(stored.confirmedAt)}</aq:ConfirmedAt>`,
            '    </aq:SubmitWaterPaymentResponse>',
          ].join('\n'),
        ),
      );
      return;
    }

    // 3. Requery operation
    if (
      soapAction.includes('querypaymentstatus') ||
      rawXml.includes('QueryPaymentStatusRequest')
    ) {
      const ref = paymentReference ?? '';
      const stored = payments.get(ref);
      if (!stored) {
        sendXml(
          res,
          200,
          wrapSoapResponse(
            [
              '    <aq:QueryPaymentStatusResponse>',
              '      <aq:OperationStatus>NOT_FOUND</aq:OperationStatus>',
              '      <aq:ErrorCode>ERR_PAYMENT_NOT_FOUND</aq:ErrorCode>',
              '    </aq:QueryPaymentStatusResponse>',
            ].join('\n'),
          ),
        );
        return;
      }

      sendXml(
        res,
        200,
        wrapSoapResponse(
          [
            '    <aq:QueryPaymentStatusResponse>',
            '      <aq:OperationStatus>CONFIRMED</aq:OperationStatus>',
            `      <aq:AquaTransactionId>${escapeXml(stored.transactionId)}</aq:AquaTransactionId>`,
            `      <aq:AquaReceiptNo>${escapeXml(stored.receiptNumber)}</aq:AquaReceiptNo>`,
            `      <aq:PaidAmountEGP>${escapeXml(stored.amount)}</aq:PaidAmountEGP>`,
            `      <aq:ConfirmedAt>${escapeXml(stored.confirmedAt)}</aq:ConfirmedAt>`,
            '    </aq:QueryPaymentStatusResponse>',
          ].join('\n'),
        ),
      );
      return;
    }

    sendXml(
      res,
      500,
      wrapSoapResponse(
        [
          '    <soap:Fault>',
          '      <faultcode>soap:Server</faultcode>',
          '      <faultstring>Unknown AquaCo SOAP operation</faultstring>',
          '    </soap:Fault>',
        ].join('\n'),
      ),
    );
  };

  return startMockHttpServer({
    name: 'aquaco-mock',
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
