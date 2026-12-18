import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import argon2 from 'argon2';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema/index.js';

interface SeedBillerDefinition {
  readonly code: string;
  readonly name: string;
  readonly category: schema.BillerCategory;
  readonly adapterType: schema.BillerAdapterType;
  readonly endpointUrl: string;
  readonly feeRule: {
    readonly strategyType: 'FIXED' | 'PERCENTAGE' | 'TIERED';
    readonly config: Record<string, unknown>;
  };
  readonly service: {
    readonly serviceName: string;
    readonly requiredFieldsSchema: Record<string, unknown>;
    readonly supportsLiveInquiry: boolean;
    readonly minAmount: string;
    readonly maxAmount: string;
  };
}

interface SeedAccountDefinition {
  readonly fullName: string;
  readonly phoneNumber: string;
  readonly email: string;
  readonly role: schema.UserRole;
  readonly verificationLevel: schema.VerificationLevel;
  readonly initialWalletBalanceEgp: string | null;
}

function buildSeedBillers(
  env: Record<string, string | undefined>,
): readonly SeedBillerDefinition[] {
  return [
    {
      code: 'ELECTROCO',
      name: 'ElectroCo',
      category: 'Electricity',
      adapterType: 'REST_JSON',
      endpointUrl:
        env.ELECTROCO_BASE_URL?.trim() || 'http://mock-billers:4001',
      feeRule: {
        strategyType: 'PERCENTAGE',
        config: { percent: '1.5', minFee: '2.50' },
      },
      service: {
        serviceName: 'Electricity Bill Payment',
        requiredFieldsSchema: {
          meterNumber: {
            type: 'string',
            minLength: 4,
            maxLength: 32,
          },
        },
        supportsLiveInquiry: true,
        minAmount: '5.00',
        maxAmount: '10000.00',
      },
    },
    {
      code: 'AQUACO',
      name: 'AquaCo',
      category: 'Water',
      adapterType: 'SOAP_XML',
      endpointUrl:
        env.AQUACO_BASE_URL?.trim() || 'http://mock-billers:4002/soap',
      feeRule: {
        strategyType: 'FIXED',
        config: { fee: '2.00' },
      },
      service: {
        serviceName: 'Water Utility Bill Payment',
        requiredFieldsSchema: {
          accountNumber: {
            type: 'string',
            minLength: 4,
            maxLength: 32,
          },
        },
        supportsLiveInquiry: true,
        minAmount: '5.00',
        maxAmount: '10000.00',
      },
    },
    {
      code: 'TOPUPNET',
      name: 'TopUpNet',
      category: 'Mobile',
      adapterType: 'ASYNC_REST',
      endpointUrl:
        env.TOPUPNET_BASE_URL?.trim() || 'http://mock-billers:4003',
      feeRule: {
        strategyType: 'TIERED',
        config: {
          tiers: [
            { upTo: '100.00', fee: '1.50' },
            { upTo: '500.00', fee: '3.00' },
            { upTo: null, fee: '5.00' },
          ],
        },
      },
      service: {
        serviceName: 'Mobile Prepaid Recharge',
        requiredFieldsSchema: {
          msisdn: {
            type: 'string',
            minLength: 8,
            maxLength: 16,
          },
        },
        supportsLiveInquiry: false,
        minAmount: '5.00',
        maxAmount: '10000.00',
      },
    },
  ];
}

const DEMO_ACCOUNTS: readonly SeedAccountDefinition[] = [
  {
    fullName: 'PayLink Administrator',
    phoneNumber: '+201000000001',
    email: 'admin@paylink.eg',
    role: 'Admin',
    verificationLevel: 'Verified',
    initialWalletBalanceEgp: null,
  },
  {
    fullName: 'PayLink Support Specialist',
    phoneNumber: '+201000000002',
    email: 'support@paylink.eg',
    role: 'Support',
    verificationLevel: 'Verified',
    initialWalletBalanceEgp: null,
  },
  {
    fullName: 'Basic Demo Customer',
    phoneNumber: '+201000000003',
    email: 'customer.basic@paylink.eg',
    role: 'Customer',
    verificationLevel: 'Basic',
    initialWalletBalanceEgp: '2000.00',
  },
  {
    fullName: 'Verified Demo Customer',
    phoneNumber: '+201000000004',
    email: 'customer.verified@paylink.eg',
    role: 'Customer',
    verificationLevel: 'Verified',
    initialWalletBalanceEgp: '10000.00',
  },
  {
    fullName: 'Authorized PayLink Agent',
    phoneNumber: '+201000000005',
    email: 'agent@paylink.eg',
    role: 'Agent',
    verificationLevel: 'Verified',
    initialWalletBalanceEgp: '15000.00',
  },
];

export async function runSeed(
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  if (!env.DATABASE_URL) {
    try {
      process.loadEnvFile?.();
    } catch {
      // Optional local .env file
    }
  }

  const connectionString = env.DATABASE_URL?.trim();
  if (!connectionString) {
    throw new Error('DATABASE_URL environment variable is required to seed');
  }

  const pool = new pg.Pool({ connectionString });
  const db = drizzle(pool, { schema });

  try {
    await db.transaction(async (tx) => {
      // 1. Platform FEE_INCOME account
      await tx
        .insert(schema.platformAccounts)
        .values({ accountCode: 'FEE_INCOME', currency: 'EGP' })
        .onConflictDoNothing({ target: schema.platformAccounts.accountCode });

      // 2. Mandatory live billers (NetCo remains intentionally optional/unseeded)
      for (const def of buildSeedBillers(env)) {
        const [existingBiller] = await tx
          .select()
          .from(schema.billers)
          .where(eq(schema.billers.name, def.name))
          .limit(1);

        const biller =
          existingBiller ??
          (
            await tx
              .insert(schema.billers)
              .values({
                name: def.name,
                category: def.category,
                isActive: true,
              })
              .onConflictDoNothing({ target: schema.billers.name })
              .returning()
          )[0] ??
          (
            await tx
              .select()
              .from(schema.billers)
              .where(eq(schema.billers.name, def.name))
              .limit(1)
          )[0];

        await tx
          .insert(schema.billerCodes)
          .values({ billerId: biller.billerId, code: def.code })
          .onConflictDoNothing({ target: schema.billerCodes.billerId });

        const [existingService] = await tx
          .select()
          .from(schema.billerServices)
          .where(
            and(
              eq(schema.billerServices.billerId, biller.billerId),
              eq(schema.billerServices.serviceName, def.service.serviceName),
            ),
          )
          .limit(1);

        const service =
          existingService ??
          (
            await tx
              .insert(schema.billerServices)
              .values({
                billerId: biller.billerId,
                serviceName: def.service.serviceName,
                requiredFieldsSchema: def.service.requiredFieldsSchema,
                isActive: true,
              })
              .onConflictDoNothing({
                target: [
                  schema.billerServices.billerId,
                  schema.billerServices.serviceName,
                ],
              })
              .returning()
          )[0] ??
          (
            await tx
              .select()
              .from(schema.billerServices)
              .where(
                and(
                  eq(schema.billerServices.billerId, biller.billerId),
                  eq(schema.billerServices.serviceName, def.service.serviceName),
                ),
              )
              .limit(1)
          )[0];

        await tx
          .insert(schema.billerServiceLimits)
          .values({
            serviceId: service.serviceId,
            minAmount: def.service.minAmount,
            maxAmount: def.service.maxAmount,
            supportsLiveInquiry: def.service.supportsLiveInquiry,
          })
          .onConflictDoNothing({ target: schema.billerServiceLimits.serviceId });

        await tx
          .insert(schema.billerAdapters)
          .values({
            billerId: biller.billerId,
            adapterType: def.adapterType,
            endpointUrl: def.endpointUrl,
            isActive: true,
          })
          .onConflictDoNothing({ target: schema.billerAdapters.billerId });

        await tx
          .insert(schema.billerFeeRules)
          .values({
            billerId: biller.billerId,
            strategyType: def.feeRule.strategyType,
            config: def.feeRule.config,
          })
          .onConflictDoNothing({ target: schema.billerFeeRules.billerId });
      }

      // 3. Demo/development accounts (disabled in production unless ALLOW_DEMO_SEED=true)
      const allowDemoSeed =
        env.NODE_ENV !== 'production' || env.ALLOW_DEMO_SEED === 'true';

      if (allowDemoSeed) {
        const rawPassword = env.SEED_DEMO_PASSWORD?.trim() || 'PayLink@2026!';
        const passwordHash = await argon2.hash(rawPassword);

        for (const account of DEMO_ACCOUNTS) {
          const [existingUser] = await tx
            .select()
            .from(schema.users)
            .where(sql`lower(${schema.users.email}) = lower(${account.email})`)
            .limit(1);

          const user =
            existingUser ??
            (
              await tx
                .insert(schema.users)
                .values({
                  fullName: account.fullName,
                  phoneNumber: account.phoneNumber,
                  email: account.email,
                  passwordHash,
                  role: account.role,
                  verificationLevel: account.verificationLevel,
                  isBlocked: false,
                  blockedUntil: null,
                })
                .onConflictDoNothing()
                .returning()
            )[0] ??
            (
              await tx
                .select()
                .from(schema.users)
                .where(
                  sql`lower(${schema.users.email}) = lower(${account.email})`,
                )
                .limit(1)
            )[0];

          const [existingWallet] = await tx
            .select()
            .from(schema.wallets)
            .where(eq(schema.wallets.userId, user.userId))
            .limit(1);

          const wallet =
            existingWallet ??
            (
              await tx
                .insert(schema.wallets)
                .values({
                  userId: user.userId,
                  currency: 'EGP',
                  availableBalance: '0.00',
                  heldBalance: '0.00',
                })
                .onConflictDoNothing({ target: schema.wallets.userId })
                .returning()
            )[0] ??
            (
              await tx
                .select()
                .from(schema.wallets)
                .where(eq(schema.wallets.userId, user.userId))
                .limit(1)
            )[0];

          if (account.initialWalletBalanceEgp !== null) {
            const [existingLedger] = await tx
              .select({ entryId: schema.ledgerEntries.entryId })
              .from(schema.ledgerEntries)
              .where(eq(schema.ledgerEntries.walletId, wallet.walletId))
              .limit(1);

            if (!existingLedger) {
              const topupId = randomUUID();
              const referenceCode = `SEED-${account.role.toUpperCase()}-${wallet.walletId.slice(0, 8).toUpperCase()}`;

              await tx.insert(schema.walletTopups).values({
                topupId,
                walletId: wallet.walletId,
                sourceType: 'SimulatedCard',
                amount: account.initialWalletBalanceEgp,
                status: 'Completed',
                externalReference: referenceCode,
              });

              await tx.insert(schema.ledgerEntries).values({
                walletId: wallet.walletId,
                triggerId: topupId,
                entryType: 'TopUp',
                amount: account.initialWalletBalanceEgp,
                referenceCode,
              });

              await tx
                .update(schema.wallets)
                .set({
                  availableBalance: account.initialWalletBalanceEgp,
                  updatedAt: new Date(),
                })
                .where(eq(schema.wallets.walletId, wallet.walletId));

              await tx.insert(schema.auditLogs).values({
                actorRole: 'System',
                actorId: null,
                actionType: 'MoneyMovement',
                targetEntity: 'wallet_topup',
                targetId: topupId,
                reason: `Initial demo seed balance for ${account.email}`,
                oldValue: { availableBalance: '0.00' },
                newValue: {
                  availableBalance: account.initialWalletBalanceEgp,
                  referenceCode,
                },
              });
            }
          }
        }
      }
    });
  } finally {
    await pool.end();
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  runSeed()
    .then(() => {
      console.log('[PayLink Seed] Seed data synchronized idempotently.');
    })
    .catch((error) => {
      console.error('[PayLink Seed] Seed failed:', error);
      process.exitCode = 1;
    });
}
