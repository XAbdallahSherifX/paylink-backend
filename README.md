# PayLink Backend

PayLink is an Egyptian digital wallet and bill-payment platform operating in EGP (`DECIMAL(19,2)`, `ROUND_HALF_UP`), built as a NestJS 12 ESM modular monolith backed by PostgreSQL 16 (Drizzle ORM) and Apache Kafka (KRaft).

## Architecture Overview

| Module | Responsibilities |
| --- | --- |
| `auth` | JWT authentication (`@nestjs/authentication`), RBAC policies (`@nestjs/authorization`), live actor status lookup |
| `accounts-wallet` | Customer/Agent registration, verification tiers, Support block/unblock, append-only ledger balances & transaction history, simulated card & agent cash top-ups |
| `biller-catalog` | Public Customer/Agent catalog (`GET /billers`), Admin full catalog (`GET /admin/billers`), biller/service management |
| `fees-commissions` | Dynamic `FIXED` / `PERCENTAGE` / `TIERED` fee rules, promotions, configurable `AGENT_COMMISSION_RATE` (default `0.40`) |
| `fraud-checks` | Chain of Responsibility (`BlockedAccountRule -> VelocityRule -> SingleLimitRule -> DailyLimitRule`) using `Africa/Cairo` calendar days |
| `biller-integration` | Isolated biller adapters (`ElectroCo` REST/JSON v2, `AquaCo` SOAP/XML, `TopUpNet` async REST + HMAC callbacks), `10s` per-biller timeout, `1/5/15m` ReQuery worker |
| `payment-processing` | Idempotent bill inquiry & payment preparation, atomic wallet holds, payment state machine, FR-27 refund requests & Support review, Admin daily reports |
| `notifications` | Kafka event consumer (`payment.completed`, `payment.failed`), independent SMS & Push channels, `1/5/15m` retry cron up to 3 retries |
| `reconciliation` | Nightly filesystem/manual Support settlement upload (`POST /reconciliation/upload`), transactional CSV/JSON matching, discrepancy & Unknown resolution events |
| `audit` | Immutable append-only `audit_logs` with automated redaction of secrets/PAN/CVV tokens |
| `swagger` | Official `@nestjs/swagger` OpenAPI UI (`GET /api/docs`), JSON (`GET /api/docs-json`), and YAML (`GET /api/docs-yaml`) with Zod Standard Schema extraction |

## Quick Start with Docker Compose

1. Copy `.env.example` to `.env` and replace secrets (especially `JWT_SECRET` for non-local environments):
   ```bash
   cp .env.example .env
   ```
2. Start PostgreSQL, run migrations (`db-migrate`), start Kafka KRaft (`kafka` + `kafka-init`), start `mock-billers`, and boot `app`:
   ```bash
   docker compose up --build
   ```
3. Seed initial platform account, billers (`ElectroCo`, `AquaCo`, `TopUpNet`), and optional demo users (idempotent):
   ```bash
   docker compose exec app npm run db:seed
   ```
4. Verify service endpoints:
   - Health check: `GET http://localhost:3000/health`
   - Interactive Swagger UI (`@nestjs/swagger`): `GET http://localhost:3000/api/docs`
   - OpenAPI JSON spec: `GET http://localhost:3000/api/docs-json`
   - OpenAPI YAML spec: `GET http://localhost:3000/api/docs-yaml`

> **Default demo seed credentials** (only created when `NODE_ENV !== 'production'` or `ALLOW_DEMO_SEED=true`; password `SEED_DEMO_PASSWORD`, default `PayLink@2026!`):
> `admin@paylink.eg`, `support@paylink.eg`, `customer.basic@paylink.eg`, `customer.verified@paylink.eg`, `agent@paylink.eg`.

## Local Development

```bash
npm ci
cp .env.example .env
npm run build
npm run db:migrate:prod   # applies drizzle/ SQL migrations using production deps
npm run db:seed           # idempotent seed of FEE_INCOME, billers, and demo accounts
npm run start:dev
```

## Verification Commands

```bash
npm run lint                                        # oxlint --type-aware (0 warnings/errors)
npm run build                                       # NestJS build -> dist/
npx tsc -p mock-billers/tsconfig.json --noEmit      # Type-check mock biller servers
npm run test                                        # Vitest unit test suites
npm run test:e2e                                    # Vitest E2E suites (requires PostgreSQL for test/*.e2e-spec.ts)
```

## Database Migration Governance Notice

- Historical migrations `0000`–`0006` in `drizzle/meta/_journal.json` must never be edited.
- Entry `0005_notifications_delivery_tracking` carries historical timestamp `1797635600000` (`2026-12-18T23:13:20.000Z` / `2026-12-19 01:13:20 Africa/Cairo`).
- New Drizzle migrations (`0007+`) must only be generated once the real system UTC clock satisfies `Date.now() > 1797635600000`, enforced automatically by `src/database/__tests__/migration-journal.spec.ts`.
