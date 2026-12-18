import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import type { AuthenticatedUser } from '../../common/interfaces/authenticated-user.interface.js';
import { compareMoney, toMoney } from '../../common/utils/money.util.js';
import { isPgUniqueViolationError } from '../../common/utils/pg-error.util.js';
import type { DbExecutor, DrizzleDb } from '../../database/db.types.js';
import type { Biller, BillerService } from '../../database/schema/index.js';
import { AuditService } from '../audit/audit.service.js';
import type { CreateBillerDto, CreateServiceDto, UpdateBillerDto, UpdateServiceDto } from './dto/biller.dto.js';
import { BillerServiceRepository } from './repositories/biller-service.repository.js';
import { BillerRepository } from './repositories/biller.repository.js';
import { CatalogMetaRepository, type ServiceLimits } from './repositories/catalog-meta.repository.js';

export type BillerView = Biller & { code: string };
export type ServiceView = BillerService & ServiceLimits;

export interface CatalogServiceView {
  serviceId: string;
  serviceName: string;
  requiredFieldsSchema: Record<string, unknown>;
  supportsLiveInquiry: boolean;
  minAmount: string;
  maxAmount: string;
}
export interface CatalogBillerView {
  billerId: string;
  code: string;
  name: string;
  category: Biller['category'];
  services: CatalogServiceView[];
}
export interface CatalogResponse {
  billers: CatalogBillerView[];
  message?: string;
}

export interface AdminCatalogServiceView extends CatalogServiceView {
  isActive: boolean;
}
export interface AdminCatalogBillerView extends Omit<CatalogBillerView, 'services'> {
  isActive: boolean;
  createdAt: string;
  services: AdminCatalogServiceView[];
}
export interface AdminCatalogResponse {
  billers: AdminCatalogBillerView[];
}

/** Used for billers/services created before the side tables existed. */
const DEFAULT_LIMITS: ServiceLimits = { minAmount: '5.00', maxAmount: '10000.00', supportsLiveInquiry: false };
const fallbackCode = (name: string) => name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 32);

function assertAmountBounds(min: string, max: string): void {
  if (compareMoney(min, max) > 0) {
    throw new BadRequestException({
      statusCode: 400,
      message: 'Invalid amount bounds',
      errors: [{ field: 'minAmount', message: 'minAmount must not exceed maxAmount' }],
    });
  }
}

@Injectable()
export class BillerCatalogService {
  constructor(
    @InjectDrizzle() private readonly db: DrizzleDb,
    private readonly billers: BillerRepository,
    private readonly services: BillerServiceRepository,
    private readonly meta: CatalogMetaRepository,
    private readonly audit: AuditService,
  ) {}

  async listActiveCatalog(): Promise<CatalogResponse> {
    const rows = await this.billers.findActiveWithServices();
    const codes = await this.meta.findCodes(rows.map((b) => b.billerId));
    const limits = await this.meta.findLimits(rows.flatMap((b) => b.services.map((s) => s.serviceId)));
    const billers: CatalogBillerView[] = rows.map((b) => ({
      billerId: b.billerId,
      code: codes.get(b.billerId) ?? fallbackCode(b.name),
      name: b.name,
      category: b.category,
      services: b.services.map((s) => ({
        serviceId: s.serviceId,
        serviceName: s.serviceName,
        requiredFieldsSchema: s.requiredFieldsSchema,
        ...(limits.get(s.serviceId) ?? DEFAULT_LIMITS),
      })),
    }));
    return billers.length > 0 ? { billers } : { billers, message: 'No billers are available at the moment' };
  }

  async listAllCatalog(): Promise<AdminCatalogResponse> {
    const rows = await this.billers.findAllWithServices();
    const codes = await this.meta.findCodes(rows.map((b) => b.billerId));
    const limits = await this.meta.findLimits(rows.flatMap((b) => b.services.map((s) => s.serviceId)));
    return {
      billers: rows.map((b) => ({
        billerId: b.billerId,
        code: codes.get(b.billerId) ?? fallbackCode(b.name),
        name: b.name,
        category: b.category,
        isActive: b.isActive,
        createdAt: b.createdAt instanceof Date ? b.createdAt.toISOString() : String(b.createdAt),
        services: b.services.map((s) => ({
          serviceId: s.serviceId,
          serviceName: s.serviceName,
          requiredFieldsSchema: s.requiredFieldsSchema,
          isActive: s.isActive,
          ...(limits.get(s.serviceId) ?? DEFAULT_LIMITS),
        })),
      })),
    };
  }

  async createBiller(dto: CreateBillerDto, actor: AuthenticatedUser): Promise<BillerView> {
    const { reason, code, ...data } = dto;
    try {
      return await this.db.transaction(async (tx) => {
        if (await this.meta.findBillerIdByCode(code, tx)) throw new ConflictException('Biller code already exists');
        if (await this.billers.findByName(data.name, tx)) throw new ConflictException('Biller name already exists');
        const saved = await this.billers.save({ ...data, isActive: true }, tx);
        await this.meta.saveCode(saved.billerId, code, tx);
        const view = { ...saved, code };
        await this.log(actor, 'BILLER_CREATED', 'biller', saved.billerId, reason, null, view, tx);
        return view;
      });
    } catch (error) {
      if (isPgUniqueViolationError(error)) {
        throw new ConflictException('Biller code or name already exists');
      }
      throw error;
    }
  }

  async updateBiller(id: string, dto: UpdateBillerDto, actor: AuthenticatedUser): Promise<BillerView> {
    const { reason, ...changes } = dto;
    try {
      return await this.db.transaction(async (tx) => {
        const existing = await this.getBiller(id, tx);
        if (changes.name && changes.name !== existing.name && (await this.billers.findByName(changes.name, tx))) {
          throw new ConflictException('Biller name already exists');
        }
        const before = await this.billerView(existing, tx);
        const saved = await this.billers.save({ ...existing, ...changes }, tx);
        const after = { ...saved, code: before.code };
        await this.log(actor, 'BILLER_UPDATED', 'biller', id, reason, before, after, tx);
        return after;
      });
    } catch (error) {
      if (isPgUniqueViolationError(error)) {
        throw new ConflictException('Biller name already exists');
      }
      throw error;
    }
  }

  setBillerActive(id: string, isActive: boolean, reason: string, actor: AuthenticatedUser): Promise<BillerView> {
    return this.db.transaction(async (tx) => {
      const existing = await this.getBiller(id, tx);
      if (existing.isActive === isActive) {
        throw new ConflictException(isActive ? 'Biller is already active' : 'Biller is already disabled');
      }
      const before = await this.billerView(existing, tx);
      const saved = await this.billers.save({ ...existing, isActive }, tx);
      const after = { ...saved, code: before.code };
      await this.log(actor, isActive ? 'BILLER_ENABLED' : 'BILLER_DISABLED', 'biller', id, reason, before, after, tx);
      return after;
    });
  }

  async addService(billerId: string, dto: CreateServiceDto, actor: AuthenticatedUser): Promise<ServiceView> {
    const { reason, minAmount, maxAmount, supportsLiveInquiry, ...base } = dto;
    try {
      return await this.db.transaction(async (tx) => {
        await this.getBiller(billerId, tx);
        const dup = (await this.services.findByBillerId(billerId, tx)).some((s) => s.serviceName === base.serviceName);
        if (dup) throw new ConflictException('Service already exists for this biller');
        const limits: ServiceLimits = {
          minAmount: toMoney(minAmount),
          maxAmount: toMoney(maxAmount),
          supportsLiveInquiry,
        };
        const saved = await this.services.save({ ...base, billerId, isActive: true }, tx);
        await this.meta.saveLimits(saved.serviceId, limits, tx);
        const view = { ...saved, ...limits };
        await this.log(actor, 'BILLER_SERVICE_CREATED', 'biller_service', saved.serviceId, reason, null, view, tx);
        return view;
      });
    } catch (error) {
      if (isPgUniqueViolationError(error)) {
        throw new ConflictException('Service already exists for this biller');
      }
      throw error;
    }
  }

  async updateService(serviceId: string, dto: UpdateServiceDto, actor: AuthenticatedUser): Promise<ServiceView> {
    const { reason, minAmount, maxAmount, supportsLiveInquiry, ...base } = dto;
    try {
      return await this.db.transaction(async (tx) => {
        const existing = await this.getService(serviceId, tx);
        const before = await this.serviceView(existing, tx);
        if (base.serviceName && base.serviceName !== existing.serviceName) {
          const dup = (await this.services.findByBillerId(existing.billerId, tx)).some(
            (s) => s.serviceName === base.serviceName,
          );
          if (dup) throw new ConflictException('Service already exists for this biller');
        }
        const limits: ServiceLimits = {
          minAmount: toMoney(minAmount ?? before.minAmount),
          maxAmount: toMoney(maxAmount ?? before.maxAmount),
          supportsLiveInquiry: supportsLiveInquiry ?? before.supportsLiveInquiry,
        };
        assertAmountBounds(limits.minAmount, limits.maxAmount);
        const saved = await this.services.save({ ...existing, ...base }, tx);
        await this.meta.saveLimits(serviceId, limits, tx);
        const after = { ...saved, ...limits };
        await this.log(actor, 'BILLER_SERVICE_UPDATED', 'biller_service', serviceId, reason, before, after, tx);
        return after;
      });
    } catch (error) {
      if (isPgUniqueViolationError(error)) {
        throw new ConflictException('Service already exists for this biller');
      }
      throw error;
    }
  }

  setServiceActive(serviceId: string, isActive: boolean, reason: string, actor: AuthenticatedUser): Promise<ServiceView> {
    return this.db.transaction(async (tx) => {
      const existing = await this.getService(serviceId, tx);
      if (existing.isActive === isActive) {
        throw new ConflictException(isActive ? 'Service is already active' : 'Service is already disabled');
      }
      const before = await this.serviceView(existing, tx);
      const saved = await this.services.save({ ...existing, isActive }, tx);
      const after = { ...saved, minAmount: before.minAmount, maxAmount: before.maxAmount, supportsLiveInquiry: before.supportsLiveInquiry };
      await this.log(
        actor,
        isActive ? 'BILLER_SERVICE_ENABLED' : 'BILLER_SERVICE_DISABLED',
        'biller_service',
        serviceId,
        reason,
        before,
        after,
        tx,
      );
      return after;
    });
  }

  async getBiller(id: string, tx?: DbExecutor): Promise<Biller> {
    const b = await this.billers.findById(id, tx);
    if (!b) throw new NotFoundException('Biller not found');
    return b;
  }

  /** For Member 4: validate a payment amount against the service's bounds. */
  async getServiceLimits(serviceId: string): Promise<ServiceLimits> {
    const s = await this.getService(serviceId);
    const { minAmount, maxAmount, supportsLiveInquiry } = await this.serviceView(s);
    return { minAmount, maxAmount, supportsLiveInquiry };
  }

  private async getService(id: string, tx?: DbExecutor): Promise<BillerService> {
    const s = await this.services.findById(id, tx);
    if (!s) throw new NotFoundException('Biller service not found');
    return s;
  }

  private async billerView(b: Biller, tx?: DbExecutor): Promise<BillerView> {
    const codes = await this.meta.findCodes([b.billerId], tx);
    return { ...b, code: codes.get(b.billerId) ?? fallbackCode(b.name) };
  }

  private async serviceView(s: BillerService, tx?: DbExecutor): Promise<ServiceView> {
    const limits = await this.meta.findLimits([s.serviceId], tx);
    return { ...s, ...(limits.get(s.serviceId) ?? DEFAULT_LIMITS) };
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