import { Role } from '../../../common/enums/role.enum.js';
import type { DbExecutor, DrizzleTx } from '../../../database/db.types.js';
import type { NewAuditLog } from '../../../database/schema/index.js';
import {
  AUDIT_ACTION_TYPES,
  AUDIT_ACTOR_ROLES,
  AUDIT_REDACTED_PLACEHOLDER,
  AUDIT_TARGET_ENTITIES,
  MAX_AUDIT_ACTION_TYPE_LENGTH,
  MAX_AUDIT_REASON_LENGTH,
  MAX_AUDIT_SNAPSHOT_DEPTH,
  MAX_AUDIT_TARGET_ENTITY_LENGTH,
} from '../constants/audit.constants.js';
import {
  auditActionTypeSchema,
  auditActorRoleSchema,
  auditReasonSchema,
  auditSnapshotSchema,
  auditTargetEntitySchema,
  auditUserRoleSchema,
  logActionInputSchema,
  systemLogActionInputSchema,
  userLogActionInputSchema,
  type AuditSnapshot,
  type AuditTransaction,
  type LogActionInput,
  type ParsedLogActionInput,
} from '../dto/log-action.dto.js';

const VALID_ACTOR_UUID = '00000000-0000-4000-8000-000000000001';
const VALID_TARGET_UUID = '00000000-0000-4000-8000-000000000002';
const VALID_UUID_V7 = '01936c7a-1b2c-7d3e-8f4a-5b6c7d8e9f0a';
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

describe('Audit logAction Zod Input Schema & Types', () => {
  describe('User-actor inputs (Customer, Agent, Support, Admin)', () => {
    it.each([Role.Customer, Role.Agent, Role.Support, Role.Admin])(
      'accepts valid %s actor with UUID actorId and normalizes omitted snapshots to null',
      (role) => {
        const result = logActionInputSchema.safeParse({
          actorRole: role,
          actorId: VALID_ACTOR_UUID,
          actionType: AUDIT_ACTION_TYPES.MoneyMovement,
          targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
          targetId: VALID_TARGET_UUID,
          reason: 'Customer wallet top-up',
        });

        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.data).toEqual({
            actorRole: role,
            actorId: VALID_ACTOR_UUID,
            actionType: 'MoneyMovement',
            targetEntity: 'wallet',
            targetId: VALID_TARGET_UUID,
            reason: 'Customer wallet top-up',
            oldValue: null,
            newValue: null,
          });
        }
      },
    );

    it('accepts UUID v7 and nil UUID for actorId and targetId', () => {
      const result = logActionInputSchema.safeParse({
        actorRole: AUDIT_ACTOR_ROLES.Admin,
        actorId: VALID_UUID_V7,
        actionType: AUDIT_ACTION_TYPES.ConfigChange,
        targetEntity: AUDIT_TARGET_ENTITIES.SystemConfig,
        targetId: NIL_UUID,
        reason: 'Update fee configuration',
      });

      expect(result.success).toBe(true);
    });

    it.each([Role.Customer, Role.Agent, Role.Support, Role.Admin])(
      'rejects null or omitted actorId for %s role',
      (role) => {
        const withNull = logActionInputSchema.safeParse({
          actorRole: role,
          actorId: null,
          actionType: AUDIT_ACTION_TYPES.MoneyMovement,
          targetEntity: AUDIT_TARGET_ENTITIES.Payment,
          targetId: VALID_TARGET_UUID,
          reason: 'Payment initiation',
        });
        expect(withNull.success).toBe(false);

        const withOmitted = logActionInputSchema.safeParse({
          actorRole: role,
          actionType: AUDIT_ACTION_TYPES.MoneyMovement,
          targetEntity: AUDIT_TARGET_ENTITIES.Payment,
          targetId: VALID_TARGET_UUID,
          reason: 'Payment initiation',
        });
        expect(withOmitted.success).toBe(false);
      },
    );

    it('rejects malformed actorId values', () => {
      for (const badActorId of [
        'not-a-uuid',
        '',
        ` ${VALID_ACTOR_UUID} `,
        12345,
      ]) {
        const result = logActionInputSchema.safeParse({
          actorRole: Role.Admin,
          actorId: badActorId,
          actionType: AUDIT_ACTION_TYPES.VerificationUpgrade,
          targetEntity: AUDIT_TARGET_ENTITIES.User,
          targetId: VALID_TARGET_UUID,
          reason: 'KYC verified',
        });
        expect(result.success).toBe(false);
      }
    });

    it('rejects invalid actorRole values', () => {
      for (const badRole of ['SuperAdmin', 'customer', '', null, undefined]) {
        const result = logActionInputSchema.safeParse({
          actorRole: badRole,
          actorId: VALID_ACTOR_UUID,
          actionType: AUDIT_ACTION_TYPES.MoneyMovement,
          targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
          targetId: VALID_TARGET_UUID,
          reason: 'Invalid role test',
        });
        expect(result.success).toBe(false);
      }
    });
  });

  describe('Automated System actor inputs', () => {
    it('accepts actorRole "System" with actorId: null', () => {
      const result = logActionInputSchema.safeParse({
        actorRole: AUDIT_ACTOR_ROLES.System,
        actorId: null,
        actionType: AUDIT_ACTION_TYPES.MoneyMovement,
        targetEntity: AUDIT_TARGET_ENTITIES.Payment,
        targetId: VALID_TARGET_UUID,
        reason: 'Scheduled requery confirmed payment',
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.actorRole).toBe('System');
        expect(result.data.actorId).toBeNull();
      }
    });

    it('accepts actorRole "System" with omitted actorId and normalizes it to null', () => {
      const result = logActionInputSchema.safeParse({
        actorRole: AUDIT_ACTOR_ROLES.System,
        actionType: AUDIT_ACTION_TYPES.AccountBlock,
        targetEntity: AUDIT_TARGET_ENTITIES.User,
        targetId: VALID_TARGET_UUID,
        reason: 'Velocity threshold exceeded (6 attempts in 60s)',
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.actorRole).toBe('System');
        expect(result.data.actorId).toBeNull();
      }
    });

    it('rejects actorRole "System" when a non-null actorId is supplied', () => {
      const withUuid = logActionInputSchema.safeParse({
        actorRole: AUDIT_ACTOR_ROLES.System,
        actorId: VALID_ACTOR_UUID,
        actionType: AUDIT_ACTION_TYPES.MoneyMovement,
        targetEntity: AUDIT_TARGET_ENTITIES.Payment,
        targetId: VALID_TARGET_UUID,
        reason: 'Should fail because System cannot have actorId',
      });

      expect(withUuid.success).toBe(false);
      if (!withUuid.success) {
        expect(withUuid.error.issues[0]?.path).toEqual(['actorId']);
      }

      const withString = logActionInputSchema.safeParse({
        actorRole: AUDIT_ACTOR_ROLES.System,
        actorId: 'system-job',
        actionType: AUDIT_ACTION_TYPES.MoneyMovement,
        targetEntity: AUDIT_TARGET_ENTITIES.Payment,
        targetId: VALID_TARGET_UUID,
        reason: 'Should fail because actorId is non-null string',
      });
      expect(withString.success).toBe(false);
    });
  });

  describe('actionType validation', () => {
    it('accepts all canonical AUDIT_ACTION_TYPES and valid custom identifiers with trimming', () => {
      for (const actionType of Object.values(AUDIT_ACTION_TYPES)) {
        expect(auditActionTypeSchema.safeParse(actionType).success).toBe(true);
      }

      for (const custom of [
        'WALLET_TOPUP',
        'payment.completed',
        'biller:disable',
        'fee-rule-update',
        '  MoneyMovement  ',
      ]) {
        const res = auditActionTypeSchema.safeParse(custom);
        expect(res.success).toBe(true);
        if (res.success) {
          expect(res.data).toBe(custom.trim());
        }
      }
    });

    it('rejects blank, oversized, or malformed actionType values', () => {
      const invalidValues = [
        '',
        '   ',
        '1Action',
        'Money Movement',
        'Action\nInjected',
        'Action\tTab',
        'A'.repeat(MAX_AUDIT_ACTION_TYPE_LENGTH + 1),
      ];
      for (const val of invalidValues) {
        expect(auditActionTypeSchema.safeParse(val).success).toBe(false);
      }
    });
  });

  describe('targetEntity and targetId validation', () => {
    it('accepts all AUDIT_TARGET_ENTITIES and valid custom entity names with trimming', () => {
      for (const entity of Object.values(AUDIT_TARGET_ENTITIES)) {
        expect(auditTargetEntitySchema.safeParse(entity).success).toBe(true);
      }

      expect(AUDIT_TARGET_ENTITIES.PlatformAccount).toBe('platform_account');
      expect(AUDIT_TARGET_ENTITIES.PlatformLedgerEntry).toBe(
        'platform_ledger_entry',
      );

      const systemPlatformParsed = logActionInputSchema.safeParse({
        actorRole: AUDIT_ACTOR_ROLES.System,
        actorId: null,
        actionType: AUDIT_ACTION_TYPES.MoneyMovement,
        targetEntity: AUDIT_TARGET_ENTITIES.PlatformAccount,
        targetId: VALID_TARGET_UUID,
        reason: 'Credit PayLink fee income',
        oldValue: null,
        newValue: { accountCode: 'FEE_INCOME', amount: '2.50' },
      });
      expect(systemPlatformParsed.success).toBe(true);

      const humanPlatformEntryParsed = logActionInputSchema.safeParse({
        actorRole: Role.Customer,
        actorId: VALID_ACTOR_UUID,
        actionType: AUDIT_ACTION_TYPES.MoneyMovement,
        targetEntity: AUDIT_TARGET_ENTITIES.PlatformLedgerEntry,
        targetId: VALID_TARGET_UUID,
        reason: 'Customer payment fee settlement',
        oldValue: null,
        newValue: { amount: '2.50' },
      });
      expect(humanPlatformEntryParsed.success).toBe(true);

      for (const custom of [
        'wallet',
        'biller_service',
        'fee.rule',
        'refund-request',
        '  payment  ',
      ]) {
        const res = auditTargetEntitySchema.safeParse(custom);
        expect(res.success).toBe(true);
        if (res.success) {
          expect(res.data).toBe(custom.trim());
        }
      }
    });

    it('rejects blank, oversized, or malformed targetEntity values', () => {
      const invalidEntities = [
        '',
        '   ',
        '1wallet',
        'wallet topup',
        'wallet:entry',
        'e'.repeat(MAX_AUDIT_TARGET_ENTITY_LENGTH + 1),
      ];
      for (const val of invalidEntities) {
        expect(auditTargetEntitySchema.safeParse(val).success).toBe(false);
      }
    });

    it('accepts valid UUID targetId and explicit null targetId, rejecting omitted or non-UUID values', () => {
      const withNull = logActionInputSchema.safeParse({
        actorRole: Role.Admin,
        actorId: VALID_ACTOR_UUID,
        actionType: AUDIT_ACTION_TYPES.ConfigChange,
        targetEntity: AUDIT_TARGET_ENTITIES.SystemConfig,
        targetId: null,
        reason: 'Updated global electricity fixed fee from 2.50 to 3.00 EGP',
      });
      expect(withNull.success).toBe(true);

      const withOmitted = logActionInputSchema.safeParse({
        actorRole: Role.Admin,
        actorId: VALID_ACTOR_UUID,
        actionType: AUDIT_ACTION_TYPES.ConfigChange,
        targetEntity: AUDIT_TARGET_ENTITIES.SystemConfig,
        reason: 'Missing targetId must fail',
      });
      expect(withOmitted.success).toBe(false);

      const withNonUuid = logActionInputSchema.safeParse({
        actorRole: Role.Support,
        actorId: VALID_ACTOR_UUID,
        actionType: AUDIT_ACTION_TYPES.SupportLookup,
        targetEntity: AUDIT_TARGET_ENTITIES.Payment,
        targetId: 'PAY-123',
        reason: 'Non-UUID targetId must fail',
      });
      expect(withNonUuid.success).toBe(false);

      const withEmptyString = logActionInputSchema.safeParse({
        actorRole: Role.Support,
        actorId: VALID_ACTOR_UUID,
        actionType: AUDIT_ACTION_TYPES.SupportLookup,
        targetEntity: AUDIT_TARGET_ENTITIES.Payment,
        targetId: '',
        reason: 'Empty targetId must fail',
      });
      expect(withEmptyString.success).toBe(false);
    });
  });

  describe('Mandatory reason ("why") validation', () => {
    it('accepts non-empty strings and trims leading/trailing whitespace', () => {
      const res = auditReasonSchema.safeParse('  Manual dispute resolution  ');
      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.data).toBe('Manual dispute resolution');
      }

      expect(
        auditReasonSchema.safeParse('r'.repeat(MAX_AUDIT_REASON_LENGTH)).success,
      ).toBe(true);
    });

    it('rejects missing, null, blank, non-string, or oversized reasons', () => {
      for (const bad of [
        undefined,
        null,
        '',
        '  \t\n  ',
        123,
        'r'.repeat(MAX_AUDIT_REASON_LENGTH + 1),
      ]) {
        expect(auditReasonSchema.safeParse(bad).success).toBe(false);
      }

      const missingReasonPayload = logActionInputSchema.safeParse({
        actorRole: Role.Admin,
        actorId: VALID_ACTOR_UUID,
        actionType: AUDIT_ACTION_TYPES.BillerCatalogChange,
        targetEntity: AUDIT_TARGET_ENTITIES.Biller,
        targetId: VALID_TARGET_UUID,
      });
      expect(missingReasonPayload.success).toBe(false);
    });
  });

  describe('Optional oldValue / newValue snapshot validation & immutability', () => {
    it('accepts omitted, explicit null, empty object, nested JSON-safe values, null-prototype objects, and shared DAG references', () => {
      const sharedNode = { currency: 'EGP', scale: 2 };
      const nullProto = Object.create(null) as Record<string, unknown>;
      nullProto.tag = 'null-proto';

      const parsed = logActionInputSchema.safeParse({
        actorRole: Role.Admin,
        actorId: VALID_ACTOR_UUID,
        actionType: AUDIT_ACTION_TYPES.BillerCatalogChange,
        targetEntity: AUDIT_TARGET_ENTITIES.BillerService,
        targetId: VALID_TARGET_UUID,
        reason: 'Updated service bounds',
        oldValue: null,
        newValue: {
          empty: {},
          minAmount: '5.00',
          maxAmount: '10000.00',
          active: true,
          retries: 3,
          note: null,
          fields: ['meter_number', 'region'],
          firstRef: sharedNode,
          secondRef: sharedNode,
          meta: nullProto,
        },
      });

      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.oldValue).toBeNull();
        expect(parsed.data.newValue).toEqual({
          empty: {},
          minAmount: '5.00',
          maxAmount: '10000.00',
          active: true,
          retries: 3,
          note: null,
          fields: ['meter_number', 'region'],
          firstRef: { currency: 'EGP', scale: 2 },
          secondRef: { currency: 'EGP', scale: 2 },
          meta: { tag: 'null-proto' },
        });
      }
    });

    it('normalizes valid Date values to ISO-8601 UTC strings and omits undefined object properties', () => {
      const occurredAt = new Date('2026-12-15T10:30:00.000Z');
      const result = auditSnapshotSchema.safeParse({
        occurredAt,
        nested: { expiresAt: occurredAt, omittedKey: undefined },
        kept: 'ok',
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data).toEqual({
          occurredAt: '2026-12-15T10:30:00.000Z',
          nested: { expiresAt: '2026-12-15T10:30:00.000Z' },
          kept: 'ok',
        });
        expect('omittedKey' in (result.data.nested as Record<string, unknown>)).toBe(
          false,
        );
      }
    });

    it('defensively deep-clones snapshots so post-parse caller mutations do not affect parsed output', () => {
      const callerNested = { balance: '100.00', tags: ['initial'] };
      const callerNewValue = { nested: callerNested };

      const parsed = logActionInputSchema.parse({
        actorRole: Role.Customer,
        actorId: VALID_ACTOR_UUID,
        actionType: AUDIT_ACTION_TYPES.MoneyMovement,
        targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
        targetId: VALID_TARGET_UUID,
        reason: 'Top-up completed',
        oldValue: { balance: '0.00' },
        newValue: callerNewValue,
      });

      callerNested.balance = '999999.00';
      callerNested.tags.push('tampered');

      expect(parsed.newValue).toEqual({
        nested: { balance: '100.00', tags: ['initial'] },
      });
    });

    it('rejects non-plain top-level snapshot values', () => {
      class CustomEntity {
        value = 1;
      }

      for (const badTopLevel of [
        ['array'],
        'string',
        42,
        true,
        new Date(),
        new Map([['a', 1]]),
        new Set([1]),
        /regex/,
        new CustomEntity(),
      ]) {
        expect(auditSnapshotSchema.safeParse(badTopLevel).success).toBe(false);
      }
    });

    it('rejects non-JSON-safe nested values with exact issue paths', () => {
      class CustomClass {
        x = 1;
      }

      const nanResult = logActionInputSchema.safeParse({
        actorRole: Role.Admin,
        actorId: VALID_ACTOR_UUID,
        actionType: AUDIT_ACTION_TYPES.ConfigChange,
        targetEntity: AUDIT_TARGET_ENTITIES.SystemConfig,
        targetId: null,
        reason: 'Invalid NaN amount',
        newValue: { amount: Number.NaN },
      });
      expect(nanResult.success).toBe(false);
      if (!nanResult.success) {
        expect(nanResult.error.issues[0]?.path).toEqual(['newValue', 'amount']);
      }

      const arrayUndefResult = logActionInputSchema.safeParse({
        actorRole: Role.Admin,
        actorId: VALID_ACTOR_UUID,
        actionType: AUDIT_ACTION_TYPES.ConfigChange,
        targetEntity: AUDIT_TARGET_ENTITIES.SystemConfig,
        targetId: null,
        reason: 'Invalid undefined array item',
        oldValue: { items: ['ok', undefined] },
      });
      expect(arrayUndefResult.success).toBe(false);
      if (!arrayUndefResult.success) {
        expect(arrayUndefResult.error.issues[0]?.path).toEqual([
          'oldValue',
          'items',
          1,
        ]);
      }

      for (const badNested of [
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        new Date('invalid'),
        () => 'fn',
        Symbol('sym'),
        BigInt(10),
        new Map(),
        new Set(),
        /abc/,
        new CustomClass(),
      ]) {
        expect(auditSnapshotSchema.safeParse({ bad: badNested }).success).toBe(
          false,
        );
      }
    });

    it('rejects circular references in objects and arrays without throwing RangeError', () => {
      const circularObj: Record<string, unknown> = { name: 'root' };
      circularObj.self = circularObj;

      const objRes = auditSnapshotSchema.safeParse(circularObj);
      expect(objRes.success).toBe(false);
      if (!objRes.success) {
        expect(objRes.error.issues[0]?.path).toEqual(['self']);
      }

      const circularArr: unknown[] = ['ok'];
      circularArr.push(circularArr);

      const arrRes = auditSnapshotSchema.safeParse({ list: circularArr });
      expect(arrRes.success).toBe(false);
      if (!arrRes.success) {
        expect(arrRes.error.issues[0]?.path).toEqual(['list', 1]);
      }
    });

    it('rejects snapshots nested deeper than MAX_AUDIT_SNAPSHOT_DEPTH', () => {
      const buildNested = (levels: number): Record<string, unknown> => {
        let current: Record<string, unknown> = { leaf: true };
        for (let i = 0; i < levels; i += 1) {
          current = { child: current };
        }
        return current;
      };

      // Top-level object is depth 0; MAX_AUDIT_SNAPSHOT_DEPTH levels of nesting reaches depth MAX_AUDIT_SNAPSHOT_DEPTH
      const atLimit = buildNested(MAX_AUDIT_SNAPSHOT_DEPTH);
      expect(auditSnapshotSchema.safeParse(atLimit).success).toBe(true);

      const overLimit = buildNested(MAX_AUDIT_SNAPSHOT_DEPTH + 1);
      expect(auditSnapshotSchema.safeParse(overLimit).success).toBe(false);

      // Nested array exceeding MAX_AUDIT_SNAPSHOT_DEPTH also rejects cleanly
      let deepArray: unknown = ['leaf'];
      for (let i = 0; i < MAX_AUDIT_SNAPSHOT_DEPTH; i += 1) {
        deepArray = [deepArray];
      }
      expect(auditSnapshotSchema.safeParse({ arr: deepArray }).success).toBe(
        false,
      );

      // Top-level undefined properties are omitted cleanly
      const withTopUndefined = auditSnapshotSchema.parse({
        kept: 'ok',
        dropped: undefined,
      });
      expect(withTopUndefined).toEqual({ kept: 'ok' });
      expect('dropped' in withTopUndefined).toBe(false);
    });
  });

  describe('Strict object keys & TypeScript/Drizzle contract alignment', () => {
    it('rejects unknown/extra keys on both user-actor and System-actor inputs', () => {
      const extraUser = logActionInputSchema.safeParse({
        actorRole: Role.Admin,
        actorId: VALID_ACTOR_UUID,
        actionType: AUDIT_ACTION_TYPES.ConfigChange,
        targetEntity: AUDIT_TARGET_ENTITIES.SystemConfig,
        targetId: null,
        reason: 'Extra field test',
        oldValues: {},
      });
      expect(extraUser.success).toBe(false);

      const extraSystem = logActionInputSchema.safeParse({
        actorRole: AUDIT_ACTOR_ROLES.System,
        actorId: null,
        actionType: AUDIT_ACTION_TYPES.MoneyMovement,
        targetEntity: AUDIT_TARGET_ENTITIES.Payment,
        targetId: VALID_TARGET_UUID,
        reason: 'Extra field test',
        unexpectedField: 'nope',
      });
      expect(extraSystem.success).toBe(false);
    });

    it('exports aligned sub-schemas and types assignable to Drizzle NewAuditLog and DbExecutor', () => {
      const userParsed = userLogActionInputSchema.parse({
        actorRole: Role.Support,
        actorId: VALID_ACTOR_UUID,
        actionType: AUDIT_ACTION_TYPES.RefundApproval,
        targetEntity: AUDIT_TARGET_ENTITIES.RefundRequest,
        targetId: VALID_TARGET_UUID,
        reason: 'Verified biller failure in settlement file',
        oldValue: { status: 'Pending' },
        newValue: { status: 'Approved' },
      });

      const systemParsed = systemLogActionInputSchema.parse({
        actorRole: 'System',
        actionType: AUDIT_ACTION_TYPES.MoneyMovement,
        targetEntity: AUDIT_TARGET_ENTITIES.Payment,
        targetId: VALID_TARGET_UUID,
        reason: 'Callback confirmed settlement',
      });

      // Compile-time contract checks
      const rawInput: LogActionInput = {
        actorRole: Role.Customer,
        actorId: VALID_ACTOR_UUID,
        actionType: AUDIT_ACTION_TYPES.MoneyMovement,
        targetEntity: AUDIT_TARGET_ENTITIES.Wallet,
        targetId: VALID_TARGET_UUID,
        reason: 'Wallet top-up',
      };
      const parsedFromRaw: ParsedLogActionInput =
        logActionInputSchema.parse(rawInput);

      const newRowFromUser: NewAuditLog = userParsed;
      const newRowFromSystem: NewAuditLog = systemParsed;
      const newRowFromUnion: NewAuditLog = parsedFromRaw;
      const snapshotCheck: AuditSnapshot | null = parsedFromRaw.newValue;

      const acceptTx = (tx?: AuditTransaction): AuditTransaction | undefined =>
        tx;
      const mockTx = {} as unknown as DrizzleTx;
      const mockExecutor = {} as unknown as DbExecutor;

      expect(newRowFromUser.actorRole).toBe('Support');
      expect(newRowFromSystem.actorId).toBeNull();
      expect(newRowFromUnion.oldValue).toBeNull();
      expect(snapshotCheck).toBeNull();
      expect(acceptTx(mockTx)).toBe(mockTx);
      expect(acceptTx(mockExecutor)).toBe(mockExecutor);
      expect(auditUserRoleSchema.options).toHaveLength(4);
      expect(auditActorRoleSchema.options).toHaveLength(5);
    });
  });

  describe('Sensitive data redaction in oldValue / newValue', () => {
    it('strips sensitive keys and redacts embedded passwords, hashes, PANs, JWTs, and API/HMAC secrets in both oldValue and newValue', () => {
      const sampleJwt = `${Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url')}.${Buffer.from('{"sub":"u-1","role":"Admin"}').toString('base64url')}.sig123`;
      const argonHash =
        '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$RdescudvJCsgt3ub+b+dWRWJTmaaJObG';
      const bcryptHash =
        '$2b$12$R9h/cIPz0gi.URNNX3kh2OPST9/PgBkqquzi.Ss7KIUgO2t0jWMUW';

      const parsed = logActionInputSchema.parse({
        actorRole: Role.Admin,
        actorId: VALID_ACTOR_UUID,
        actionType: AUDIT_ACTION_TYPES.ConfigChange,
        targetEntity: AUDIT_TARGET_ENTITIES.User,
        targetId: VALID_TARGET_UUID,
        reason: 'Rotated credentials and audited card metadata',
        oldValue: {
          password: 'OldPlainPassword123',
          passwordHash: bcryptHash,
          rawCardNumber: '4111111111111111',
          cardLast4: '1111',
          authHeader: `Bearer ${sampleJwt}`,
          callbackConfig: {
            hmacSecret: 'old-hmac-secret',
            apiKey: 'sk_test_oldkey123456',
            configKey: 'biller.topupnet.callback',
          },
          debugNote: `Previous hash ${argonHash} and card 4532-0151-1283-0366`,
        },
        newValue: {
          password: 'NewPlainPassword123',
          password_hash: argonHash,
          jwtToken: sampleJwt,
          card: {
            number: '5500005555555559',
            cvv: '999',
            last4: '5559',
            brand: 'Mastercard',
          },
          webhook: {
            'x-topupnet-signature': 'sha256=deadbeef1234',
            ELECTROCO_SIGNING_SECRET: 'electroco-secret-v2',
            inlineDetail: `token=${sampleJwt} password=InlinePass1`,
          },
          idempotencyKey: 'idem-20261216-0001',
          requestPayloadHash: 'b'.repeat(64),
          phoneNumber: '+201001234567',
          availableBalance: '647.50',
        },
      });

      expect(parsed.oldValue).toEqual({
        cardLast4: '1111',
        authHeader: `Bearer ${AUDIT_REDACTED_PLACEHOLDER}`,
        callbackConfig: {
          configKey: 'biller.topupnet.callback',
        },
        debugNote: `Previous hash ${AUDIT_REDACTED_PLACEHOLDER} and card ${AUDIT_REDACTED_PLACEHOLDER}`,
      });

      expect(parsed.newValue).toEqual({
        card: {
          last4: '5559',
          brand: 'Mastercard',
        },
        webhook: {
          inlineDetail: `token=${AUDIT_REDACTED_PLACEHOLDER} password=${AUDIT_REDACTED_PLACEHOLDER}`,
        },
        idempotencyKey: 'idem-20261216-0001',
        requestPayloadHash: 'b'.repeat(64),
        phoneNumber: '+201001234567',
        availableBalance: '647.50',
      });
    });

    it('redacts embedded JWTs, inline secrets, Bearer headers, and Luhn-valid PANs inside audit reason while preserving normal text', () => {
      const sampleJwt =
        'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1MSJ9.c2lnbmF0dXJlMTIz';
      const parsed = logActionInputSchema.parse({
        actorRole: AUDIT_ACTOR_ROLES.Support,
        actorId: VALID_ACTOR_UUID,
        actionType: AUDIT_ACTION_TYPES.SupportLookup,
        targetEntity: AUDIT_TARGET_ENTITIES.Payment,
        targetId: VALID_TARGET_UUID,
        reason: `Refund check for Bearer ${sampleJwt} with password=Secret123! api_key=sk_test_secret12345 card 4111111111111111`,
      });

      expect(parsed.reason).not.toContain(sampleJwt);
      expect(parsed.reason).not.toContain('Secret123!');
      expect(parsed.reason).not.toContain('sk_test_secret12345');
      expect(parsed.reason).not.toContain('4111111111111111');
      expect(parsed.reason).toContain(AUDIT_REDACTED_PLACEHOLDER);
      expect(parsed.reason).toContain('Refund check for');
    });
  });
});
