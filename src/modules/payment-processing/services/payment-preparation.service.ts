import { randomBytes } from 'node:crypto';
import { InjectDrizzle } from '@nestjs/drizzle';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Role } from '../../../common/enums/role.enum.js';
import type { AuthenticatedUser } from '../../../common/interfaces/authenticated-user.interface.js';
import { addMoney, toMoney } from '../../../common/utils/money.util.js';
import type { DrizzleDb } from '../../../database/db.types.js';
import type {
  Biller,
  BillerService,
  Payment,
} from '../../../database/schema/index.js';
import { InsufficientFundsException } from '../../accounts-wallet/exceptions/accounts-wallet.exceptions.js';
import { UserRepository } from '../../accounts-wallet/repositories/user.repository.js';
import { WalletRepository } from '../../accounts-wallet/repositories/wallet.repository.js';
import { WalletsService } from '../../accounts-wallet/services/wallets.service.js';
import { AuditService } from '../../audit/audit.service.js';
import {
  AUDIT_ACTOR_ROLES,
  AUDIT_TARGET_ENTITIES,
} from '../../audit/constants/audit.constants.js';
import { BillerCatalogService } from '../../biller-catalog/biller-catalog.service.js';
import { BillerServiceRepository } from '../../biller-catalog/repositories/biller-service.repository.js';
import { BillerConfigurationError } from '../../biller-integration/errors/biller-integration.errors.js';
import { BillerAdapterFactory } from '../../biller-integration/factory/biller-adapter.factory.js';
import type { IBillerAdapter } from '../../biller-integration/interfaces/biller-adapter.interface.js';
import { FeesService } from '../../fees-commissions/fees.service.js';
import { FraudChecksService } from '../../fraud-checks/fraud-checks.service.js';
import type { FraudRejectionCode } from '../../fraud-checks/interfaces/fraud-rule-handler.interface.js';
import { toCairoCalendarDate } from '../../fraud-checks/rules/daily-limit.rule.js';
import {
  createPaymentDtoSchema,
  type CreatePaymentDto,
} from '../dto/create-payment.dto.js';
import { PaymentRepository } from '../repositories/payment.repository.js';
import { PaymentStateMachine } from '../state-machine/payment-state-machine.js';
import {
  PaymentIdempotencyService,
  toPaymentResultSummary,
  type PaymentResultSummaryDto,
} from './payment-idempotency.service.js';

export type PaymentRejectionCode = FraudRejectionCode | 'INSUFFICIENT_FUNDS';

export type PreparedPaymentResult =
  | {
      readonly outcome: 'DuplicateReplay';
      readonly payment: Payment;
      readonly result: PaymentResultSummaryDto;
      readonly requestPayloadHash: string;
    }
  | {
      readonly outcome: 'Rejected';
      readonly payment: Payment;
      readonly result: PaymentResultSummaryDto;
      readonly rejectionCode: PaymentRejectionCode;
      readonly reason: string;
      readonly requestPayloadHash: string;
    }
  | {
      readonly outcome: 'ReadyForBiller';
      readonly payment: Payment;
      readonly biller: Biller;
      readonly service: BillerService;
      readonly adapter: IBillerAdapter;
      readonly fundingWalletId: string;
      readonly requestPayloadHash: string;
      readonly customerMobileNumber: string | null;
      readonly notificationContact: {
        readonly customerMobile: string | null;
        readonly customerDeviceToken: string | null;
        readonly customerEmail: string | null;
      };
    };

function generatePaymentReference(now: Date): string {
  const cairoDateCompact = toCairoCalendarDate(now).replace(/-/g, '');
  const randomSuffix = randomBytes(4).toString('hex').toUpperCase();
  return `PAY-${cairoDateCompact}-${randomSuffix}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

@Injectable()
export class PaymentPreparationService {
  constructor(
    @InjectDrizzle() private readonly db: DrizzleDb,
    private readonly paymentRepository: PaymentRepository,
    private readonly paymentStateMachine: PaymentStateMachine,
    private readonly paymentIdempotencyService: PaymentIdempotencyService,
    private readonly billerCatalogService: BillerCatalogService,
    private readonly billerServiceRepository: BillerServiceRepository,
    private readonly billerAdapterFactory: BillerAdapterFactory,
    private readonly feesService: FeesService,
    private readonly fraudChecksService: FraudChecksService,
    private readonly userRepository: UserRepository,
    private readonly walletRepository: WalletRepository,
    private readonly walletsService: WalletsService,
    private readonly auditService: AuditService,
  ) {}

  /**
   * Orchestrates pre-biller payment preparation (FR-09, FR-10, FR-12, FR-16, FR-17):
   * 1. Idempotency deduplication & payload-hash check.
   * 2. Live actor, funding wallet, active biller/service, and active adapter validation.
   * 3. Exact DECIMAL(19, 2) fee, agent commission, and total amount snapshotting.
   * 4. Transaction 1: Insert `Initiated` payment and run `FraudChecksService`
   *    (committing `Initiated -> Rejected` + any velocity block & audit log atomically).
   * 5. Transaction 2: Atomic `Initiated -> FundsHeld -> placeHold -> SentToBiller`
   *    committed strictly BEFORE any external biller call (rolling back cleanly and
   *    recording `Initiated -> Rejected` on `InsufficientFundsException`).
   */
  async prepareAndHoldPayment(
    actor: AuthenticatedUser,
    dto: CreatePaymentDto,
    now: Date = new Date(),
  ): Promise<PreparedPaymentResult> {
    const parsed = createPaymentDtoSchema.safeParse(dto);
    if (!parsed.success) {
      const message =
        parsed.error.issues[0]?.message ?? 'Invalid payment submission payload';
      throw new BadRequestException(message);
    }
    const validated = parsed.data;

    const idempotency = await this.paymentIdempotencyService.checkIdempotency(
      actor.userId,
      validated,
    );
    if (idempotency.isDuplicate) {
      return {
        outcome: 'DuplicateReplay',
        payment: idempotency.payment,
        result: idempotency.result,
        requestPayloadHash: idempotency.requestPayloadHash,
      };
    }

    const user = await this.userRepository.findById(actor.userId);
    if (!user) {
      throw new UnauthorizedException(
        'Authenticated user account no longer exists',
      );
    }
    if (user.role !== Role.Customer && user.role !== Role.Agent) {
      throw new ForbiddenException(
        'Only Customer and Agent accounts can submit bill payments',
      );
    }

    const actorRole = user.role === Role.Agent ? Role.Agent : Role.Customer;
    const fundingWallet = await this.walletRepository.findByUserId(user.userId);
    if (!fundingWallet) {
      throw new NotFoundException('Wallet not found for authenticated user');
    }

    const biller = await this.billerCatalogService.getBiller(
      validated.billerId,
    );
    const service = await this.billerServiceRepository.findById(
      validated.serviceId,
    );
    if (!service) {
      throw new NotFoundException('Biller service not found');
    }
    if (service.billerId !== biller.billerId) {
      throw new BadRequestException(
        'Selected service does not belong to the specified biller',
      );
    }
    if (!biller.isActive) {
      throw new BadRequestException(
        'Selected biller is currently disabled and unavailable for payment',
      );
    }
    if (!service.isActive) {
      throw new BadRequestException(
        'Selected service is currently disabled and unavailable for payment',
      );
    }
    if (
      !isPlainRecord(service.requiredFieldsSchema) ||
      Object.keys(service.requiredFieldsSchema).length === 0
    ) {
      throw new BadRequestException(
        'Service required input fields are not configured',
      );
    }

    const serviceLimits = await this.billerCatalogService.getServiceLimits(
      service.serviceId,
    );
    const adapter = await this.resolveBillerAdapter(biller.billerId);

    const billAmount = toMoney(validated.billAmount);
    const serviceFee = toMoney(
      await this.feesService.calculateServiceFee(biller, billAmount, now),
    );
    const agentCommission =
      user.role === Role.Agent
        ? toMoney(this.feesService.calculateAgentCommission(serviceFee))
        : '0.00';
    const totalAmount = addMoney(billAmount, serviceFee);
    const paymentReference = generatePaymentReference(now);

    let initiationStage:
      | { readonly stage: 'Initiated'; readonly payment: Payment }
      | {
          readonly stage: 'Rejected';
          readonly payment: Payment;
          readonly rejectionCode: FraudRejectionCode;
          readonly reason: string;
        };

    try {
      initiationStage = await this.db.transaction(async (tx) => {
        const initiatedPayment = await this.paymentRepository.save(
          {
            idempotencyKey: validated.idempotencyKey,
            paymentReference,
            customerId: user.userId,
            agentId: user.role === Role.Agent ? user.userId : null,
            serviceId: service.serviceId,
            customerIdentifier: validated.customerIdentifier,
            billAmount,
            serviceFee,
            totalAmount,
            agentCommission,
            status: 'Initiated',
            failureReason: null,
            retryCount: 0,
            nextRetryAt: null,
            version: 1,
          },
          tx,
        );

        const fraudResult = await this.fraudChecksService.validatePayment({
          user,
          billAmount,
          idempotencyKey: validated.idempotencyKey,
          serviceLimits: {
            minAmount: serviceLimits.minAmount,
            maxAmount: serviceLimits.maxAmount,
          },
          currentPaymentPersisted: true,
          now,
          tx,
        });

        if (!fraudResult.passed) {
          const rejectedSnapshot = this.paymentStateMachine.transition(
            initiatedPayment,
            'Rejected',
          );
          const persistedRejected =
            await this.paymentRepository.updateWithVersion(
              initiatedPayment.paymentId,
              initiatedPayment.version,
              {
                status: rejectedSnapshot.status,
                failureReason: fraudResult.reason,
              },
              tx,
            );
          if (!persistedRejected) {
            throw new ConflictException(
              'Concurrent payment state modification detected',
            );
          }

          await this.auditService.logAction(
            {
              actorRole: AUDIT_ACTOR_ROLES.System,
              actorId: null,
              actionType: 'PaymentRejected',
              targetEntity: AUDIT_TARGET_ENTITIES.Payment,
              targetId: persistedRejected.paymentId,
              reason: fraudResult.reason,
              oldValue: { status: initiatedPayment.status },
              newValue: {
                status: persistedRejected.status,
                rejectionCode: fraudResult.code,
                ruleName: fraudResult.ruleName,
                paymentReference: persistedRejected.paymentReference,
                billAmount,
                serviceFee,
                totalAmount,
              },
            },
            tx,
          );

          return {
            stage: 'Rejected' as const,
            payment: persistedRejected,
            rejectionCode: fraudResult.code,
            reason: fraudResult.reason,
          };
        }

        return {
          stage: 'Initiated' as const,
          payment: initiatedPayment,
        };
      });
    } catch (error) {
      const concurrentReplay =
        await this.paymentIdempotencyService.resolveConcurrentInsertConflict(
          user.userId,
          validated,
          error,
        );
      return {
        outcome: 'DuplicateReplay',
        payment: concurrentReplay.payment,
        result: concurrentReplay.result,
        requestPayloadHash: concurrentReplay.requestPayloadHash,
      };
    }

    if (initiationStage.stage === 'Rejected') {
      return {
        outcome: 'Rejected',
        payment: initiationStage.payment,
        result: toPaymentResultSummary(initiationStage.payment),
        rejectionCode: initiationStage.rejectionCode,
        reason: initiationStage.reason,
        requestPayloadHash: idempotency.requestPayloadHash,
      };
    }

    const initiatedPayment = initiationStage.payment;

    try {
      const sentPayment = await this.db.transaction(async (tx) => {
        const lockedPayment =
          (await this.paymentRepository.findForUpdate(
            initiatedPayment.paymentId,
            tx,
          )) ?? initiatedPayment;

        const fundsHeldSnapshot = this.paymentStateMachine.transition(
          lockedPayment,
          'FundsHeld',
        );

        await this.walletsService.placeHold(
          fundingWallet.walletId,
          totalAmount,
          lockedPayment.paymentId,
          tx,
          {
            referenceCode: lockedPayment.paymentReference,
            actor: {
              actorRole,
              actorId: user.userId,
            },
            reason: `Wallet funds hold placed for payment ${lockedPayment.paymentReference}`,
          },
        );

        const sentToBillerSnapshot = this.paymentStateMachine.transition(
          fundsHeldSnapshot,
          'SentToBiller',
        );

        const persistedSent = await this.paymentRepository.updateWithVersion(
          lockedPayment.paymentId,
          lockedPayment.version,
          { status: sentToBillerSnapshot.status },
          tx,
        );
        if (!persistedSent) {
          throw new ConflictException(
            'Concurrent payment state modification detected',
          );
        }

        return persistedSent;
      });

      return {
        outcome: 'ReadyForBiller',
        payment: sentPayment,
        biller,
        service,
        adapter,
        fundingWalletId: fundingWallet.walletId,
        requestPayloadHash: idempotency.requestPayloadHash,
        customerMobileNumber: validated.customerMobileNumber ?? null,
        notificationContact:
          user.role === Role.Agent
            ? {
                customerMobile: validated.customerMobileNumber ?? null,
                customerDeviceToken: null,
                customerEmail: null,
              }
            : {
                customerMobile:
                  validated.customerMobileNumber ?? user.phoneNumber,
                customerDeviceToken: null,
                customerEmail: user.email,
              },
      };
    } catch (error) {
      if (error instanceof InsufficientFundsException) {
        const rejectedPayment = await this.db.transaction(async (tx) => {
          const lockedPayment =
            (await this.paymentRepository.findForUpdate(
              initiatedPayment.paymentId,
              tx,
            )) ?? initiatedPayment;
          const rejectedSnapshot = this.paymentStateMachine.transition(
            lockedPayment,
            'Rejected',
          );
          const persistedRejected =
            await this.paymentRepository.updateWithVersion(
              lockedPayment.paymentId,
              lockedPayment.version,
              {
                status: rejectedSnapshot.status,
                failureReason: error.message,
              },
              tx,
            );
          if (!persistedRejected) {
            throw new ConflictException(
              'Concurrent payment state modification detected',
            );
          }

          await this.auditService.logAction(
            {
              actorRole: AUDIT_ACTOR_ROLES.System,
              actorId: null,
              actionType: 'PaymentRejected',
              targetEntity: AUDIT_TARGET_ENTITIES.Payment,
              targetId: persistedRejected.paymentId,
              reason: error.message,
              oldValue: { status: lockedPayment.status },
              newValue: {
                status: persistedRejected.status,
                rejectionCode: 'INSUFFICIENT_FUNDS',
                paymentReference: persistedRejected.paymentReference,
                billAmount,
                serviceFee,
                totalAmount,
              },
            },
            tx,
          );

          return persistedRejected;
        });

        return {
          outcome: 'Rejected',
          payment: rejectedPayment,
          result: toPaymentResultSummary(rejectedPayment),
          rejectionCode: 'INSUFFICIENT_FUNDS',
          reason: error.message,
          requestPayloadHash: idempotency.requestPayloadHash,
        };
      }

      throw error;
    }
  }

  private async resolveBillerAdapter(
    billerId: string,
  ): Promise<IBillerAdapter> {
    try {
      return await this.billerAdapterFactory.resolve(billerId);
    } catch (error) {
      if (error instanceof BillerConfigurationError) {
        throw new ServiceUnavailableException(
          'Payments are currently unavailable for the selected biller',
        );
      }
      if (error instanceof HttpException) {
        throw error;
      }
      throw new ServiceUnavailableException(
        'Payments are currently unavailable for the selected biller',
      );
    }
  }
}
