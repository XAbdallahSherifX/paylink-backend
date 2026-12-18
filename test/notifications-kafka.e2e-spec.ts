import { randomUUID } from 'node:crypto';
import {
  AUTHENTICATION_MODULE_OPTIONS,
  JwtSigner,
  type AuthenticationModuleOptions,
} from '@nestjs/authentication';
import {
  StandardSchemaValidationPipe,
  type INestApplication,
} from '@nestjs/common';
import { getDrizzleToken } from '@nestjs/drizzle';
import type { MicroserviceOptions } from '@nestjs/microservices';
import { Test } from '@nestjs/testing';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { Role } from '../src/common/enums/role.enum.js';
import {
  buildKafkaMicroserviceOptions,
  isKafkaEnabled,
} from '../src/common/messaging/kafka.config.js';
import { addMoney } from '../src/common/utils/money.util.js';
import type { DrizzleDb } from '../src/database/db.types.js';
import { notifications, payments } from '../src/database/schema/index.js';
import { LedgerEntryRepository } from '../src/modules/accounts-wallet/repositories/ledger-entry.repository.js';
import { UserRepository } from '../src/modules/accounts-wallet/repositories/user.repository.js';
import { WalletRepository } from '../src/modules/accounts-wallet/repositories/wallet.repository.js';
import { WalletsService } from '../src/modules/accounts-wallet/services/wallets.service.js';
import { BillerServiceRepository } from '../src/modules/biller-catalog/repositories/biller-service.repository.js';
import { BillerRepository } from '../src/modules/biller-catalog/repositories/biller.repository.js';
import { CatalogMetaRepository } from '../src/modules/biller-catalog/repositories/catalog-meta.repository.js';
import {
  BILLER_RESULT_STATUS,
  type BillerPaymentResult,
} from '../src/modules/biller-integration/dto/biller-result.dto.js';
import { CANONICAL_BILLER_ERROR_CODES } from '../src/modules/biller-integration/errors/biller-error.types.js';
import { BillerAdapterFactory } from '../src/modules/biller-integration/factory/biller-adapter.factory.js';
import type { IBillerAdapter } from '../src/modules/biller-integration/interfaces/biller-adapter.interface.js';
import { FeeRuleRepository } from '../src/modules/fees-commissions/repositories/fee-rule.repository.js';
import { NOTIFICATION_RETRY_DELAYS_MS } from '../src/modules/notifications/constants/notifications.constants.js';
import {
  NOTIFICATION_CHANNELS,
  NOTIFICATION_STATUSES,
} from '../src/modules/notifications/contracts/notification-record.contract.js';
import { NotificationsRetryCron } from '../src/modules/notifications/cron/notifications-retry.cron.js';
import {
  PUSH_PROVIDER,
  SMS_PROVIDER,
  type ProviderMessage,
  type ProviderResult,
} from '../src/modules/notifications/ports/notification-provider.port.js';
import { PAYMENT_EVENT_PUBLISHER } from '../src/modules/payment-processing/ports/payment-event-publisher.port.js';
import { KafkaPaymentEventPublisher } from '../src/modules/payment-processing/publishers/kafka-payment-event.publisher.js';
import { PaymentRepository } from '../src/modules/payment-processing/repositories/payment.repository.js';
import { PaymentExecutionService } from '../src/modules/payment-processing/services/payment-execution.service.js';

async function pollUntil<T>(
  fn: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 15_000,
  intervalMs = 150,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastValue = await fn();
  while (!predicate(lastValue)) {
    if (Date.now() >= deadline) {
      return lastValue;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, intervalMs);
    });
    lastValue = await fn();
  }
  return lastValue;
}

describe.skipIf(!isKafkaEnabled())(
  'Notifications Kafka Integration (e2e — Docker Kafka + Postgres)',
  () => {
    const runTag = randomUUID().slice(0, 8);
    const originalGroupId = process.env.KAFKA_CONSUMER_GROUP_ID;

    let app: INestApplication;
    let db: DrizzleDb;
    let walletsService: WalletsService;
    let paymentRepo: PaymentRepository;
    let executionService: PaymentExecutionService;
    let publisher: KafkaPaymentEventPublisher;
    let retryCron: NotificationsRetryCron;

    let userRepo: UserRepository;
    let walletRepo: WalletRepository;
    let ledgerRepo: LedgerEntryRepository;
    let accessTokenOptions: NonNullable<
      AuthenticationModuleOptions['accessToken']
    >;

    let customerId: string;
    let customerWalletId: string;
    let customerPhone: string;
    let billerId: string;
    let serviceId: string;
    let customerToken: string;

    async function createTestCustomer(suffix: string): Promise<{
      userId: string;
      walletId: string;
      phone: string;
      token: string;
    }> {
      const randDigits = String(
        Math.floor(10_000_000 + Math.random() * 89_999_999),
      );
      const phone = `+2010${randDigits}`;
      const user = await userRepo.save({
        fullName: `Kafka E2E ${runTag}-${suffix}`,
        phoneNumber: phone,
        email: `kafka-e2e-${runTag}-${suffix}@example.com`,
        passwordHash: 'argon2-test-hash',
        role: 'Customer',
        verificationLevel: 'Verified',
      });
      const wallet = await walletRepo.save({
        userId: user.userId,
        currency: 'EGP',
        availableBalance: '10000.00',
        heldBalance: '0.00',
      });
      await ledgerRepo.append({
        walletId: wallet.walletId,
        triggerId: randomUUID(),
        entryType: 'TopUp',
        amount: '10000.00',
        referenceCode: `TOP-KFK-${runTag}-${suffix}`,
      });
      const token = new JwtSigner({
        key: accessTokenOptions.key,
        issuer: accessTokenOptions.issuer,
        audience: accessTokenOptions.audience,
        ttl: '15m',
      }).sign({ sub: user.userId, role: 'Customer' });

      return {
        userId: user.userId,
        walletId: wallet.walletId,
        phone,
        token,
      };
    }

    const smsSpy = {
      send: vi.fn<(msg: ProviderMessage) => Promise<ProviderResult>>(),
    };
    const pushSpy = {
      send: vi.fn<(msg: ProviderMessage) => Promise<ProviderResult>>(),
    };
    const adapterPayMock =
      vi.fn<IBillerAdapter['pay']>();

    beforeAll(async () => {
      process.env.KAFKA_CONSUMER_GROUP_ID = `paylink-kafka-e2e-${runTag}`;

      const mockAdapterFactory = {
        resolve: vi.fn(async (id: string): Promise<IBillerAdapter> => ({
          billerId: id,
          adapterType: 'REST_JSON',
          inquire: vi.fn(),
          pay: adapterPayMock,
          requery: vi.fn(),
        })),
      };

      const moduleRef = await Test.createTestingModule({
        imports: [AppModule],
      })
        .overrideProvider(SMS_PROVIDER)
        .useValue(smsSpy)
        .overrideProvider(PUSH_PROVIDER)
        .useValue(pushSpy)
        .overrideProvider(NOTIFICATION_RETRY_DELAYS_MS)
        .useValue([10, 10, 10])
        .overrideProvider(BillerAdapterFactory)
        .useValue(mockAdapterFactory)
        .compile();

      app = moduleRef.createNestApplication();
      app.useGlobalPipes(new StandardSchemaValidationPipe());
      app.connectMicroservice<MicroserviceOptions>(
        buildKafkaMicroserviceOptions(),
      );
      await app.startAllMicroservices();
      await app.init();

      await new Promise<void>((resolve) => {
        setTimeout(resolve, 1_500);
      });

      db = moduleRef.get<DrizzleDb>(getDrizzleToken());
      userRepo = moduleRef.get(UserRepository);
      walletRepo = moduleRef.get(WalletRepository);
      ledgerRepo = moduleRef.get(LedgerEntryRepository);
      const billerRepo = moduleRef.get(BillerRepository);
      const serviceRepo = moduleRef.get(BillerServiceRepository);
      const catalogMetaRepo = moduleRef.get(CatalogMetaRepository);
      const feeRuleRepo = moduleRef.get(FeeRuleRepository);

      walletsService = moduleRef.get(WalletsService);
      paymentRepo = moduleRef.get(PaymentRepository);
      executionService = moduleRef.get(PaymentExecutionService);
      publisher = moduleRef.get(PAYMENT_EVENT_PUBLISHER);
      retryCron = moduleRef.get(NotificationsRetryCron);
      accessTokenOptions = moduleRef.get<AuthenticationModuleOptions>(
        AUTHENTICATION_MODULE_OPTIONS,
      ).accessToken!;

      const primaryCustomer = await createTestCustomer('main');
      customerId = primaryCustomer.userId;
      customerWalletId = primaryCustomer.walletId;
      customerPhone = primaryCustomer.phone;
      customerToken = primaryCustomer.token;

      const biller = await billerRepo.save({
        name: `KafkaBiller-${runTag}`,
        category: 'Electricity',
        isActive: true,
      });
      billerId = biller.billerId;
      await catalogMetaRepo.saveCode(billerId, `KFK${runTag.toUpperCase()}`);

      const service = await serviceRepo.save({
        billerId,
        serviceName: `Electricity-${runTag}`,
        requiredFieldsSchema: { meterNumber: 'string' },
        isActive: true,
      });
      serviceId = service.serviceId;
      await catalogMetaRepo.saveLimits(serviceId, {
        minAmount: '5.00',
        maxAmount: '10000.00',
        supportsLiveInquiry: false,
      });

      await feeRuleRepo.upsert({
        billerId,
        strategyType: 'FIXED',
        config: { fee: '2.50' },
      });
    }, 60_000);

    beforeEach(() => {
      smsSpy.send.mockReset();
      pushSpy.send.mockReset();
      adapterPayMock.mockReset();

      smsSpy.send.mockImplementation(async (msg) => ({
        providerMessageId: `sms-${msg.notificationId}`,
        acceptedAt: new Date(),
      }));
      pushSpy.send.mockImplementation(async (msg) => ({
        providerMessageId: `push-${msg.notificationId}`,
        acceptedAt: new Date(),
      }));
    });

    afterAll(async () => {
      if (originalGroupId === undefined) {
        delete process.env.KAFKA_CONSUMER_GROUP_ID;
      } else {
        process.env.KAFKA_CONSUMER_GROUP_ID = originalGroupId;
      }
      if (app) {
        await app.close();
      }
    }, 30_000);

    async function findNotificationsByRef(paymentReference: string) {
      return db
        .select()
        .from(notifications)
        .where(eq(notifications.paymentReference, paymentReference));
    }

    async function createSentPaymentInDb(
      paymentReference: string,
      billAmount = '100.00',
    ) {
      const totalAmount = addMoney(billAmount, '2.50');
      return db.transaction(async (tx) => {
        const saved = await paymentRepo.save(
          {
            idempotencyKey: `idem-${paymentReference}`,
            paymentReference,
            customerId,
            agentId: null,
            serviceId,
            customerIdentifier: 'MTR-KFK-001',
            billAmount,
            serviceFee: '2.50',
            totalAmount,
            agentCommission: '0.00',
            status: 'SentToBiller',
            failureReason: null,
            retryCount: 0,
            nextRetryAt: null,
            version: 1,
          },
          tx,
        );
        await walletsService.placeHold(
          customerWalletId,
          totalAmount,
          saved.paymentId,
          tx,
          {
            referenceCode: paymentReference,
            actor: { actorRole: Role.Customer, actorId: customerId },
            reason: `E2E test hold for ${paymentReference}`,
          },
        );
        return saved;
      });
    }

    it('1) pay -> Confirmed publishes payment.completed and Kafka consumer creates SMS + Push rows -> Delivered', async () => {
      adapterPayMock.mockImplementation(async (input) => ({
        status: BILLER_RESULT_STATUS.Confirmed,
        paymentReference: input.paymentReference,
        billerTransactionId: `TX-${input.paymentReference}`,
        amount: input.amount,
        currency: 'EGP',
        confirmedAt: new Date(),
        receiptNumber: `RCPT-${input.paymentReference}`,
      }));

      // 1a) Full HTTP POST /payments path -> real Kafka -> real Postgres SMS row
      const httpRes = await request(app.getHttpServer())
        .post('/payments')
        .set({ Authorization: `Bearer ${customerToken}` })
        .send({
          idempotencyKey: `idem-kfk-1a-${runTag}`,
          billerId,
          serviceId,
          customerIdentifier: 'MTR-KFK-1A',
          billAmount: '150.00',
        })
        .expect(201);

      expect(httpRes.body.status).toBe('Completed');
      const httpRef = String(httpRes.body.paymentReference);
      const httpRows = await pollUntil(
        () => findNotificationsByRef(httpRef),
        (rows) =>
          rows.length === 1 &&
          rows[0]?.status === NOTIFICATION_STATUSES.Delivered,
      );
      expect(httpRows).toHaveLength(1);
      expect(httpRows[0]?.channel).toBe(NOTIFICATION_CHANNELS.SMS);
      expect(httpRows[0]?.status).toBe(NOTIFICATION_STATUSES.Delivered);
      expect(httpRows[0]?.messageBody).toContain('152.50 EGP');

      // 1b) Dispatch with both mobile + push device token -> real Kafka -> SMS + Push Delivered
      const dualRef = `PAY-KFK-${runTag}-DUAL1`;
      const dualPayment = await createSentPaymentInDb(dualRef, '200.00');
      const execResult = await executionService.dispatchAndResolvePayment({
        payment: dualPayment,
        billerId,
        fundingWalletId: customerWalletId,
        requestPayloadHash: 'b'.repeat(64),
        billerName: `KafkaBiller-${runTag}`,
        customerMobile: customerPhone,
        customerDeviceToken: `fcm-kfk-${runTag}-1`,
      });
      expect(execResult.payment.status).toBe('Completed');

      const dualRows = await pollUntil(
        () => findNotificationsByRef(dualRef),
        (rows) =>
          rows.length === 2 &&
          rows.every((row) => row.status === NOTIFICATION_STATUSES.Delivered),
      );
      expect(dualRows).toHaveLength(2);
      expect(dualRows.map((r) => r.channel).sort()).toEqual([
        NOTIFICATION_CHANNELS.Push,
        NOTIFICATION_CHANNELS.SMS,
      ]);
      for (const row of dualRows) {
        expect(row.deliveredAt).toBeInstanceOf(Date);
        expect(row.messageBody).toContain('202.50 EGP');
      }
    }, 30_000);

    it('2) duplicate Kafka produce for the same payment creates no duplicate rows and sends once per channel', async () => {
      const dupRef = `PAY-KFK-${runTag}-DUP2`;
      const dupPayment = await createSentPaymentInDb(dupRef, '80.00');
      const eventPayload = {
        paymentId: dupPayment.paymentId,
        paymentReference: dupRef,
        customerId,
        agentId: null,
        billAmount: '80.00',
        serviceFee: '2.50',
        totalAmount: '82.50',
        completedAt: new Date(),
        billerName: `KafkaBiller-${runTag}`,
        customerMobile: customerPhone,
        customerDeviceToken: `fcm-kfk-${runTag}-2`,
      };

      publisher.publishCompleted(eventPayload);
      const firstPass = await pollUntil(
        () => findNotificationsByRef(dupRef),
        (rows) =>
          rows.length === 2 &&
          rows.every((r) => r.status === NOTIFICATION_STATUSES.Delivered),
      );
      expect(firstPass).toHaveLength(2);

      const smsCallsBefore = smsSpy.send.mock.calls.filter(
        ([msg]) => msg.paymentReference === dupRef,
      ).length;
      const pushCallsBefore = pushSpy.send.mock.calls.filter(
        ([msg]) => msg.paymentReference === dupRef,
      ).length;
      expect(smsCallsBefore).toBe(1);
      expect(pushCallsBefore).toBe(1);

      // Produce duplicate message to Kafka
      publisher.publishCompleted(eventPayload);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 1_500);
      });

      const afterDup = await findNotificationsByRef(dupRef);
      expect(afterDup).toHaveLength(2);
      expect(
        smsSpy.send.mock.calls.filter(
          ([msg]) => msg.paymentReference === dupRef,
        ),
      ).toHaveLength(1);
      expect(
        pushSpy.send.mock.calls.filter(
          ([msg]) => msg.paymentReference === dupRef,
        ),
      ).toHaveLength(1);
    }, 30_000);

    it('3) Hard Case 5: SMS always rejects while Push delivers first pass; 3 cron triggers -> SMS retryCount 3 Undelivered, 4 total SMS calls, payment stays Completed', async () => {
      const hc5Ref = `PAY-KFK-${runTag}-HC5`;
      smsSpy.send.mockImplementation(async (msg) => {
        if (msg.paymentReference === hc5Ref) {
          throw new Error('SMS hard outage');
        }
        return { providerMessageId: `sms-${msg.notificationId}` };
      });

      adapterPayMock.mockImplementation(async (input) => ({
        status: BILLER_RESULT_STATUS.Confirmed,
        paymentReference: input.paymentReference,
        billerTransactionId: `TX-${input.paymentReference}`,
        amount: input.amount,
        currency: 'EGP',
        confirmedAt: new Date(),
      }));

      const hc5Payment = await createSentPaymentInDb(hc5Ref, '120.00');
      await executionService.dispatchAndResolvePayment({
        payment: hc5Payment,
        billerId,
        fundingWalletId: customerWalletId,
        requestPayloadHash: 'c'.repeat(64),
        billerName: `KafkaBiller-${runTag}`,
        customerMobile: customerPhone,
        customerDeviceToken: `fcm-kfk-${runTag}-hc5`,
      });

      const initialRows = await pollUntil(
        () => findNotificationsByRef(hc5Ref),
        (rows) => {
          const push = rows.find((r) => r.channel === NOTIFICATION_CHANNELS.Push);
          const sms = rows.find((r) => r.channel === NOTIFICATION_CHANNELS.SMS);
          return (
            push?.status === NOTIFICATION_STATUSES.Delivered &&
            sms?.status === NOTIFICATION_STATUSES.Pending &&
            sms?.nextRetryAt !== null
          );
        },
      );

      expect(initialRows).toHaveLength(2);
      expect(
        smsSpy.send.mock.calls.filter(([m]) => m.paymentReference === hc5Ref),
      ).toHaveLength(1);

      for (let attempt = 1; attempt <= 3; attempt += 1) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 25);
        });
        await retryCron.handleRetries();
      }

      const finalRows = await findNotificationsByRef(hc5Ref);
      const finalSms = finalRows.find(
        (r) => r.channel === NOTIFICATION_CHANNELS.SMS,
      );
      const finalPush = finalRows.find(
        (r) => r.channel === NOTIFICATION_CHANNELS.Push,
      );

      expect(finalSms?.status).toBe(NOTIFICATION_STATUSES.Undelivered);
      expect(finalSms?.retryCount).toBe(3);
      expect(finalSms?.deliveredAt).toBeNull();
      expect(finalSms?.nextRetryAt).toBeNull();
      expect(
        smsSpy.send.mock.calls.filter(([m]) => m.paymentReference === hc5Ref),
      ).toHaveLength(4);

      expect(finalPush?.status).toBe(NOTIFICATION_STATUSES.Delivered);
      expect(
        pushSpy.send.mock.calls.filter(([m]) => m.paymentReference === hc5Ref),
      ).toHaveLength(1);

      const [persistedPayment] = await db
        .select()
        .from(payments)
        .where(eq(payments.paymentReference, hc5Ref));
      expect(persistedPayment?.status).toBe('Completed');
    }, 30_000);

    it('4) partial availability sends only SMS when token absent and only Push when mobile absent', async () => {
      adapterPayMock.mockImplementation(async (input) => ({
        status: BILLER_RESULT_STATUS.Confirmed,
        paymentReference: input.paymentReference,
        billerTransactionId: `TX-${input.paymentReference}`,
        amount: input.amount,
        currency: 'EGP',
        confirmedAt: new Date(),
      }));

      // Mobile only
      const mobileOnlyRef = `PAY-KFK-${runTag}-MOB4`;
      const mobileOnlyPayment = await createSentPaymentInDb(
        mobileOnlyRef,
        '60.00',
      );
      await executionService.dispatchAndResolvePayment({
        payment: mobileOnlyPayment,
        billerId,
        fundingWalletId: customerWalletId,
        requestPayloadHash: 'd'.repeat(64),
        billerName: `KafkaBiller-${runTag}`,
        customerMobile: customerPhone,
        customerDeviceToken: null,
      });

      const mobileRows = await pollUntil(
        () => findNotificationsByRef(mobileOnlyRef),
        (rows) =>
          rows.length === 1 &&
          rows[0]?.status === NOTIFICATION_STATUSES.Delivered,
      );
      expect(mobileRows).toHaveLength(1);
      expect(mobileRows[0]?.channel).toBe(NOTIFICATION_CHANNELS.SMS);
      expect(
        pushSpy.send.mock.calls.filter(
          ([m]) => m.paymentReference === mobileOnlyRef,
        ),
      ).toHaveLength(0);

      // Token only
      const tokenOnlyRef = `PAY-KFK-${runTag}-TOK4`;
      const tokenOnlyPayment = await createSentPaymentInDb(
        tokenOnlyRef,
        '70.00',
      );
      await executionService.dispatchAndResolvePayment({
        payment: tokenOnlyPayment,
        billerId,
        fundingWalletId: customerWalletId,
        requestPayloadHash: 'e'.repeat(64),
        billerName: `KafkaBiller-${runTag}`,
        customerMobile: null,
        customerDeviceToken: `fcm-only-${runTag}`,
      });

      const tokenRows = await pollUntil(
        () => findNotificationsByRef(tokenOnlyRef),
        (rows) =>
          rows.length === 1 &&
          rows[0]?.status === NOTIFICATION_STATUSES.Delivered,
      );
      expect(tokenRows).toHaveLength(1);
      expect(tokenRows[0]?.channel).toBe(NOTIFICATION_CHANNELS.Push);
      expect(
        smsSpy.send.mock.calls.filter(
          ([m]) => m.paymentReference === tokenOnlyRef,
        ),
      ).toHaveLength(0);
    }, 30_000);

    it('5) biller Timeout -> Unknown creates zero Kafka publishes, zero notification rows, and zero sends', async () => {
      const timeoutCustomer = await createTestCustomer('s5');
      adapterPayMock.mockImplementation(
        async (input): Promise<BillerPaymentResult> => ({
          status: BILLER_RESULT_STATUS.Timeout,
          paymentReference: input.paymentReference,
          canonicalErrorCode: CANONICAL_BILLER_ERROR_CODES.BILLER_TIMEOUT,
          customerSafeReason: 'Biller timeout while verifying payment.',
          rawBillerErrorCode: 'ETIMEDOUT',
          elapsedMs: 10_000,
        }),
      );

      const res = await request(app.getHttpServer())
        .post('/payments')
        .set({ Authorization: `Bearer ${timeoutCustomer.token}` })
        .send({
          idempotencyKey: `idem-kfk-unk5-${runTag}`,
          billerId,
          serviceId,
          customerIdentifier: 'MTR-KFK-UNK5',
          billAmount: '90.00',
        })
        .expect(201);

      expect(res.body.status).toBe('Unknown');
      const unkRef = String(res.body.paymentReference);

      await new Promise<void>((resolve) => {
        setTimeout(resolve, 1_500);
      });

      expect(await findNotificationsByRef(unkRef)).toHaveLength(0);
      expect(
        smsSpy.send.mock.calls.filter(([m]) => m.paymentReference === unkRef),
      ).toHaveLength(0);
      expect(
        pushSpy.send.mock.calls.filter(([m]) => m.paymentReference === unkRef),
      ).toHaveLength(0);
    }, 30_000);

    it('6) Refused -> payment.failed produces safe-reason notification body with no raw biller codes', async () => {
      const refusedCustomer = await createTestCustomer('s6');
      adapterPayMock.mockImplementation(
        async (input): Promise<BillerPaymentResult> => ({
          status: BILLER_RESULT_STATUS.Refused,
          paymentReference: input.paymentReference,
          billerTransactionId: `REF-${input.paymentReference}`,
          canonicalErrorCode:
            CANONICAL_BILLER_ERROR_CODES.OVERPAYMENT_NOT_ALLOWED,
          customerSafeReason:
            'Payment amount exceeds the outstanding bill balance.',
          rawBillerErrorCode: 'RAW_SOAP_ERR_402',
        }),
      );

      const res = await request(app.getHttpServer())
        .post('/payments')
        .set({ Authorization: `Bearer ${refusedCustomer.token}` })
        .send({
          idempotencyKey: `idem-kfk-fail6-${runTag}`,
          billerId,
          serviceId,
          customerIdentifier: 'MTR-KFK-FAIL6',
          billAmount: '110.00',
        })
        .expect(201);

      expect(res.body.status).toBe('Refunded');
      const failRef = String(res.body.paymentReference);

      const rows = await pollUntil(
        () => findNotificationsByRef(failRef),
        (items) =>
          items.length === 1 &&
          items[0]?.status === NOTIFICATION_STATUSES.Delivered,
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]?.outcome).toBe('Failed');
      expect(rows[0]?.messageBody).toContain(
        'Payment amount exceeds the outstanding bill balance.',
      );
      expect(rows[0]?.messageBody).toMatch(/released|refund/i);
      expect(rows[0]?.messageBody).not.toContain('RAW_SOAP_ERR_402');
    }, 30_000);
  },
);
