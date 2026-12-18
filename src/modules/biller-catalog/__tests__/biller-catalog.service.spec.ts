import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { vi } from 'vitest';
import { Role } from '../../../common/enums/role.enum.js';
import { BillerCatalogService } from '../biller-catalog.service.js';

const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const admin = { userId: ADMIN_ID, role: Role.Admin };
const TX = { tx: true };
const biller = { billerId: 'b-1', name: 'GasCo', category: 'Electricity', isActive: true };
const svc = {
  serviceId: 's-1', billerId: 'b-1', serviceName: 'Gas Bill',
  requiredFieldsSchema: { accountNumber: 'string' }, isActive: true,
};
const limits = { minAmount: '5.00', maxAmount: '10000.00', supportsLiveInquiry: true };

function setup() {
  const db = { transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(TX)) };
  const billers = { findActiveWithServices: vi.fn(), findAllWithServices: vi.fn(), findById: vi.fn(), findByName: vi.fn(), save: vi.fn() };
  const services = { findById: vi.fn(), findByBillerId: vi.fn(), save: vi.fn() };
  const meta = {
    findCodes: vi.fn().mockResolvedValue(new Map([['b-1', 'GASCO']])),
    findBillerIdByCode: vi.fn().mockResolvedValue(null),
    saveCode: vi.fn(),
    findLimits: vi.fn().mockResolvedValue(new Map([['s-1', limits]])),
    saveLimits: vi.fn(),
  };
  const audit = { logAction: vi.fn().mockResolvedValue({}) };
  const service = new BillerCatalogService(db as never, billers as never, services as never, meta as never, audit as never);
  return { service, billers, services, meta, audit };
}

describe('BillerCatalogService', () => {
  describe('listActiveCatalog', () => {
    it('returns the catalog contract (code, schema, live-inquiry flag, bounds)', async () => {
      const { service, billers } = setup();
      billers.findActiveWithServices.mockResolvedValue([{ ...biller, services: [svc] }]);
      await expect(service.listActiveCatalog()).resolves.toEqual({
        billers: [{
          billerId: 'b-1', code: 'GASCO', name: 'GasCo', category: 'Electricity',
          services: [{ serviceId: 's-1', serviceName: 'Gas Bill', requiredFieldsSchema: { accountNumber: 'string' }, ...limits }],
        }],
      });
    });
    it('falls back to derived code and default limits for legacy rows', async () => {
      const { service, billers, meta } = setup();
      meta.findCodes.mockResolvedValue(new Map());
      meta.findLimits.mockResolvedValue(new Map());
      billers.findActiveWithServices.mockResolvedValue([{ ...biller, services: [svc] }]);
      const res = await service.listActiveCatalog();
      expect(res.billers[0].code).toBe('GASCO');
      expect(res.billers[0].services[0]).toMatchObject({ minAmount: '5.00', maxAmount: '10000.00', supportsLiveInquiry: false });
    });
    it('empty catalog -> empty list with message', async () => {
      const { service, billers } = setup();
      billers.findActiveWithServices.mockResolvedValue([]);
      const res = await service.listActiveCatalog();
      expect(res.billers).toEqual([]);
      expect(res.message).toMatch(/no billers/i);
    });
  });

  describe('createBiller', () => {
    const dto = { code: 'GASCO', name: 'GasCo', category: 'Electricity' as const, reason: 'Onboarding GasCo' };
    it('409 on duplicate code and on duplicate name', async () => {
      const { service, billers, meta } = setup();
      meta.findBillerIdByCode.mockResolvedValueOnce('b-9');
      await expect(service.createBiller(dto, admin)).rejects.toBeInstanceOf(ConflictException);
      billers.findByName.mockResolvedValueOnce({});
      await expect(service.createBiller(dto, admin)).rejects.toBeInstanceOf(ConflictException);
    });
    it('saves biller + code and audits reason with null old value', async () => {
      const { service, billers, meta, audit } = setup();
      billers.findByName.mockResolvedValue(null);
      billers.save.mockResolvedValue({ ...biller });
      await service.createBiller(dto, admin);
      expect(billers.save).toHaveBeenCalledWith({ name: 'GasCo', category: 'Electricity', isActive: true }, TX);
      expect(meta.saveCode).toHaveBeenCalledWith('b-1', 'GASCO', TX);
      expect(audit.logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          actorId: ADMIN_ID, actorRole: Role.Admin, actionType: 'BILLER_CREATED',
          reason: 'Onboarding GasCo', oldValue: null, newValue: expect.objectContaining({ code: 'GASCO' }),
        }),
        TX,
      );
    });
    it('propagates an audit failure (transaction rolls back)', async () => {
      const { service, billers, audit } = setup();
      billers.findByName.mockResolvedValue(null);
      billers.save.mockResolvedValue({ ...biller });
      audit.logAction.mockRejectedValue(new Error('audit down'));
      await expect(service.createBiller(dto, admin)).rejects.toThrow('audit down');
    });
  });

  describe('setBillerActive', () => {
    it('404 unknown biller', async () => {
      const { service, billers } = setup();
      billers.findById.mockResolvedValue(null);
      await expect(service.setBillerActive('x', false, 'r', admin)).rejects.toBeInstanceOf(NotFoundException);
    });
    it('disables with reason and before/after values', async () => {
      const { service, billers, audit } = setup();
      billers.findById.mockResolvedValue({ ...biller });
      billers.save.mockResolvedValue({ ...biller, isActive: false });
      await service.setBillerActive('b-1', false, 'Contract ended', admin);
      expect(audit.logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          actionType: 'BILLER_DISABLED', reason: 'Contract ended',
          oldValue: expect.objectContaining({ isActive: true }),
          newValue: expect.objectContaining({ isActive: false }),
        }),
        TX,
      );
    });
    it('409 when already disabled: no save, no audit', async () => {
      const { service, billers, audit } = setup();
      billers.findById.mockResolvedValue({ ...biller, isActive: false });
      await expect(service.setBillerActive('b-1', false, 'r', admin)).rejects.toBeInstanceOf(ConflictException);
      expect(billers.save).not.toHaveBeenCalled();
      expect(audit.logAction).not.toHaveBeenCalled();
    });
    it('re-enables a disabled biller', async () => {
      const { service, billers, audit } = setup();
      billers.findById.mockResolvedValue({ ...biller, isActive: false });
      billers.save.mockResolvedValue({ ...biller });
      await service.setBillerActive('b-1', true, 'Back online', admin);
      expect(audit.logAction).toHaveBeenCalledWith(expect.objectContaining({ actionType: 'BILLER_ENABLED' }), TX);
    });
  });

  describe('services', () => {
    const dto = {
      serviceName: 'Gas Bill', requiredFieldsSchema: { accountNumber: 'string' },
      supportsLiveInquiry: false, minAmount: '5', maxAmount: '1000', reason: 'Add service',
    };
    it('addService: 404 unknown biller, 409 duplicate name', async () => {
      const { service, billers, services } = setup();
      billers.findById.mockResolvedValueOnce(null);
      await expect(service.addService('x', dto, admin)).rejects.toBeInstanceOf(NotFoundException);
      billers.findById.mockResolvedValue({ ...biller });
      services.findByBillerId.mockResolvedValue([svc]);
      await expect(service.addService('b-1', dto, admin)).rejects.toBeInstanceOf(ConflictException);
    });
    it('addService stores normalized limits and audits reason', async () => {
      const { service, billers, services, meta, audit } = setup();
      billers.findById.mockResolvedValue({ ...biller });
      services.findByBillerId.mockResolvedValue([]);
      services.save.mockResolvedValue({ ...svc });
      await service.addService('b-1', dto, admin);
      expect(meta.saveLimits).toHaveBeenCalledWith('s-1', { minAmount: '5.00', maxAmount: '1000.00', supportsLiveInquiry: false }, TX);
      expect(audit.logAction).toHaveBeenCalledWith(expect.objectContaining({ actionType: 'BILLER_SERVICE_CREATED', reason: 'Add service' }), TX);
    });
    it('updateService: 404 unknown, 400 when merged min > max (nothing saved)', async () => {
      const { service, services, meta } = setup();
      services.findById.mockResolvedValueOnce(null);
      await expect(service.updateService('x', { reason: 'r' }, admin)).rejects.toBeInstanceOf(NotFoundException);
      services.findById.mockResolvedValue({ ...svc });
      await expect(service.updateService('s-1', { minAmount: '20000.00', reason: 'r' }, admin)).rejects.toBeInstanceOf(BadRequestException);
      expect(services.save).not.toHaveBeenCalled();
      expect(meta.saveLimits).not.toHaveBeenCalled();
    });
    it('setServiceActive: 404, 409 already disabled, re-enable', async () => {
      const { service, services, audit } = setup();
      services.findById.mockResolvedValueOnce(null);
      await expect(service.setServiceActive('x', false, 'r', admin)).rejects.toBeInstanceOf(NotFoundException);
      services.findById.mockResolvedValueOnce({ ...svc, isActive: false });
      await expect(service.setServiceActive('s-1', false, 'r', admin)).rejects.toBeInstanceOf(ConflictException);
      expect(audit.logAction).not.toHaveBeenCalled();
      services.findById.mockResolvedValueOnce({ ...svc, isActive: false });
      services.save.mockResolvedValue({ ...svc });
      await service.setServiceActive('s-1', true, 'r', admin);
      expect(audit.logAction).toHaveBeenCalledWith(expect.objectContaining({ actionType: 'BILLER_SERVICE_ENABLED' }), TX);
    });
  });

  describe('listAllCatalog and PG 23505 mapping', () => {
    it('returns active and inactive billers/services with createdAt and isActive flags', async () => {
      const { service, billers } = setup();
      const createdAt = new Date('2026-12-01T00:00:00.000Z');
      billers.findAllWithServices.mockResolvedValue([
        {
          ...biller,
          isActive: false,
          createdAt,
          services: [{ ...svc, isActive: false }],
        },
      ]);

      await expect(service.listAllCatalog()).resolves.toEqual({
        billers: [
          {
            billerId: 'b-1',
            code: 'GASCO',
            name: 'GasCo',
            category: 'Electricity',
            isActive: false,
            createdAt: createdAt.toISOString(),
            services: [
              {
                serviceId: 's-1',
                serviceName: 'Gas Bill',
                requiredFieldsSchema: { accountNumber: 'string' },
                isActive: false,
                ...limits,
              },
            ],
          },
        ],
      });
    });

    it('maps PostgreSQL 23505 unique constraint errors to ConflictException (409)', async () => {
      const { service, billers } = setup();
      billers.findByName.mockResolvedValue(null);
      billers.save.mockRejectedValueOnce({ cause: { code: '23505' } });

      await expect(
        service.createBiller(
          { code: 'GASCO', name: 'GasCo', category: 'Electricity', reason: 'Concurrent create' },
          admin,
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });
  });
});