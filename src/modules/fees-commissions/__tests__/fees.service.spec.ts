import {
  BadRequestException, ConflictException, NotFoundException, UnprocessableEntityException,
} from '@nestjs/common';
import { vi } from 'vitest';
import { Role } from '../../../common/enums/role.enum.js';
import type { Biller } from '../../../database/schema/index.js';
import {
  DEFAULT_AGENT_COMMISSION_RATE,
  FeesService,
  loadAgentCommissionRate,
} from '../fees.service.js';

const biller = { billerId: 'b-1', name: 'ElectroCo' } as Biller;
const admin = { userId: '00000000-0000-4000-8000-000000000001', role: Role.Admin };
const TX = { tx: true };

function setup() {
  const db = { transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(TX)) };
  const promotions = { findActiveForBiller: vi.fn(), findById: vi.fn(), findOverlapping: vi.fn().mockResolvedValue(null), save: vi.fn() };
  const rules = { findByBillerId: vi.fn(), upsert: vi.fn() };
  const catalog = { getBiller: vi.fn().mockResolvedValue(biller) };
  const audit = { logAction: vi.fn().mockResolvedValue({}) };
  const service = new FeesService(db as never, promotions as never, rules as never, catalog as never, audit as never);
  return { service, promotions, rules, catalog, audit };
}

describe('FeesService', () => {
  describe('calculateServiceFee', () => {
    it('returns 0.00 during a promotion, passes `at`, and skips the rule', async () => {
      const { service, promotions, rules } = setup();
      const at = new Date('2026-03-01T00:00:00Z');
      promotions.findActiveForBiller.mockResolvedValue({ promotionId: 'p-1' });
      await expect(service.calculateServiceFee(biller, '200.00', at)).resolves.toBe('0.00');
      expect(promotions.findActiveForBiller).toHaveBeenCalledWith('b-1', at);
      expect(rules.findByBillerId).not.toHaveBeenCalled();
    });
    it.each([['40.00', '1.00'], ['75.00', '1.13'], ['200.00', '3.00']])(
      '1.5%% rule with 1.00 floor: %s -> %s', async (amount, fee) => {
        const { service, promotions, rules } = setup();
        promotions.findActiveForBiller.mockResolvedValue(null);
        rules.findByBillerId.mockResolvedValue({ strategyType: 'PERCENTAGE', config: { percent: '1.5', minFee: '1.00' } });
        await expect(service.calculateServiceFee(biller, amount, new Date())).resolves.toBe(fee);
      },
    );
    it('tier boundary 200.00 vs 200.01', async () => {
      const { service, promotions, rules } = setup();
      promotions.findActiveForBiller.mockResolvedValue(null);
      rules.findByBillerId.mockResolvedValue({
        strategyType: 'TIERED',
        config: { tiers: [{ upTo: '200.00', fee: '2.00' }, { upTo: null, fee: '4.00' }] },
      });
      await expect(service.calculateServiceFee(biller, '200.00', new Date())).resolves.toBe('2.00');
      await expect(service.calculateServiceFee(biller, '200.01', new Date())).resolves.toBe('4.00');
    });
    it('uncovered tier -> 422 configuration error', async () => {
      const { service, promotions, rules } = setup();
      promotions.findActiveForBiller.mockResolvedValue(null);
      rules.findByBillerId.mockResolvedValue({ strategyType: 'TIERED', config: { tiers: [{ upTo: '10.00', fee: '1.00' }] } });
      await expect(service.calculateServiceFee(biller, '11.00', new Date())).rejects.toBeInstanceOf(UnprocessableEntityException);
    });
    it('no rule -> 422', async () => {
      const { service, promotions, rules } = setup();
      promotions.findActiveForBiller.mockResolvedValue(null);
      rules.findByBillerId.mockResolvedValue(null);
      await expect(service.calculateServiceFee(biller, '10.00', new Date())).rejects.toBeInstanceOf(UnprocessableEntityException);
    });
  });

  it('agent commission is 40% ROUND_HALF_UP and respects configured AGENT_COMMISSION_RATE', () => {
    expect(loadAgentCommissionRate({})).toBe(DEFAULT_AGENT_COMMISSION_RATE);
    expect(loadAgentCommissionRate({ AGENT_COMMISSION_RATE: '0.25' })).toBe('0.25');
    for (const bad of ['-0.1', '1.01', 'abc']) {
      expect(() =>
        loadAgentCommissionRate({ AGENT_COMMISSION_RATE: bad }),
      ).toThrow();
    }

    const { service } = setup();
    expect(service.calculateAgentCommission('5.00')).toBe('2.00');
    expect(service.calculateAgentCommission('0.13')).toBe('0.05');
    expect(service.calculateAgentCommission('0.03')).toBe('0.01');

    const customService = new FeesService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      '0.25',
    );
    expect(customService.calculateAgentCommission('10.00')).toBe('2.50');
  });

  describe('setFeeRule', () => {
    const dto = { strategyType: 'FIXED' as const, config: { fee: '2.00' }, reason: 'Repricing' };
    it('404 for unknown biller, nothing written', async () => {
      const { service, catalog, rules, audit } = setup();
      catalog.getBiller.mockRejectedValue(new NotFoundException());
      await expect(service.setFeeRule('x', dto, admin)).rejects.toBeInstanceOf(NotFoundException);
      expect(rules.upsert).not.toHaveBeenCalled();
      expect(audit.logAction).not.toHaveBeenCalled();
    });
    it('audits reason with old and new rule inside the tx', async () => {
      const { service, rules, audit } = setup();
      rules.findByBillerId.mockResolvedValue({ ruleId: 'r-0', strategyType: 'PERCENTAGE' });
      rules.upsert.mockResolvedValue({ ruleId: 'r-1', strategyType: 'FIXED' });
      await service.setFeeRule('b-1', dto, admin);
      expect(audit.logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          actionType: 'FEE_RULE_UPDATED', reason: 'Repricing',
          oldValue: expect.objectContaining({ strategyType: 'PERCENTAGE' }),
          newValue: expect.objectContaining({ strategyType: 'FIXED' }),
        }),
        TX,
      );
    });
  });

  describe('promotions', () => {
    const dto = { name: 'Ramadan', startAt: new Date('2026-03-01'), endAt: new Date('2026-03-10'), reason: 'Campaign' };
    it('create: 404 unknown biller', async () => {
      const { service, catalog } = setup();
      catalog.getBiller.mockRejectedValue(new NotFoundException());
      await expect(service.createPromotion('x', dto, admin)).rejects.toBeInstanceOf(NotFoundException);
    });
    it('create: overlapping window -> 409, no save, no audit', async () => {
      const { service, promotions, audit } = setup();
      promotions.findOverlapping.mockResolvedValue({ promotionId: 'p-0' });
      await expect(service.createPromotion('b-1', dto, admin)).rejects.toBeInstanceOf(ConflictException);
      expect(promotions.save).not.toHaveBeenCalled();
      expect(audit.logAction).not.toHaveBeenCalled();
    });
    it('create: checks the exact window and audits reason', async () => {
      const { service, promotions, audit } = setup();
      promotions.save.mockResolvedValue({ promotionId: 'p-1' });
      await service.createPromotion('b-1', dto, admin);
      expect(promotions.findOverlapping).toHaveBeenCalledWith('b-1', dto.startAt, dto.endAt, undefined, TX);
      expect(audit.logAction).toHaveBeenCalledWith(expect.objectContaining({ actionType: 'PROMOTION_CREATED', reason: 'Campaign' }), TX);
    });
    it('update: 404 unknown id', async () => {
      const { service, promotions } = setup();
      promotions.findById.mockResolvedValue(null);
      await expect(service.updatePromotion('x', { reason: 'r' }, admin)).rejects.toBeInstanceOf(NotFoundException);
    });
    it('update: end before start -> 400, no audit', async () => {
      const { service, promotions, audit } = setup();
      promotions.findById.mockResolvedValue({ billerId: 'b-1', startAt: new Date('2026-01-10'), endAt: new Date('2026-01-20'), isActive: true });
      await expect(service.updatePromotion('p-1', { endAt: new Date('2026-01-05'), reason: 'r' }, admin)).rejects.toBeInstanceOf(BadRequestException);
      expect(audit.logAction).not.toHaveBeenCalled();
    });
    it('update: overlap check excludes the promotion itself; overlap -> 409', async () => {
      const { service, promotions } = setup();
      const existing = { billerId: 'b-1', startAt: new Date('2026-01-10'), endAt: new Date('2026-01-20'), isActive: true };
      promotions.findById.mockResolvedValue(existing);
      promotions.findOverlapping.mockResolvedValue({ promotionId: 'p-9' });
      await expect(service.updatePromotion('p-1', { endAt: new Date('2026-02-01'), reason: 'r' }, admin)).rejects.toBeInstanceOf(ConflictException);
      expect(promotions.findOverlapping).toHaveBeenCalledWith('b-1', existing.startAt, new Date('2026-02-01'), 'p-1', TX);
    });
    it('maps PostgreSQL 23505 / 23P01 constraint errors to ConflictException', async () => {
      const { service, rules, promotions } = setup();
      rules.upsert.mockRejectedValueOnce({ cause: { code: '23505' } });
      await expect(
        service.setFeeRule('b-1', { strategyType: 'FIXED', config: { fee: '2.00' }, reason: 'Concurrent fee' }, admin),
      ).rejects.toBeInstanceOf(ConflictException);

      promotions.save.mockRejectedValueOnce({ cause: { code: '23P01' } });
      await expect(service.createPromotion('b-1', dto, admin)).rejects.toBeInstanceOf(ConflictException);
    });
  });
});