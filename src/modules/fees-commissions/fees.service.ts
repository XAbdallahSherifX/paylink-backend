import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { Decimal } from 'decimal.js';
import type { AuthenticatedUser } from '../../common/interfaces/authenticated-user.interface.js';
import { multiplyMoney, toMoney } from '../../common/utils/money.util.js';
import {
  isPgExclusionViolationError,
  isPgUniqueViolationError,
} from '../../common/utils/pg-error.util.js';
import type { DbExecutor, DrizzleDb } from '../../database/db.types.js';
import type { Biller, BillerFeeRule, Promotion } from '../../database/schema/index.js';
import { AuditService } from '../audit/audit.service.js';
import { BillerCatalogService } from '../biller-catalog/biller-catalog.service.js';
import type { CreatePromotionDto, FeeRuleDto, UpdatePromotionDto } from './dto/fees.dto.js';
import { FeeRuleRepository } from './repositories/fee-rule.repository.js';
import { PromotionRepository } from './repositories/promotion.repository.js';
import type { IFeeStrategy } from './strategies/fee-strategy.interface.js';
import { FixedFeeStrategy } from './strategies/fixed-fee.strategy.js';
import { PercentageFeeStrategy } from './strategies/percentage-fee.strategy.js';
import { TieredFeeStrategy, type FeeTier } from './strategies/tiered-fee.strategy.js';

export const DEFAULT_AGENT_COMMISSION_RATE = '0.40';
export const AGENT_COMMISSION_RATE_TOKEN = Symbol('AGENT_COMMISSION_RATE');

export function loadAgentCommissionRate(
  env: Record<string, string | undefined> = process.env,
): string {
  const raw = env.AGENT_COMMISSION_RATE?.trim();
  if (!raw) {
    return DEFAULT_AGENT_COMMISSION_RATE;
  }

  let rate: InstanceType<typeof Decimal>;
  try {
    rate = new Decimal(raw);
  } catch {
    throw new Error(
      `Invalid AGENT_COMMISSION_RATE "${raw}": must be a valid decimal between 0 and 1`,
    );
  }

  if (!rate.isFinite() || rate.lt(0) || rate.gt(1)) {
    throw new Error(
      `Invalid AGENT_COMMISSION_RATE "${raw}": must be between 0 and 1`,
    );
  }

  return rate.toString();
}

@Injectable()
export class FeesService {
  constructor(
    @InjectDrizzle() private readonly db: DrizzleDb,
    private readonly promotions: PromotionRepository,
    private readonly rules: FeeRuleRepository,
    private readonly catalog: BillerCatalogService,
    private readonly audit: AuditService,
    @Optional()
    @Inject(AGENT_COMMISSION_RATE_TOKEN)
    private readonly agentCommissionRate: string = DEFAULT_AGENT_COMMISSION_RATE,
  ) {}

  async calculateServiceFee(biller: Biller, billAmount: string, at: Date): Promise<string> {
    if (await this.promotions.findActiveForBiller(biller.billerId, at)) return toMoney(0);
    const rule = await this.rules.findByBillerId(biller.billerId);
    if (!rule) {
      throw new UnprocessableEntityException(`No fee rule configured for biller ${biller.name}`);
    }
    return this.buildStrategy(rule).calculate(billAmount);
  }

  calculateAgentCommission(serviceFee: string): string {
    return multiplyMoney(serviceFee, this.agentCommissionRate);
  }

  async setFeeRule(billerId: string, dto: FeeRuleDto, actor: AuthenticatedUser): Promise<BillerFeeRule> {
    try {
      return await this.db.transaction(async (tx) => {
        await this.catalog.getBiller(billerId, tx);
        const existing = await this.rules.findByBillerId(billerId, tx);
        const saved = await this.rules.upsert(
          { billerId, strategyType: dto.strategyType, config: dto.config },
          tx,
        );
        await this.log(actor, 'FEE_RULE_UPDATED', 'biller_fee_rule', saved.ruleId, dto.reason, existing, saved, tx);
        return saved;
      });
    } catch (error) {
      if (isPgUniqueViolationError(error)) {
        throw new ConflictException('Fee rule already exists for this biller');
      }
      throw error;
    }
  }

  async getFeeRule(billerId: string): Promise<BillerFeeRule> {
    await this.catalog.getBiller(billerId);
    const rule = await this.rules.findByBillerId(billerId);
    if (!rule) throw new NotFoundException('No fee rule for this biller');
    return rule;
  }

  async createPromotion(billerId: string, dto: CreatePromotionDto, actor: AuthenticatedUser): Promise<Promotion> {
    const { reason, ...data } = dto;
    try {
      return await this.db.transaction(async (tx) => {
        await this.catalog.getBiller(billerId, tx);
        await this.assertNoOverlap(billerId, data.startAt, data.endAt, undefined, tx);
        const saved = await this.promotions.save({ ...data, billerId, isActive: true }, tx);
        await this.log(actor, 'PROMOTION_CREATED', 'promotion', saved.promotionId, reason, null, saved, tx);
        return saved;
      });
    } catch (error) {
      if (isPgUniqueViolationError(error) || isPgExclusionViolationError(error)) {
        throw new ConflictException('Promotion overlaps or conflicts with an existing promotion');
      }
      throw error;
    }
  }

  async updatePromotion(id: string, dto: UpdatePromotionDto, actor: AuthenticatedUser): Promise<Promotion> {
    const { reason, ...changes } = dto;
    try {
      return await this.db.transaction(async (tx) => {
        const existing = await this.promotions.findById(id, tx);
        if (!existing) throw new NotFoundException('Promotion not found');
        const merged = { ...existing, ...changes };
        if (merged.endAt <= merged.startAt) throw new BadRequestException('endAt must be after startAt');
        if (merged.isActive) {
          await this.assertNoOverlap(existing.billerId, merged.startAt, merged.endAt, id, tx);
        }
        const saved = await this.promotions.save(merged, tx);
        await this.log(actor, 'PROMOTION_UPDATED', 'promotion', id, reason, existing, saved, tx);
        return saved;
      });
    } catch (error) {
      if (isPgUniqueViolationError(error) || isPgExclusionViolationError(error)) {
        throw new ConflictException('Promotion overlaps or conflicts with an existing promotion');
      }
      throw error;
    }
  }

  private async assertNoOverlap(
    billerId: string,
    startAt: Date,
    endAt: Date,
    excludeId: string | undefined,
    tx: DbExecutor,
  ): Promise<void> {
    if (await this.promotions.findOverlapping(billerId, startAt, endAt, excludeId, tx)) {
      throw new ConflictException('Promotion window overlaps an existing active promotion for this biller');
    }
  }

  private buildStrategy(rule: BillerFeeRule): IFeeStrategy {
    const c = rule.config;
    switch (rule.strategyType) {
      case 'FIXED':
        return new FixedFeeStrategy(c.fee as string);
      case 'PERCENTAGE':
        return new PercentageFeeStrategy(c.percent as string, c.minFee as string | undefined);
      case 'TIERED':
        return new TieredFeeStrategy(c.tiers as FeeTier[]);
      default:
        throw new UnprocessableEntityException(`Unknown fee strategy: ${rule.strategyType}`);
    }
  }

  private log(
    actor: AuthenticatedUser,
    actionType: string,
    targetEntity: string,
    targetId: string,
    reason: string,
    oldValue: object | null,
    newValue: object | null,
    tx: DbExecutor,
  ) {
    return this.audit.logAction(
      {
        actorId: actor.userId,
        actorRole: actor.role,
        actionType,
        targetEntity,
        targetId,
        reason,
        oldValue: oldValue as Record<string, unknown> | null,
        newValue: newValue as Record<string, unknown> | null,
      },
      tx,
    );
  }
}