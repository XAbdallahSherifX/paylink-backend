/**
 * Deterministic test triggers and sample biller fixtures shared by local
 * Docker Compose mock servers and automated E2E tests.
 */

export const DEFAULT_HARD_CASE_2_TIMEOUT_MS = 12_000;
export const DEFAULT_AQUACO_DOCKER_LATENCY_MS = 2_500;
export const DEFAULT_TOPUPNET_WEBHOOK_SECRET =
  'paylink-dev-topupnet-webhook-secret';

export const ELECTROCO_FIXTURES = {
  MTR_SUCCESS: 'MTR-1001',
  MTR_SUCCESS_EXACT: 'MTR-1002',
  MTR_SUSPENDED: 'MTR-SUSPENDED',
  MTR_NOT_FOUND: 'MTR-NOTFOUND',
  MTR_TIMEOUT: 'MTR-TIMEOUT',
  MTR_UPSTREAM_ERROR: 'MTR-ERROR',
} as const;

export interface ElectroCoBillFixture {
  readonly meterNumber: string;
  readonly customerName: string;
  /** Exact DECIMAL(19, 2) EGP amount string. */
  readonly dueAmount: string;
  readonly minimumAmount: string;
  readonly maximumAmount: string;
  readonly allowsPartialPayment: boolean;
  readonly allowsOverpayment: boolean;
  readonly dueDate: string;
}

export const ELECTROCO_BILL_CATALOG: Readonly<
  Record<string, ElectroCoBillFixture>
> = {
  [ELECTROCO_FIXTURES.MTR_SUCCESS]: {
    meterNumber: ELECTROCO_FIXTURES.MTR_SUCCESS,
    customerName: 'Ahmed Mansour',
    dueAmount: '350.25',
    minimumAmount: '50.00',
    maximumAmount: '350.25',
    allowsPartialPayment: true,
    allowsOverpayment: false,
    dueDate: '2026-12-25',
  },
  [ELECTROCO_FIXTURES.MTR_SUCCESS_EXACT]: {
    meterNumber: ELECTROCO_FIXTURES.MTR_SUCCESS_EXACT,
    customerName: 'Salma Hassan',
    dueAmount: '125.00',
    minimumAmount: '125.00',
    maximumAmount: '125.00',
    allowsPartialPayment: false,
    allowsOverpayment: false,
    dueDate: '2026-12-28',
  },
};

export const AQUACO_FIXTURES = {
  ACCOUNT_SUCCESS: 'WTR-2001',
  ACCOUNT_SECONDARY: 'WTR-2002',
  ACCOUNT_OVERPAY_XML: 'WTR-OVERPAY',
  ACCOUNT_OVERPAY_SOAP_FAULT: 'WTR-OVERPAY-FAULT',
  ACCOUNT_NOT_FOUND: 'WTR-NOTFOUND',
  ACCOUNT_SUSPENDED: 'WTR-SUSPENDED',
  ACCOUNT_TIMEOUT: 'WTR-TIMEOUT',
  ACCOUNT_MALFORMED_XML: 'WTR-MALFORMED',
} as const;

export interface AquaCoBillFixture {
  readonly subscriberAccountNo: string;
  readonly subscriberName: string;
  /** Exact DECIMAL(19, 2) EGP amount string. */
  readonly dueAmount: string;
  readonly allowsPartialPayment: boolean;
  readonly allowsOverpayment: boolean;
  readonly dueDate: string;
}

export const AQUACO_BILL_CATALOG: Readonly<Record<string, AquaCoBillFixture>> =
  {
    [AQUACO_FIXTURES.ACCOUNT_SUCCESS]: {
      subscriberAccountNo: AQUACO_FIXTURES.ACCOUNT_SUCCESS,
      subscriberName: 'Tarek & Sons Co.',
      dueAmount: '320.50',
      allowsPartialPayment: false,
      allowsOverpayment: false,
      dueDate: '2026-12-28',
    },
    [AQUACO_FIXTURES.ACCOUNT_SECONDARY]: {
      subscriberAccountNo: AQUACO_FIXTURES.ACCOUNT_SECONDARY,
      subscriberName: 'Mona El-Sayed',
      dueAmount: '185.00',
      allowsPartialPayment: false,
      allowsOverpayment: false,
      dueDate: '2026-12-30',
    },
  };

export const TOPUPNET_FIXTURES = {
  MSISDN_SUCCESS: '+201001234567',
  MSISDN_DUPLICATE_CALLBACK: '+201000000006',
  MSISDN_TIMEOUT: '+201000000012',
  MSISDN_INVALID: '+201000000404',
  MSISDN_SUSPENDED: '+201000000403',
  MSISDN_ASYNC_REFUSE: '+201000000500',
} as const;

export const NETCO_SAMPLE_OUTBOUND_CSV = [
  'payment_reference,idempotency_key,subscriber_account,amount_egp,currency,staged_at',
  'PAY-NET-FIXTURE-001,idem-net-fixture-001,02-23456789,250.00,EGP,2026-12-13T18:00:00.000Z',
  'PAY-NET-FIXTURE-002,idem-net-fixture-002,02-98765432,180.50,EGP,2026-12-13T18:15:00.000Z',
].join('\n');

export const NETCO_SAMPLE_RESULT_CSV = [
  'payment_reference,status,biller_transaction_id,amount_egp,error_code,processed_at,receipt_number',
  'PAY-NET-FIXTURE-001,CONFIRMED,NET-TXN-20261214-01,250.00,,2026-12-14T07:00:00.000Z,NET-RCP-001',
  'PAY-NET-FIXTURE-002,REFUSED,,180.50,NET_LINE_TERMINATED,2026-12-14T07:01:00.000Z,',
].join('\n');
