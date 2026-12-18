import { randomUUID } from 'node:crypto';
import { InjectDrizzle } from '@nestjs/drizzle';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { Role } from '../../../common/enums/role.enum.js';
import {
  addMoney,
  compareMoney,
  isPositiveMoney,
  subtractMoney,
  toMoney,
} from '../../../common/utils/money.util.js';
import type { DrizzleDb, DrizzleTx } from '../../../database/db.types.js';
import type {
  LedgerEntry,
  PlatformLedgerEntry,
  User,
  Wallet,
  WalletTopUp,
  WalletTopupSource,
} from '../../../database/schema/index.js';
import { AuditService } from '../../audit/audit.service.js';
import {
  AUDIT_ACTION_TYPES,
  AUDIT_ACTOR_ROLES,
  AUDIT_TARGET_ENTITIES,
  AUDIT_USER_ROLES,
  MAX_AUDIT_REASON_LENGTH,
  type AuditUserRole,
} from '../../audit/constants/audit.constants.js';
import type {
  AuditSnapshot,
  LogActionInput,
} from '../../audit/dto/log-action.dto.js';
import {
  MAX_EGP_DECIMAL_19_2,
  nonNegativeEgpAmountSchema,
  positiveEgpAmountSchema,
} from '../dto/egp-money.schema.js';
import { uuidParamSchema } from '../dto/user.dto.js';
import type {
  AgentCashTopUpDto,
  AgentCashTopUpResponseDto,
  CardTopUpDto,
  CardTopUpResponseDto,
  FinalizeChargeResult,
  LedgerOperationOptions,
  PaginatedWalletHistoryDto,
  WalletBalanceDto,
  WalletTransactionHistoryItemDto,
  WalletTransactionsQueryDto,
} from '../dto/wallet.dto.js';
import {
  AccountBlockedException,
  CardDeclinedException,
  InsufficientFundsException,
} from '../exceptions/accounts-wallet.exceptions.js';
import {
  LedgerEntryRepository,
  type ComputedWalletBalances,
} from '../repositories/ledger-entry.repository.js';
import { PlatformLedgerRepository } from '../repositories/platform-ledger.repository.js';
import { UserRepository } from '../repositories/user.repository.js';
import { WalletTopUpRepository } from '../repositories/wallet-topup.repository.js';
import { WalletRepository } from '../repositories/wallet.repository.js';
import {
  isAccountBlocked,
  isManuallyBlocked,
} from '../utils/account-block.util.js';
import { SimulatedCardProcessor } from './simulated-card-processor.service.js';

@Injectable()
export class WalletsService {
  constructor(
    @InjectDrizzle() private readonly db: DrizzleDb,
    private readonly userRepository: UserRepository,
    private readonly walletRepository: WalletRepository,
    private readonly ledgerEntryRepository: LedgerEntryRepository,
    private readonly walletTopUpRepository: WalletTopUpRepository,
    private readonly platformLedgerRepository: PlatformLedgerRepository,
    private readonly simulatedCardProcessor: SimulatedCardProcessor,
    private readonly auditService: AuditService,
  ) {}

  async getMyBalance(userId: string): Promise<WalletBalanceDto> {
    const wallet = await this.walletRepository.findByUserId(userId);
    if (!wallet) {
      throw new NotFoundException('Wallet not found for authenticated user');
    }

    const balances = await this.ledgerEntryRepository.computeBalances(
      wallet.walletId,
    );

    return {
      walletId: wallet.walletId,
      currency: wallet.currency,
      availableBalance: toMoney(balances.availableBalance),
      heldBalance: toMoney(balances.heldBalance),
    };
  }

  async getMyTransactions(
    userId: string,
    query: WalletTransactionsQueryDto,
  ): Promise<PaginatedWalletHistoryDto> {
    const wallet = await this.walletRepository.findByUserId(userId);
    if (!wallet) {
      throw new NotFoundException('Wallet not found for authenticated user');
    }

    const [rows, totalItems] = await Promise.all([
      this.ledgerEntryRepository.findUnifiedHistoryByWalletId(
        wallet.walletId,
        userId,
        query.page,
        query.pageSize,
      ),
      this.ledgerEntryRepository.countUnifiedHistoryByWalletId(
        wallet.walletId,
        userId,
      ),
    ]);

    const totalPages =
      totalItems === 0 ? 0 : Math.ceil(totalItems / query.pageSize);
    const hasNextPage = query.page < totalPages;
    const hasPreviousPage = query.page > 1 && totalPages > 0;

    const items: WalletTransactionHistoryItemDto[] = rows.map((row) => ({
      recordType: row.recordType,
      entryId: row.entryId,
      triggerId: row.triggerId,
      referenceCode: row.referenceCode,
      transactionType: row.transactionType,
      ledgerAmount:
        row.ledgerAmount !== null ? toMoney(row.ledgerAmount) : null,
      billerName: row.billerName,
      billAmount: row.billAmount !== null ? toMoney(row.billAmount) : null,
      serviceFee: row.serviceFee !== null ? toMoney(row.serviceFee) : null,
      totalAmount: toMoney(row.totalAmount),
      status: row.status,
      failureReason: row.failureReason,
      sourceType: row.sourceType,
      createdAt: row.createdAt.toISOString(),
    }));

    return {
      walletId: wallet.walletId,
      currency: wallet.currency,
      items,
      pagination: {
        page: query.page,
        pageSize: query.pageSize,
        totalItems,
        totalPages,
        hasNextPage,
        hasPreviousPage,
      },
    };
  }

  async topUpByCard(
    customerId: string,
    dto: CardTopUpDto,
    now: Date = new Date(),
  ): Promise<CardTopUpResponseDto> {
    const canonicalAmount = this.parsePositiveAmount(dto.amount);

    const preliminaryUser = await this.userRepository.findById(customerId);
    this.assertLiveActorAccess(
      preliminaryUser,
      Role.Customer,
      now,
      'Customer account is blocked and cannot perform card top-ups',
    );

    // Authorize card purely in memory before opening DB locks or transactions.
    const authResult = this.simulatedCardProcessor.authorize(
      {
        cardNumber: dto.cardNumber,
        expiryMonth: dto.expiryMonth,
        expiryYear: dto.expiryYear,
        cvv: dto.cvv,
      },
      now,
    );

    if (!authResult.approved) {
      // Commit the Failed WalletTopUp record cleanly before returning HTTP 422.
      await this.db.transaction(async (tx) => {
        const lockedUser = await this.userRepository.findForUpdate(
          customerId,
          tx,
        );
        this.assertLiveActorAccess(
          lockedUser,
          Role.Customer,
          now,
          'Customer account is blocked and cannot perform card top-ups',
        );

        const lockedWallet = await this.lockWalletByUserId(customerId, tx);
        await this.walletTopUpRepository.save(
          {
            walletId: lockedWallet.walletId,
            sourceType: 'SimulatedCard',
            amount: canonicalAmount,
            status: 'Failed',
            externalReference: authResult.externalReference,
          },
          tx,
        );
      });

      throw new CardDeclinedException(authResult.declineReason);
    }

    return this.db.transaction(async (tx) => {
      const lockedUser = await this.userRepository.findForUpdate(
        customerId,
        tx,
      );
      const customer = this.assertLiveActorAccess(
        lockedUser,
        Role.Customer,
        now,
        'Customer account is blocked and cannot perform card top-ups',
      );

      const lockedWallet = await this.lockWalletByUserId(customer.userId, tx);
      const { topUp, referenceCode, previousBalances, updatedBalances } =
        await this.executeCompletedTopUpCredit({
          wallet: lockedWallet,
          sourceType: 'SimulatedCard',
          amount: canonicalAmount,
          externalReference: authResult.externalReference,
          referencePrefix: 'TOP-CARD',
          tx,
        });

      await this.auditService.logAction(
        {
          actorRole: AUDIT_ACTOR_ROLES.Customer,
          actorId: customer.userId,
          actionType: AUDIT_ACTION_TYPES.MoneyMovement,
          targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
          targetId: lockedWallet.walletId,
          reason: 'Customer simulated card wallet top-up',
          oldValue: {
            availableBalance: toMoney(previousBalances.availableBalance),
            heldBalance: toMoney(previousBalances.heldBalance),
          },
          newValue: {
            availableBalance: toMoney(updatedBalances.availableBalance),
            heldBalance: toMoney(updatedBalances.heldBalance),
            topUpId: topUp.topupId,
            sourceType: 'SimulatedCard',
            amount: canonicalAmount,
            fee: '0.00',
            commission: '0.00',
            cardLast4: authResult.cardLast4,
            referenceCode,
            externalReference: authResult.externalReference,
          },
        },
        tx,
      );

      return {
        topUpId: topUp.topupId,
        walletId: lockedWallet.walletId,
        currency: lockedWallet.currency,
        sourceType: 'SimulatedCard',
        status: 'Completed',
        amount: canonicalAmount,
        fee: '0.00',
        commission: '0.00',
        cardLast4: authResult.cardLast4,
        referenceCode,
        externalReference: authResult.externalReference,
        availableBalance: toMoney(updatedBalances.availableBalance),
        heldBalance: toMoney(updatedBalances.heldBalance),
        createdAt: topUp.createdAt.toISOString(),
      };
    });
  }

  async topUpByAgentCash(
    agentId: string,
    dto: AgentCashTopUpDto,
    now: Date = new Date(),
  ): Promise<AgentCashTopUpResponseDto> {
    const canonicalAmount = this.parsePositiveAmount(dto.amount);

    return this.db.transaction(async (tx) => {
      const lockedUsers = await this.userRepository.findManyForUpdate(
        [agentId, dto.targetUserId],
        tx,
      );
      const usersById = new Map(lockedUsers.map((user) => [user.userId, user]));

      const agent = this.assertLiveActorAccess(
        usersById.get(agentId),
        Role.Agent,
        now,
        'Agent account is blocked and cannot perform cash top-ups',
      );

      const customer = usersById.get(dto.targetUserId);
      if (!customer) {
        throw new NotFoundException('Target customer account not found');
      }

      if (customer.role !== Role.Customer) {
        throw new BadRequestException(
          'Agent cash top-up target must be a Customer account',
        );
      }

      if (isAccountBlocked(customer, now)) {
        throw new AccountBlockedException(
          'Target customer account is blocked and cannot receive cash top-ups',
          {
            blockType: isManuallyBlocked(customer) ? 'Manual' : 'Velocity',
            blockedUntil: customer.blockedUntil,
          },
        );
      }

      const lockedWallet = await this.lockWalletByUserId(customer.userId, tx);
      const externalReference =
        dto.externalReference?.trim() ||
        `AGT-CASH-${randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;

      const { topUp, referenceCode, previousBalances, updatedBalances } =
        await this.executeCompletedTopUpCredit({
          wallet: lockedWallet,
          sourceType: 'AgentCash',
          amount: canonicalAmount,
          externalReference,
          referencePrefix: 'TOP-CASH',
          tx,
        });

      await this.auditService.logAction(
        {
          actorRole: AUDIT_ACTOR_ROLES.Agent,
          actorId: agent.userId,
          actionType: AUDIT_ACTION_TYPES.MoneyMovement,
          targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
          targetId: lockedWallet.walletId,
          reason: 'Agent cash wallet top-up for customer',
          oldValue: {
            availableBalance: toMoney(previousBalances.availableBalance),
            heldBalance: toMoney(previousBalances.heldBalance),
          },
          newValue: {
            availableBalance: toMoney(updatedBalances.availableBalance),
            heldBalance: toMoney(updatedBalances.heldBalance),
            topUpId: topUp.topupId,
            sourceType: 'AgentCash',
            amount: canonicalAmount,
            fee: '0.00',
            commission: '0.00',
            agentId: agent.userId,
            customerId: customer.userId,
            referenceCode,
            externalReference,
          },
        },
        tx,
      );

      return {
        topUpId: topUp.topupId,
        walletId: lockedWallet.walletId,
        customerId: customer.userId,
        agentId: agent.userId,
        currency: lockedWallet.currency,
        sourceType: 'AgentCash',
        status: 'Completed',
        amount: canonicalAmount,
        fee: '0.00',
        commission: '0.00',
        referenceCode,
        externalReference,
        availableBalance: toMoney(updatedBalances.availableBalance),
        heldBalance: toMoney(updatedBalances.heldBalance),
        createdAt: topUp.createdAt.toISOString(),
      };
    });
  }

  /**
   * Reserves `amount` from available wallet balance into held balance inside the caller's `tx`.
   */
  async placeHold(
    walletId: string,
    amount: string,
    triggerId: string,
    tx: DrizzleTx,
    options?: LedgerOperationOptions,
  ): Promise<LedgerEntry> {
    this.assertActiveTransaction(tx, 'placeHold');
    const validWalletId = this.parseUuid(walletId, 'walletId');
    const validTriggerId = this.parseUuid(triggerId, 'triggerId');
    const canonicalAmount = this.parsePositiveAmount(amount);
    const resolved = this.resolveLedgerOptions(
      validTriggerId,
      'Wallet funds hold placed for payment',
      options,
    );

    const lockedWallet = await this.lockWalletOrThrow(validWalletId, tx);
    const triggerEntries =
      await this.ledgerEntryRepository.findByWalletAndTrigger(
        validWalletId,
        validTriggerId,
        tx,
      );

    if (
      triggerEntries.some(
        (entry) =>
          entry.entryType === 'Hold' ||
          entry.entryType === 'Release' ||
          entry.entryType === 'Debit' ||
          entry.entryType === 'Fee',
      )
    ) {
      throw new ConflictException(
        'A hold or terminal settlement entry already exists for this wallet and trigger',
      );
    }

    const previousBalances = await this.ledgerEntryRepository.computeBalances(
      validWalletId,
      tx,
    );
    if (compareMoney(previousBalances.availableBalance, canonicalAmount) < 0) {
      throw new InsufficientFundsException(
        'Insufficient available wallet balance for hold',
        {
          availableBalance: toMoney(previousBalances.availableBalance),
          requiredAmount: canonicalAmount,
        },
      );
    }

    const holdEntry = await this.ledgerEntryRepository.append(
      {
        walletId: validWalletId,
        triggerId: validTriggerId,
        entryType: 'Hold',
        amount: `-${canonicalAmount}`,
        referenceCode: resolved.referenceCode,
      },
      tx,
    );

    const updatedBalances = await this.syncWalletBalancesFromLedger(
      lockedWallet,
      tx,
    );

    await this.auditService.logAction(
      this.buildMoneyMovementAudit({
        actor: resolved.actor,
        targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
        targetId: validWalletId,
        reason: resolved.reason,
        oldValue: {
          availableBalance: toMoney(previousBalances.availableBalance),
          heldBalance: toMoney(previousBalances.heldBalance),
        },
        newValue: {
          operation: 'placeHold',
          entryId: holdEntry.entryId,
          triggerId: validTriggerId,
          referenceCode: resolved.referenceCode,
          amount: canonicalAmount,
          availableBalance: toMoney(updatedBalances.availableBalance),
          heldBalance: toMoney(updatedBalances.heldBalance),
        },
      }),
      tx,
    );

    return holdEntry;
  }

  /**
   * Finalizes a held payment charge (`totalAmount = billAmount + feeAmount`) and
   * credits PayLink's `FEE_INCOME` ledger account when `feeAmount > 0.00`.
   */
  async finalizeCharge(
    walletId: string,
    totalAmount: string,
    feeAmount: string,
    triggerId: string,
    tx: DrizzleTx,
    options?: LedgerOperationOptions,
  ): Promise<FinalizeChargeResult> {
    this.assertActiveTransaction(tx, 'finalizeCharge');
    const validWalletId = this.parseUuid(walletId, 'walletId');
    const validTriggerId = this.parseUuid(triggerId, 'triggerId');
    const canonicalTotal = this.parsePositiveAmount(totalAmount);
    const canonicalFee = this.parseNonNegativeAmount(feeAmount);

    if (compareMoney(canonicalFee, canonicalTotal) >= 0) {
      throw new BadRequestException(
        'Fee amount must be strictly less than total amount',
      );
    }

    const billAmount = subtractMoney(canonicalTotal, canonicalFee);
    const hasPositiveFee = isPositiveMoney(canonicalFee);

    const resolvedWalletOptions = this.resolveLedgerOptions(
      validTriggerId,
      'Payment charge finalized from held wallet funds',
      options,
    );
    const resolvedPlatformReason =
      options?.reason?.trim() ||
      'Platform fee income credited from finalized payment';

    const lockedWallet = await this.lockWalletOrThrow(validWalletId, tx);
    await this.assertActiveHoldOwnership(
      validWalletId,
      validTriggerId,
      canonicalTotal,
      'finalize',
      tx,
    );

    const previousBalances = await this.ledgerEntryRepository.computeBalances(
      validWalletId,
      tx,
    );
    if (compareMoney(previousBalances.heldBalance, canonicalTotal) < 0) {
      throw new InsufficientFundsException(
        'Insufficient held wallet balance to finalize charge',
        {
          requiredAmount: canonicalTotal,
        },
      );
    }

    let feeAccountId: string | null = null;
    let previousPlatformBalance: string | null = null;
    let updatedPlatformBalance: string | null = null;

    if (hasPositiveFee) {
      const feeAccount = await this.platformLedgerRepository.findAccountByCode(
        'FEE_INCOME',
        tx,
      );
      if (!feeAccount) {
        throw new InternalServerErrorException(
          'Platform FEE_INCOME account is not provisioned',
        );
      }

      const duplicateFeeCredit =
        await this.platformLedgerRepository.existsByTriggerAndType(
          feeAccount.accountId,
          validTriggerId,
          'FeeIncome',
          tx,
        );
      if (duplicateFeeCredit) {
        throw new ConflictException(
          'Platform fee income has already been credited for this trigger',
        );
      }

      previousPlatformBalance =
        await this.platformLedgerRepository.computeBalanceByAccountId(
          feeAccount.accountId,
          tx,
        );
      if (
        compareMoney(
          addMoney(previousPlatformBalance, canonicalFee),
          MAX_EGP_DECIMAL_19_2,
        ) > 0
      ) {
        throw new BadRequestException(
          'Fee income credit exceeds maximum supported DECIMAL(19, 2) balance',
        );
      }

      feeAccountId = feeAccount.accountId;
    }

    const debitEntry = await this.ledgerEntryRepository.append(
      {
        walletId: validWalletId,
        triggerId: validTriggerId,
        entryType: 'Debit',
        amount: `-${billAmount}`,
        referenceCode: resolvedWalletOptions.referenceCode,
      },
      tx,
    );

    let feeEntry: LedgerEntry | null = null;
    let platformFeeEntry: PlatformLedgerEntry | null = null;

    if (hasPositiveFee && feeAccountId !== null) {
      feeEntry = await this.ledgerEntryRepository.append(
        {
          walletId: validWalletId,
          triggerId: validTriggerId,
          entryType: 'Fee',
          amount: `-${canonicalFee}`,
          referenceCode: resolvedWalletOptions.referenceCode,
        },
        tx,
      );

      platformFeeEntry = await this.platformLedgerRepository.append(
        {
          accountId: feeAccountId,
          triggerId: validTriggerId,
          entryType: 'FeeIncome',
          amount: canonicalFee,
          referenceCode: resolvedWalletOptions.referenceCode,
        },
        tx,
      );

      updatedPlatformBalance =
        await this.platformLedgerRepository.computeBalanceByAccountId(
          feeAccountId,
          tx,
        );
    }

    const updatedBalances = await this.syncWalletBalancesFromLedger(
      lockedWallet,
      tx,
    );

    const sharedAuditFields: AuditSnapshot = {
      operation: 'finalizeCharge',
      triggerId: validTriggerId,
      referenceCode: resolvedWalletOptions.referenceCode,
      billAmount,
      feeAmount: canonicalFee,
      totalAmount: canonicalTotal,
      customerWalletId: validWalletId,
      platformAccountId: feeAccountId,
      platformFeeIncomeCredit: hasPositiveFee ? canonicalFee : '0.00',
      debitEntryId: debitEntry.entryId,
      feeEntryId: feeEntry?.entryId ?? null,
    };

    await this.auditService.logAction(
      this.buildMoneyMovementAudit({
        actor: resolvedWalletOptions.actor,
        targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
        targetId: validWalletId,
        reason: resolvedWalletOptions.reason,
        oldValue: {
          availableBalance: toMoney(previousBalances.availableBalance),
          heldBalance: toMoney(previousBalances.heldBalance),
        },
        newValue: {
          ...sharedAuditFields,
          availableBalance: toMoney(updatedBalances.availableBalance),
          heldBalance: toMoney(updatedBalances.heldBalance),
        },
      }),
      tx,
    );

    if (hasPositiveFee && feeAccountId !== null && platformFeeEntry !== null) {
      await this.auditService.logAction(
        this.buildMoneyMovementAudit({
          actor: resolvedWalletOptions.actor,
          targetEntity: AUDIT_TARGET_ENTITIES.PlatformAccount,
          targetId: feeAccountId,
          reason: resolvedPlatformReason,
          oldValue: {
            platformAccountId: feeAccountId,
            accountCode: 'FEE_INCOME',
            balance: toMoney(previousPlatformBalance ?? '0.00'),
          },
          newValue: {
            ...sharedAuditFields,
            platformLedgerEntryId: platformFeeEntry.entryId,
            balance: toMoney(updatedPlatformBalance ?? canonicalFee),
          },
        }),
        tx,
      );
    }

    return {
      debitEntry,
      feeEntry,
      platformFeeEntry,
      balances: {
        availableBalance: toMoney(updatedBalances.availableBalance),
        heldBalance: toMoney(updatedBalances.heldBalance),
      },
    };
  }

  /**
   * Releases previously held funds back to available balance for the exact owning trigger.
   */
  async releaseHold(
    walletId: string,
    amount: string,
    triggerId: string,
    tx: DrizzleTx,
    options?: LedgerOperationOptions,
  ): Promise<LedgerEntry> {
    this.assertActiveTransaction(tx, 'releaseHold');
    const validWalletId = this.parseUuid(walletId, 'walletId');
    const validTriggerId = this.parseUuid(triggerId, 'triggerId');
    const canonicalAmount = this.parsePositiveAmount(amount);
    const resolved = this.resolveLedgerOptions(
      validTriggerId,
      'Held wallet funds released back to available balance',
      options,
    );

    const lockedWallet = await this.lockWalletOrThrow(validWalletId, tx);
    await this.assertActiveHoldOwnership(
      validWalletId,
      validTriggerId,
      canonicalAmount,
      'release',
      tx,
    );

    const previousBalances = await this.ledgerEntryRepository.computeBalances(
      validWalletId,
      tx,
    );
    if (compareMoney(previousBalances.heldBalance, canonicalAmount) < 0) {
      throw new InsufficientFundsException(
        'Insufficient held wallet balance to release hold',
        {
          requiredAmount: canonicalAmount,
        },
      );
    }

    const releaseEntry = await this.ledgerEntryRepository.append(
      {
        walletId: validWalletId,
        triggerId: validTriggerId,
        entryType: 'Release',
        amount: canonicalAmount,
        referenceCode: resolved.referenceCode,
      },
      tx,
    );

    const updatedBalances = await this.syncWalletBalancesFromLedger(
      lockedWallet,
      tx,
    );

    await this.auditService.logAction(
      this.buildMoneyMovementAudit({
        actor: resolved.actor,
        targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
        targetId: validWalletId,
        reason: resolved.reason,
        oldValue: {
          availableBalance: toMoney(previousBalances.availableBalance),
          heldBalance: toMoney(previousBalances.heldBalance),
        },
        newValue: {
          operation: 'releaseHold',
          entryId: releaseEntry.entryId,
          triggerId: validTriggerId,
          referenceCode: resolved.referenceCode,
          amount: canonicalAmount,
          availableBalance: toMoney(updatedBalances.availableBalance),
          heldBalance: toMoney(updatedBalances.heldBalance),
        },
      }),
      tx,
    );

    return releaseEntry;
  }

  /**
   * Credits an Agent wallet with an earned commission (or writes a zero-movement
   * audit record and returns `null` when `commissionAmount === "0.00"`).
   */
  async creditCommission(
    agentWalletId: string,
    commissionAmount: string,
    triggerId: string,
    tx: DrizzleTx,
    options?: LedgerOperationOptions,
  ): Promise<LedgerEntry | null> {
    this.assertActiveTransaction(tx, 'creditCommission');
    const validWalletId = this.parseUuid(agentWalletId, 'agentWalletId');
    const validTriggerId = this.parseUuid(triggerId, 'triggerId');
    const canonicalCommission = this.parseNonNegativeAmount(commissionAmount);
    const positiveCommission = isPositiveMoney(canonicalCommission);

    const resolved = this.resolveLedgerOptions(
      validTriggerId,
      positiveCommission
        ? 'Agent commission credited for completed payment'
        : 'Zero promotional commission evaluated; no ledger movement created',
      options,
    );

    const lockedWallet = await this.lockWalletOrThrow(validWalletId, tx);
    const previousBalances = await this.ledgerEntryRepository.computeBalances(
      validWalletId,
      tx,
    );

    const alreadyCredited =
      await this.ledgerEntryRepository.existsByTriggerAndType(
        validWalletId,
        validTriggerId,
        'Commission',
        tx,
      );
    if (alreadyCredited) {
      throw new ConflictException(
        'Commission has already been credited for this wallet and trigger',
      );
    }

    if (!positiveCommission) {
      await this.auditService.logAction(
        this.buildMoneyMovementAudit({
          actor: resolved.actor,
          targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
          targetId: validWalletId,
          reason: resolved.reason,
          oldValue: {
            availableBalance: toMoney(previousBalances.availableBalance),
            heldBalance: toMoney(previousBalances.heldBalance),
          },
          newValue: {
            operation: 'creditCommission',
            ledgerMovementCreated: false,
            entryId: null,
            triggerId: validTriggerId,
            referenceCode: resolved.referenceCode,
            commissionAmount: canonicalCommission,
            availableBalance: toMoney(previousBalances.availableBalance),
            heldBalance: toMoney(previousBalances.heldBalance),
          },
        }),
        tx,
      );
      return null;
    }

    if (
      compareMoney(
        addMoney(previousBalances.availableBalance, canonicalCommission),
        MAX_EGP_DECIMAL_19_2,
      ) > 0
    ) {
      throw new BadRequestException(
        'Commission amount exceeds maximum supported wallet balance',
      );
    }

    const commissionEntry = await this.ledgerEntryRepository.append(
      {
        walletId: validWalletId,
        triggerId: validTriggerId,
        entryType: 'Commission',
        amount: canonicalCommission,
        referenceCode: resolved.referenceCode,
      },
      tx,
    );

    const updatedBalances = await this.syncWalletBalancesFromLedger(
      lockedWallet,
      tx,
    );

    await this.auditService.logAction(
      this.buildMoneyMovementAudit({
        actor: resolved.actor,
        targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
        targetId: validWalletId,
        reason: resolved.reason,
        oldValue: {
          availableBalance: toMoney(previousBalances.availableBalance),
          heldBalance: toMoney(previousBalances.heldBalance),
        },
        newValue: {
          operation: 'creditCommission',
          ledgerMovementCreated: true,
          entryId: commissionEntry.entryId,
          triggerId: validTriggerId,
          referenceCode: resolved.referenceCode,
          commissionAmount: canonicalCommission,
          availableBalance: toMoney(updatedBalances.availableBalance),
          heldBalance: toMoney(updatedBalances.heldBalance),
        },
      }),
      tx,
    );

    return commissionEntry;
  }

  /**
   * Reverses a finalized (`Completed`) payment under the Support-approved FR-27
   * refund workflow inside the caller's active `tx`:
   * - Appends a positive `'Refund'` entry (`+totalAmount`) crediting the funding wallet.
   * - Offsets PayLink's `FEE_INCOME` account via a negative `'FeeReversal'` entry
   *   when `feeAmount > 0.00`.
   * - Offsets previously credited agent commission via a negative `'Commission'`
   *   entry when `agentCommission > 0.00`.
   */
  async refundCompletedPayment(
    walletId: string,
    totalAmount: string,
    feeAmount: string,
    agentCommission: string,
    triggerId: string,
    tx: DrizzleTx,
    options?: LedgerOperationOptions,
  ): Promise<{
    readonly refundEntry: LedgerEntry;
    readonly commissionReversalEntry: LedgerEntry | null;
    readonly platformFeeReversalEntry: PlatformLedgerEntry | null;
    readonly balances: ComputedWalletBalances;
  }> {
    this.assertActiveTransaction(tx, 'refundCompletedPayment');
    const validWalletId = this.parseUuid(walletId, 'walletId');
    const validTriggerId = this.parseUuid(triggerId, 'triggerId');
    const canonicalTotal = this.parsePositiveAmount(totalAmount);
    const canonicalFee = this.parseNonNegativeAmount(feeAmount);
    const canonicalCommission = this.parseNonNegativeAmount(agentCommission);

    if (compareMoney(canonicalFee, canonicalTotal) >= 0) {
      throw new BadRequestException(
        'Fee amount must be strictly less than total amount',
      );
    }

    const hasPositiveFee = isPositiveMoney(canonicalFee);
    const hasPositiveCommission = isPositiveMoney(canonicalCommission);
    const resolved = this.resolveLedgerOptions(
      validTriggerId,
      'Support-approved post-completion refund reversed to funding wallet',
      options,
    );

    const lockedWallet = await this.lockWalletOrThrow(validWalletId, tx);
    const alreadyRefunded =
      await this.ledgerEntryRepository.existsByTriggerAndType(
        validWalletId,
        validTriggerId,
        'Refund',
        tx,
      );
    if (alreadyRefunded) {
      throw new ConflictException(
        'Completed payment has already been refunded for this wallet and trigger',
      );
    }

    await this.assertFinalizedPaymentOwnership(
      validWalletId,
      validTriggerId,
      canonicalTotal,
      canonicalFee,
      canonicalCommission,
      tx,
    );

    const previousBalances = await this.ledgerEntryRepository.computeBalances(
      validWalletId,
      tx,
    );

    const netDelta = hasPositiveCommission
      ? subtractMoney(canonicalTotal, canonicalCommission)
      : canonicalTotal;
    const projectedAvailable = addMoney(
      previousBalances.availableBalance,
      netDelta,
    );
    if (compareMoney(projectedAvailable, '0.00') < 0) {
      throw new InsufficientFundsException(
        'Insufficient available balance to offset agent commission reversal',
        {
          availableBalance: toMoney(previousBalances.availableBalance),
          requiredAmount: canonicalCommission,
        },
      );
    }
    if (compareMoney(projectedAvailable, MAX_EGP_DECIMAL_19_2) > 0) {
      throw new BadRequestException(
        'Refund credit exceeds maximum supported DECIMAL(19, 2) balance',
      );
    }

    let feeAccountId: string | null = null;
    let previousPlatformBalance: string | null = null;
    let updatedPlatformBalance: string | null = null;

    if (hasPositiveFee) {
      const feeAccount = await this.platformLedgerRepository.findAccountByCode(
        'FEE_INCOME',
        tx,
      );
      if (!feeAccount) {
        throw new InternalServerErrorException(
          'Platform FEE_INCOME account is not provisioned',
        );
      }

      const duplicateFeeReversal =
        await this.platformLedgerRepository.existsByTriggerAndType(
          feeAccount.accountId,
          validTriggerId,
          'FeeReversal',
          tx,
        );
      if (duplicateFeeReversal) {
        throw new ConflictException(
          'Platform fee income has already been reversed for this trigger',
        );
      }

      previousPlatformBalance =
        await this.platformLedgerRepository.computeBalanceByAccountId(
          feeAccount.accountId,
          tx,
        );
      feeAccountId = feeAccount.accountId;
    }

    const refundEntry = await this.ledgerEntryRepository.append(
      {
        walletId: validWalletId,
        triggerId: validTriggerId,
        entryType: 'Refund',
        amount: canonicalTotal,
        referenceCode: resolved.referenceCode,
      },
      tx,
    );

    let commissionReversalEntry: LedgerEntry | null = null;
    if (hasPositiveCommission) {
      commissionReversalEntry = await this.ledgerEntryRepository.append(
        {
          walletId: validWalletId,
          triggerId: validTriggerId,
          entryType: 'Commission',
          amount: `-${canonicalCommission}`,
          referenceCode: resolved.referenceCode,
        },
        tx,
      );
    }

    let platformFeeReversalEntry: PlatformLedgerEntry | null = null;
    if (hasPositiveFee && feeAccountId !== null) {
      platformFeeReversalEntry = await this.platformLedgerRepository.append(
        {
          accountId: feeAccountId,
          triggerId: validTriggerId,
          entryType: 'FeeReversal',
          amount: `-${canonicalFee}`,
          referenceCode: resolved.referenceCode,
        },
        tx,
      );
      updatedPlatformBalance =
        await this.platformLedgerRepository.computeBalanceByAccountId(
          feeAccountId,
          tx,
        );
    }

    const updatedBalances = await this.syncWalletBalancesFromLedger(
      lockedWallet,
      tx,
    );

    await this.auditService.logAction(
      this.buildMoneyMovementAudit({
        actor: resolved.actor,
        targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
        targetId: validWalletId,
        reason: resolved.reason,
        oldValue: {
          availableBalance: toMoney(previousBalances.availableBalance),
          heldBalance: toMoney(previousBalances.heldBalance),
        },
        newValue: {
          operation: 'refundCompletedPayment',
          triggerId: validTriggerId,
          referenceCode: resolved.referenceCode,
          refundAmount: canonicalTotal,
          feeReversalAmount: hasPositiveFee ? canonicalFee : '0.00',
          commissionReversalAmount: hasPositiveCommission
            ? canonicalCommission
            : '0.00',
          refundEntryId: refundEntry.entryId,
          commissionReversalEntryId: commissionReversalEntry?.entryId ?? null,
          availableBalance: toMoney(updatedBalances.availableBalance),
          heldBalance: toMoney(updatedBalances.heldBalance),
        },
      }),
      tx,
    );

    if (
      hasPositiveFee &&
      feeAccountId !== null &&
      platformFeeReversalEntry !== null
    ) {
      await this.auditService.logAction(
        this.buildMoneyMovementAudit({
          actor: resolved.actor,
          targetEntity: AUDIT_TARGET_ENTITIES.PlatformAccount,
          targetId: feeAccountId,
          reason: resolved.reason,
          oldValue: {
            platformAccountId: feeAccountId,
            accountCode: 'FEE_INCOME',
            balance: toMoney(previousPlatformBalance ?? '0.00'),
          },
          newValue: {
            operation: 'refundCompletedPayment',
            triggerId: validTriggerId,
            referenceCode: resolved.referenceCode,
            platformLedgerEntryId: platformFeeReversalEntry.entryId,
            feeReversalAmount: canonicalFee,
            balance: toMoney(updatedPlatformBalance ?? '0.00'),
          },
        }),
        tx,
      );
    }

    return {
      refundEntry,
      commissionReversalEntry,
      platformFeeReversalEntry,
      balances: {
        availableBalance: toMoney(updatedBalances.availableBalance),
        heldBalance: toMoney(updatedBalances.heldBalance),
      },
    };
  }

  private assertActiveTransaction(tx: DrizzleTx, operation: string): void {
    if (!tx) {
      throw new Error(
        `WalletsService.${operation} requires an active database transaction (tx)`,
      );
    }
  }

  private parseUuid(value: string, fieldName: string): string {
    const parsed = uuidParamSchema.safeParse(value);
    if (!parsed.success) {
      throw new BadRequestException(
        `Invalid ${fieldName}: must be a valid UUID`,
      );
    }
    return parsed.data;
  }

  private parsePositiveAmount(rawAmount: unknown): string {
    const parsed = positiveEgpAmountSchema.safeParse(rawAmount);
    if (!parsed.success) {
      const message = parsed.error.issues[0]?.message ?? 'Invalid EGP amount';
      throw new BadRequestException(message);
    }
    return parsed.data;
  }

  private parseNonNegativeAmount(rawAmount: unknown): string {
    const parsed = nonNegativeEgpAmountSchema.safeParse(rawAmount);
    if (!parsed.success) {
      const message = parsed.error.issues[0]?.message ?? 'Invalid EGP amount';
      throw new BadRequestException(message);
    }
    return parsed.data;
  }

  private resolveLedgerOptions(
    triggerId: string,
    defaultReason: string,
    options?: LedgerOperationOptions,
  ): {
    referenceCode: string;
    reason: string;
    actor:
      | { actorRole: AuditUserRole; actorId: string }
      | { actorRole: typeof AUDIT_ACTOR_ROLES.System; actorId: null };
  } {
    let referenceCode = triggerId;
    if (options?.referenceCode !== undefined) {
      const trimmedRef = options.referenceCode.trim();
      if (trimmedRef.length === 0 || trimmedRef.length > 128) {
        throw new BadRequestException(
          'referenceCode must be a non-empty string up to 128 characters',
        );
      }
      referenceCode = trimmedRef;
    }

    let reason = defaultReason;
    if (options?.reason !== undefined) {
      const trimmedReason = options.reason.trim();
      if (
        trimmedReason.length === 0 ||
        trimmedReason.length > MAX_AUDIT_REASON_LENGTH
      ) {
        throw new BadRequestException(
          `reason must be a non-empty string up to ${MAX_AUDIT_REASON_LENGTH} characters`,
        );
      }
      reason = trimmedReason;
    }

    const actor = options?.actor;
    if (!actor || actor.actorRole === AUDIT_ACTOR_ROLES.System) {
      if (actor && actor.actorId !== undefined && actor.actorId !== null) {
        throw new BadRequestException(
          'actorId must be null or omitted for System actor',
        );
      }
      return {
        referenceCode,
        reason,
        actor: {
          actorRole: AUDIT_ACTOR_ROLES.System,
          actorId: null,
        },
      };
    }

    if (!(AUDIT_USER_ROLES as readonly string[]).includes(actor.actorRole)) {
      throw new BadRequestException('Invalid audit actor role');
    }

    const parsedActorId = uuidParamSchema.safeParse(actor.actorId);
    if (!parsedActorId.success) {
      throw new BadRequestException(
        'Human audit actors require a valid actorId UUID',
      );
    }

    return {
      referenceCode,
      reason,
      actor: {
        actorRole: actor.actorRole,
        actorId: parsedActorId.data,
      },
    };
  }

  private async lockWalletOrThrow(
    walletId: string,
    tx: DrizzleTx,
  ): Promise<Wallet> {
    const lockedWallet = await this.walletRepository.findForUpdate(
      walletId,
      tx,
    );
    if (!lockedWallet) {
      throw new NotFoundException('Wallet not found');
    }
    return lockedWallet;
  }

  private async assertActiveHoldOwnership(
    walletId: string,
    triggerId: string,
    expectedAmount: string,
    mode: 'finalize' | 'release',
    tx: DrizzleTx,
  ): Promise<void> {
    const triggerEntries =
      await this.ledgerEntryRepository.findByWalletAndTrigger(
        walletId,
        triggerId,
        tx,
      );

    const holdEntry = triggerEntries.find(
      (entry) => entry.entryType === 'Hold',
    );
    if (!holdEntry) {
      throw new ConflictException(
        'No active hold found for this wallet and trigger',
      );
    }

    const isFinalized = triggerEntries.some(
      (entry) => entry.entryType === 'Debit' || entry.entryType === 'Fee',
    );
    if (isFinalized) {
      throw new ConflictException(
        mode === 'finalize'
          ? 'Hold has already been finalized for this wallet and trigger'
          : 'Cannot release a hold that has already been finalized',
      );
    }

    const isReleased = triggerEntries.some(
      (entry) => entry.entryType === 'Release',
    );
    if (isReleased) {
      throw new ConflictException(
        mode === 'release'
          ? 'Hold has already been released for this wallet and trigger'
          : 'Cannot finalize a hold that has already been released',
      );
    }

    const originalHoldAmount = subtractMoney('0.00', holdEntry.amount);
    if (compareMoney(originalHoldAmount, expectedAmount) !== 0) {
      throw new ConflictException(
        `${mode === 'finalize' ? 'Finalization' : 'Release'} amount (${expectedAmount}) does not match original hold amount (${originalHoldAmount})`,
      );
    }
  }

  private async assertFinalizedPaymentOwnership(
    walletId: string,
    triggerId: string,
    totalAmount: string,
    feeAmount: string,
    agentCommission: string,
    tx: DrizzleTx,
  ): Promise<void> {
    const triggerEntries =
      await this.ledgerEntryRepository.findByWalletAndTrigger(
        walletId,
        triggerId,
        tx,
      );

    const expectedBillAmount = subtractMoney(totalAmount, feeAmount);
    const debitEntry = triggerEntries.find(
      (entry) => entry.entryType === 'Debit',
    );
    if (!debitEntry) {
      throw new ConflictException(
        'No finalized payment debit found for this wallet and trigger',
      );
    }

    const actualDebit = subtractMoney('0.00', debitEntry.amount);
    if (compareMoney(actualDebit, expectedBillAmount) !== 0) {
      throw new ConflictException(
        `Finalized debit amount (${actualDebit}) does not match expected bill amount (${expectedBillAmount})`,
      );
    }

    if (isPositiveMoney(feeAmount)) {
      const feeEntry = triggerEntries.find(
        (entry) => entry.entryType === 'Fee',
      );
      if (!feeEntry) {
        throw new ConflictException(
          'No finalized service fee entry found for this wallet and trigger',
        );
      }
      const actualFee = subtractMoney('0.00', feeEntry.amount);
      if (compareMoney(actualFee, feeAmount) !== 0) {
        throw new ConflictException(
          `Finalized fee amount (${actualFee}) does not match expected fee amount (${feeAmount})`,
        );
      }
    }

    if (isPositiveMoney(agentCommission)) {
      const positiveCommission = triggerEntries.find(
        (entry) =>
          entry.entryType === 'Commission' && isPositiveMoney(entry.amount),
      );
      if (!positiveCommission) {
        throw new ConflictException(
          'No credited agent commission entry found for this wallet and trigger',
        );
      }
      if (compareMoney(positiveCommission.amount, agentCommission) !== 0) {
        throw new ConflictException(
          `Credited agent commission (${toMoney(positiveCommission.amount)}) does not match expected reversal (${agentCommission})`,
        );
      }
      const existingReversal = triggerEntries.some(
        (entry) =>
          entry.entryType === 'Commission' && !isPositiveMoney(entry.amount),
      );
      if (existingReversal) {
        throw new ConflictException(
          'Agent commission has already been reversed for this wallet and trigger',
        );
      }
    }
  }

  private async syncWalletBalancesFromLedger(
    wallet: Wallet,
    tx: DrizzleTx,
  ): Promise<ComputedWalletBalances> {
    const updatedBalances = await this.ledgerEntryRepository.computeBalances(
      wallet.walletId,
      tx,
    );

    await this.walletRepository.save(
      {
        ...wallet,
        availableBalance: toMoney(updatedBalances.availableBalance),
        heldBalance: toMoney(updatedBalances.heldBalance),
      },
      tx,
    );

    return updatedBalances;
  }

  private buildMoneyMovementAudit(params: {
    actor:
      | { actorRole: AuditUserRole; actorId: string }
      | { actorRole: typeof AUDIT_ACTOR_ROLES.System; actorId: null };
    targetEntity: string;
    targetId: string;
    reason: string;
    oldValue: AuditSnapshot;
    newValue: AuditSnapshot;
  }): LogActionInput {
    const { actor, targetEntity, targetId, reason, oldValue, newValue } =
      params;

    if (actor.actorRole === AUDIT_ACTOR_ROLES.System) {
      return {
        actorRole: AUDIT_ACTOR_ROLES.System,
        actorId: null,
        actionType: AUDIT_ACTION_TYPES.MoneyMovement,
        targetEntity,
        targetId,
        reason,
        oldValue,
        newValue,
      };
    }

    return {
      actorRole: actor.actorRole,
      actorId: actor.actorId,
      actionType: AUDIT_ACTION_TYPES.MoneyMovement,
      targetEntity,
      targetId,
      reason,
      oldValue,
      newValue,
    };
  }

  private assertLiveActorAccess(
    actor: User | null | undefined,
    expectedRole: Role.Customer | Role.Agent,
    now: Date,
    blockedMessage: string,
  ): User {
    if (!actor) {
      throw new UnauthorizedException(
        'Authenticated user account no longer exists',
      );
    }

    if (actor.role !== expectedRole) {
      throw new ForbiddenException(
        `${expectedRole} role is required for this operation`,
      );
    }

    if (isAccountBlocked(actor, now)) {
      throw new AccountBlockedException(blockedMessage, {
        blockType: isManuallyBlocked(actor) ? 'Manual' : 'Velocity',
        blockedUntil: actor.blockedUntil,
      });
    }

    return actor;
  }

  private async lockWalletByUserId(
    userId: string,
    tx: DrizzleTx,
  ): Promise<Wallet> {
    const wallet = await this.walletRepository.findByUserId(userId, tx);
    if (!wallet) {
      throw new NotFoundException('Wallet not found for target user');
    }

    const lockedWallet = await this.walletRepository.findForUpdate(
      wallet.walletId,
      tx,
    );
    if (!lockedWallet) {
      throw new NotFoundException('Wallet not found for target user');
    }

    return lockedWallet;
  }

  private async executeCompletedTopUpCredit(params: {
    wallet: Wallet;
    sourceType: WalletTopupSource;
    amount: string;
    externalReference: string;
    referencePrefix: string;
    tx: DrizzleTx;
  }): Promise<{
    topUp: WalletTopUp;
    referenceCode: string;
    previousBalances: ComputedWalletBalances;
    updatedBalances: ComputedWalletBalances;
  }> {
    const {
      wallet,
      sourceType,
      amount,
      externalReference,
      referencePrefix,
      tx,
    } = params;

    const previousBalances = await this.ledgerEntryRepository.computeBalances(
      wallet.walletId,
      tx,
    );

    const projectedBalance = addMoney(
      previousBalances.availableBalance,
      amount,
    );
    if (compareMoney(projectedBalance, MAX_EGP_DECIMAL_19_2) > 0) {
      throw new BadRequestException(
        'Top-up amount exceeds maximum supported wallet balance',
      );
    }

    const topUp = await this.walletTopUpRepository.save(
      {
        walletId: wallet.walletId,
        sourceType,
        amount,
        status: 'Completed',
        externalReference,
      },
      tx,
    );

    const referenceCode = `${referencePrefix}-${topUp.topupId.replace(/-/g, '').slice(0, 12).toUpperCase()}`;

    await this.ledgerEntryRepository.append(
      {
        walletId: wallet.walletId,
        triggerId: topUp.topupId,
        entryType: 'TopUp',
        amount,
        referenceCode,
      },
      tx,
    );

    const updatedBalances = await this.ledgerEntryRepository.computeBalances(
      wallet.walletId,
      tx,
    );

    await this.walletRepository.save(
      {
        ...wallet,
        availableBalance: toMoney(updatedBalances.availableBalance),
        heldBalance: toMoney(updatedBalances.heldBalance),
      },
      tx,
    );

    return {
      topUp,
      referenceCode,
      previousBalances,
      updatedBalances,
    };
  }
}
