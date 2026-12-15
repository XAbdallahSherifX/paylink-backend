import { Inject, Injectable, Module } from '@nestjs/common';
import {
  GLOBAL_MODULE_METADATA,
  MODULE_METADATA,
} from '@nestjs/common/constants.js';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test } from '@nestjs/testing';
import { vi } from 'vitest';
import { Role } from '../../../common/enums/role.enum.js';
import type { DrizzleDb, DrizzleTx } from '../../../database/db.types.js';
import {
  auditLogs,
  type AuditLog,
  type NewAuditLog,
} from '../../../database/schema/index.js';
import { AccountsWalletModule } from '../../accounts-wallet/accounts-wallet.module.js';
import { BillerCatalogModule } from '../../biller-catalog/biller-catalog.module.js';
import { BillerIntegrationModule } from '../../biller-integration/biller-integration.module.js';
import { FeesCommissionsModule } from '../../fees-commissions/fees-commissions.module.js';
import { NotificationsModule } from '../../notifications/notifications.module.js';
import { PaymentProcessingModule } from '../../payment-processing/payment-processing.module.js';
import { ReconciliationModule } from '../../reconciliation/reconciliation.module.js';
import {
  AUDIT_ACTION_TYPES,
  AUDIT_ACTOR_ROLES,
  AUDIT_CLOCK,
  AUDIT_REDACTED_PLACEHOLDER,
  AUDIT_SERVICE,
  AUDIT_TARGET_ENTITIES,
  AuditLogRepository,
  AuditModule,
  AuditService,
  logActionInputSchema,
  type AuditClock,
  type IAppendOnlyAuditService,
  type ImmutableAuditLog,
  type LogActionInput,
} from '../index.js';

const ACTOR_UUID = '00000000-0000-4000-8000-000000000001';
const TARGET_UUID = '00000000-0000-4000-8000-000000000002';
const AUDIT_ROW_UUID = '00000000-0000-4000-8000-000000000055';
const FIXED_UTC_DATE = new Date('2026-12-16T00:45:00.000Z');

function createMockDrizzleExecutor() {
  const returning = vi.fn<() => Promise<AuditLog[]>>(async () => []);
  const values = vi.fn((row: NewAuditLog) => {
    returning.mockResolvedValueOnce([
      {
        auditId: AUDIT_ROW_UUID,
        actorId: row.actorId ?? null,
        actorRole: row.actorRole,
        actionType: row.actionType,
        targetEntity: row.targetEntity,
        targetId: row.targetId ?? null,
        reason: row.reason ?? null,
        oldValue: row.oldValue ?? null,
        newValue: row.newValue ?? null,
        createdAt: row.createdAt ?? FIXED_UTC_DATE,
      },
    ]);
    return { returning };
  });
  const insert = vi.fn((_table: unknown) => ({ values }));
  return { insert, values, returning };
}

describe('AuditModule Global Export & Cross-Module Injection', () => {
  describe('NestJS module metadata', () => {
    it('marks AuditModule as @Global() and exports AuditService, AuditLogRepository, and AUDIT_SERVICE', () => {
      const isGlobal: unknown = Reflect.getMetadata(
        GLOBAL_MODULE_METADATA,
        AuditModule,
      );
      const exportedTokens = Reflect.getMetadata(
        MODULE_METADATA.EXPORTS,
        AuditModule,
      ) as unknown[];
      const providers = Reflect.getMetadata(
        MODULE_METADATA.PROVIDERS,
        AuditModule,
      ) as unknown[];

      expect(isGlobal).toBe(true);
      expect(exportedTokens).toEqual(
        expect.arrayContaining([AuditLogRepository, AuditService, AUDIT_SERVICE]),
      );
      expect(providers).toEqual(
        expect.arrayContaining([
          AuditLogRepository,
          AuditService,
          expect.objectContaining({
            provide: AUDIT_SERVICE,
            useExisting: AuditService,
          }),
        ]),
      );
    });
  });

  describe('Global injection across sibling modules', () => {
    @Injectable()
    class ImplicitConsumerService {
      constructor(
        readonly auditService: AuditService,
        @Inject(AUDIT_SERVICE)
        readonly appendOnlyAudit: IAppendOnlyAuditService,
      ) {}

      record(input: LogActionInput, tx?: DrizzleTx): Promise<ImmutableAuditLog> {
        return this.appendOnlyAudit.logAction(input, tx);
      }
    }

    @Module({
      providers: [ImplicitConsumerService],
      exports: [ImplicitConsumerService],
    })
    class ImplicitConsumerModule {}

    @Injectable()
    class ExplicitConsumerService {
      constructor(readonly auditService: AuditService) {}

      record(input: LogActionInput, tx?: DrizzleTx): Promise<ImmutableAuditLog> {
        return this.auditService.logAction(input, tx);
      }
    }

    @Module({
      imports: [AuditModule],
      providers: [ExplicitConsumerService],
      exports: [ExplicitConsumerService],
    })
    class ExplicitConsumerModule {}

    it('injects AuditService and AUDIT_SERVICE into sibling modules without explicit AuditModule import', async () => {
      const dbMock = createMockDrizzleExecutor();
      const txMock = createMockDrizzleExecutor();

      const moduleRef = await Test.createTestingModule({
        imports: [AuditModule, ImplicitConsumerModule],
      })
        .useMocker((token) => {
          if (token === getDrizzleToken()) {
            return dbMock as unknown as DrizzleDb;
          }
          return undefined;
        })
        .compile();

      const consumer = moduleRef.get(ImplicitConsumerService);
      const rootAuditService = moduleRef.get(AuditService);
      const tokenAuditService =
        moduleRef.get<IAppendOnlyAuditService>(AUDIT_SERVICE);

      expect(consumer.auditService).toBeInstanceOf(AuditService);
      expect(consumer.appendOnlyAudit).toBe(consumer.auditService);
      expect(consumer.auditService).toBe(rootAuditService);
      expect(tokenAuditService).toBe(rootAuditService);

      const saved = await consumer.record(
        {
          actorRole: Role.Customer,
          actorId: ACTOR_UUID,
          actionType: AUDIT_ACTION_TYPES.MoneyMovement,
          targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
          targetId: TARGET_UUID,
          reason: 'Wallet hold inside implicit consumer tx',
        },
        txMock as unknown as DrizzleTx,
      );

      expect(txMock.insert).toHaveBeenCalledWith(auditLogs);
      expect(dbMock.insert).not.toHaveBeenCalled();
      expect(Object.isFrozen(saved)).toBe(true);
    });

    it('supports standalone explicit imports: [AuditModule] and shares one singleton across modules', async () => {
      const dbMock = createMockDrizzleExecutor();
      const standaloneRef = await Test.createTestingModule({
        imports: [ExplicitConsumerModule],
      })
        .useMocker((token) => {
          if (token === getDrizzleToken()) {
            return dbMock as unknown as DrizzleDb;
          }
          return undefined;
        })
        .compile();

      const standaloneConsumer = standaloneRef.get(ExplicitConsumerService);
      expect(standaloneConsumer.auditService).toBeInstanceOf(AuditService);

      const txImplicit = createMockDrizzleExecutor();
      const txExplicit = createMockDrizzleExecutor();
      const combinedRef = await Test.createTestingModule({
        imports: [AuditModule, ImplicitConsumerModule, ExplicitConsumerModule],
      })
        .useMocker((token) => {
          if (token === getDrizzleToken()) {
            return dbMock as unknown as DrizzleDb;
          }
          return undefined;
        })
        .compile();

      const implicitConsumer = combinedRef.get(ImplicitConsumerService);
      const explicitConsumer = combinedRef.get(ExplicitConsumerService);

      expect(implicitConsumer.auditService).toBe(explicitConsumer.auditService);
      expect(implicitConsumer.appendOnlyAudit).toBe(
        explicitConsumer.auditService,
      );

      const r1 = await implicitConsumer.record(
        {
          actorRole: Role.Agent,
          actorId: ACTOR_UUID,
          actionType: AUDIT_ACTION_TYPES.MoneyMovement,
          targetEntity: AUDIT_TARGET_ENTITIES.WalletTopUp,
          targetId: TARGET_UUID,
          reason: 'Agent cash top-up',
        },
        txImplicit as unknown as DrizzleTx,
      );
      const r2 = await explicitConsumer.record(
        {
          actorRole: AUDIT_ACTOR_ROLES.System,
          actionType: AUDIT_ACTION_TYPES.ReconciliationResolution,
          targetEntity: AUDIT_TARGET_ENTITIES.Payment,
          targetId: TARGET_UUID,
          reason: 'Reconciliation match confirmed',
        },
        txExplicit as unknown as DrizzleTx,
      );

      expect(txImplicit.insert).toHaveBeenCalledWith(auditLogs);
      expect(txExplicit.insert).toHaveBeenCalledWith(auditLogs);
      expect(Object.isFrozen(r1)).toBe(true);
      expect(Object.isFrozen(r2)).toBe(true);
    });

    it('compiles cleanly alongside all PayLink domain modules with zero DI conflicts', async () => {
      const dbMock = createMockDrizzleExecutor();
      const injectedClock: AuditClock = () => FIXED_UTC_DATE;

      const moduleRef = await Test.createTestingModule({
        imports: [
          AuditModule,
          AccountsWalletModule,
          BillerCatalogModule,
          FeesCommissionsModule,
          BillerIntegrationModule,
          PaymentProcessingModule,
          NotificationsModule,
          ReconciliationModule,
          ImplicitConsumerModule,
        ],
      })
        .useMocker((token) => {
          if (token === getDrizzleToken()) {
            return dbMock as unknown as DrizzleDb;
          }
          if (token === AUDIT_CLOCK) {
            return injectedClock;
          }
          return undefined;
        })
        .compile();

      const auditService = moduleRef.get(AuditService);
      const auditRepo = moduleRef.get(AuditLogRepository);
      const tokenService =
        moduleRef.get<IAppendOnlyAuditService>(AUDIT_SERVICE);
      const consumer = moduleRef.get(ImplicitConsumerService);

      expect(auditService).toBeInstanceOf(AuditService);
      expect(auditRepo).toBeInstanceOf(AuditLogRepository);
      expect(tokenService).toBe(auditService);
      expect(consumer.auditService).toBe(auditService);
    });
  });

  describe('Public barrel exports (src/modules/audit/index.ts)', () => {
    it('exports all runtime symbols needed by sibling modules', () => {
      expect(AuditModule).toBeDefined();
      expect(AuditService).toBeDefined();
      expect(AuditLogRepository).toBeDefined();
      expect(typeof AUDIT_SERVICE).toBe('symbol');
      expect(typeof AUDIT_CLOCK).toBe('symbol');
      expect(AUDIT_REDACTED_PLACEHOLDER).toBe('[REDACTED]');
      expect(AUDIT_ACTOR_ROLES.System).toBe('System');
      expect(AUDIT_ACTION_TYPES.MoneyMovement).toBe('MoneyMovement');
      expect(AUDIT_TARGET_ENTITIES.Payment).toBe('payment');
      expect(logActionInputSchema).toBeDefined();
    });
  });
});
