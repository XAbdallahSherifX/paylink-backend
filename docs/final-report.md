# PayLink Backend — Final Engineering Report

**Project:** PayLink — Egyptian EGP Digital Wallet & Utility Bill-Payment Platform  
**Stack:** NestJS 12 (ESM, TypeScript 6), PostgreSQL 16 (Drizzle ORM), Apache Kafka 3.9.0 (KRaft), Zod v4 Standard Schema, `@nestjs/swagger`, Vitest 4, Docker Compose  
**Date:** December 18, 2026

---

## 1. Executive Summary

PayLink is an EGP bill-payment and digital wallet backend built as a **Modular Monolith with Asynchronous Broker Offload** (ADR-001). It implements all 19 Must, 7 Should, and 2 Could functional requirements (FR-1 through FR-28) across 10 encapsulated NestJS modules, 20 relational tables with database-enforced append-only ledger/audit triggers, 36 Swagger-documented REST endpoints, and 8 automated mandatory Hard Case E2E tests.

Key release-gate results:
- **Unit & Integration Suite:** **1,073 / 1,073 tests passed** across 67 test files.
- **Line Coverage:** **84.04% overall** (86%–100% across all core domain-logic services, exceeding the ≥ 70% release gate).
- **Mandatory Hard Cases (1–8):** **8 / 8 automated E2E suites passed** locally and wired into GitHub Actions CI.
- **Static Quality:** `oxlint --type-aware` reports **0 warnings and 0 errors** across 258+ TypeScript files; `npm run build` passes cleanly.

---

## 2. Architecture Overview

PayLink balances strict ACID financial correctness (zero negative balances, exact `DECIMAL(19, 2)` EGP accounting, atomic audit logging) with external fault isolation and operational simplicity.

```mermaid
flowchart LR
  Client["Mobile App / Agent Terminal / Support / Admin"] -->|REST + JWT| API["PayLink NestJS 12 API"]
  subgraph Core["Modular Monolith (Single Process)"]
    Auth["Auth & RBAC"]
    Wallet["Accounts & Wallet"]
    Catalog["Biller Catalog & Fees"]
    Fraud["Fraud Checks Chain"]
    Pay["Payment Processing & State Machine"]
    Biller["Biller Integration Adapters & ReQuery"]
    Recon["Reconciliation & Nightly Cron"]
    Audit["Immutable Audit"]
  end
  API --> Core
  Core -->|ACID + FOR UPDATE| PG[("PostgreSQL 16 (20 Tables)")]
  Pay -->|Post-commit Events| Kafka[("Apache Kafka KRaft")]
  Kafka -->|payment.completed / failed| Notif["Notifications Consumer & Retry Cron"]
  Recon -->|RECONCILIATION_EVENTS| Pay
  Biller -->|Isolated 10s HTTP| Mock["ElectroCo v2 / AquaCo SOAP / TopUpNet Async"]
  Mock -->|HMAC Callback| Biller
```

### Architecture Decisions Summary
Full trade-off analyses are maintained in [docs/adr/](file:///e:/FCAI_work/Adv%20software%20engineering/A1/docs/adr/):
1. **[ADR-001: Architecture Style](file:///e:/FCAI_work/Adv%20software%20engineering/A1/docs/adr/ADR-001-architecture-style.md)** — Chose **Modular Monolith + Kafka offload** over Microservices (eliminates distributed Saga complexity on hot wallet holds while keeping clean extraction seams) and over an unstructured Layered Monolith.
2. **[ADR-002: Module Communication](file:///e:/FCAI_work/Adv%20software%20engineering/A1/docs/adr/ADR-002-module-communication.md)** — Chose **Hybrid Communication**: direct NestJS DI inside shared `DrizzleTx` for atomic financial steps, **Apache Kafka (KRaft)** in `docker-compose.yml` for decoupled `Notifications` (`payment.completed`, `payment.failed`), and typed `RECONCILIATION_EVENTS` for `Reconciliation -> PaymentProcessing` resolution.
3. **[ADR-003: Data Ownership](file:///e:/FCAI_work/Adv%20software%20engineering/A1/docs/adr/ADR-003-data-ownership.md)** — Chose a **single PostgreSQL 16 instance with strict per-module table write ownership** (20 tables mapped cleanly to 8 owning modules), preserving SQL foreign keys and append-only immutability triggers (`0001_append_only_triggers.sql`).
4. **[Quality Attributes Analysis](file:///e:/FCAI_work/Adv%20software%20engineering/A1/docs/adr/quality-attributes-analysis.md)** — Evaluates Performance (≥ 100 TPS via zero internal network hops + Kafka offload + localized wallet row locks), Availability (per-biller 10s timeouts, 1/5/15m ReQuery, independent SMS/Push retries), and Modifiability (ElectroCo API v2 isolated to `biller-integration/` + config).

---

## 3. Design Pattern Catalogue

Full refactoring notes (problem, code before, AI prompt/answer, critique, and final code) are documented in [docs/design-patterns.md](file:///e:/FCAI_work/Adv%20software%20engineering/A1/docs/design-patterns.md).

| Pattern | Module / Folder | Role in PayLink |
| --- | --- | --- |
| **Adapter + Factory** | `src/modules/biller-integration/` | Unifies ElectroCo v2 (JSON + piaster scaling + signing), AquaCo (SOAP XML), and TopUpNet (Async REST + HMAC) behind `IBillerAdapter`; enables Hard Case 8 zero-core-change biller onboarding. |
| **Strategy** | `src/modules/fees-commissions/` | Switches between runtime-editable `FixedFeeStrategy`, `PercentageFeeStrategy` (min floor + `ROUND_HALF_UP`), and `TieredFeeStrategy` using `decimal.js`. |
| **Chain of Responsibility** | `src/modules/fraud-checks/` | Runs short-circuiting `BlockedAccountRule -> VelocityRule -> SingleLimitRule -> DailyLimitRule` with `Africa/Cairo` calendar dates before placing holds. |
| **State (State Machine)** | `src/modules/payment-processing/state-machine/` | Enforces the 8-state payment transition graph and guards terminal states (`Completed`, `Rejected`, `Refunded`) from illegal or late transitions. |
| **Command** | `src/modules/biller-integration/commands/` | Encapsulates scheduled 1/5/15-minute `RequeryPaymentCommand` executions (`max 3 attempts`) for `Unknown` payments with zero false auto-refunds. |

---

## 4. Test & Coverage Results

### 4.1 Unit & Integration Coverage (`npm run test:cov` — V8 Engine)
- **Test Files:** `67 passed (67)`
- **Total Tests:** `1,073 passed (1,073)`
- **Overall Coverage:** **84.03% Statements | 71.28% Branches | 85.52% Functions | 84.04% Lines**

| Domain Component | Statements | Branches | Functions | Lines |
| --- | ---: | ---: | ---: | ---: |
| `fees-commissions/strategies` | 100.00% | 100.00% | 100.00% | **100.00%** |
| `accounts-wallet/services` | 94.52% | 84.40% | 98.14% | **94.67%** |
| `biller-integration/services` | 93.75% | 79.48% | 87.50% | **93.61%** |
| `fraud-checks/rules` | 91.89% | 75.86% | 100.00% | **91.58%** |
| `payment-processing/state-machine` | 87.50% | 83.33% | 100.00% | **87.50%** |
| `reconciliation/services` | 87.38% | 62.58% | 95.45% | **87.33%** |
| `payment-processing/services` | 86.55% | 71.76% | 96.25% | **86.79%** |
| `biller-integration/commands` | 86.47% | 74.59% | 95.00% | **86.74%** |
| **All Files (Aggregate)** | **84.03%** | **71.28%** | **85.52%** | **84.04%** |

*(Lower coverage files are Drizzle SQL repository wrappers tested against live PostgreSQL via `test/database.e2e-spec.ts`.)*

### 4.2 Mandatory Hard Cases E2E Suite (`test/hard-cases/`)
All 8 mandatory hard cases pass in **14.8 seconds** via `npx vitest run --config ./vitest.config.e2e.ts test/hard-cases/`:

1. **Hard Case 1 (`idempotency.e2e-spec.ts`)** — Duplicate `idempotencyKey` executes once; single wallet debit (`647.50` available), single biller call, single event.
2. **Hard Case 2 (`timeout.e2e-spec.ts`)** — Live ElectroCo timeout transitions `SentToBiller -> Unknown`, locks `352.50` EGP in `heldBalance`, schedules retry, zero auto-refund.
3. **Hard Case 3 (`biller-refusal.e2e-spec.ts`)** — AquaCo SOAP refusal transitions `Failed -> Refunded`, releases hold (`1000.00` available), logs raw code in `PaymentAttempt`, emits customer-safe failure event.
4. **Hard Case 4 (`concurrency.e2e-spec.ts`)** — Two concurrent `352.50` EGP payments on `400.00` EGP wallet serialize cleanly: 1 `Completed` (`47.50` available), 1 `Rejected`, never negative.
5. **Hard Case 5 (`sms-outage.e2e-spec.ts`)** — SMS gateway outage leaves Push `Delivered` independently; SMS retries 3 times before terminal `Undelivered`.
6. **Hard Case 6 (`duplicate-callback.e2e-spec.ts`)** — Unsigned TopUpNet webhook rejected (`401`); concurrent and sequential signed duplicates return `200 OK` (`Processed` once, `DuplicateIgnored` thereafter) with single charge and commission.
7. **Hard Case 7 (`reconciliation-mismatch.e2e-spec.ts`)** — Failed payment listed in settlement file is flagged `StatusMismatch` / `SettledButFailedInPayLink` for Support (`403` for Customer) with zero state or balance mutation.
8. **Hard Case 8 (`extensibility.e2e-spec.ts`)** — New `GasCoAdapter` registered via `BillerAdapterFactory.registerBillerCodeCreator` + config runs live inquiry (`200`) and payment (`201`) with zero core module modifications; verifies `/api/docs-json` exposes ≥ 20 operations (36 total).

---

## 5. CI/CD Pipeline & Deployment Summary

The GitHub Actions pipeline ([.github/workflows/ci.yml](file:///e:/FCAI_work/Adv%20software%20engineering/A1/.github/workflows/ci.yml)) automates quality gates and local deployment:
- **Every Push & Pull Request:**
  1. `npm ci` (reproducible dependency installation on Node.js 26)
  2. `npm run lint` (`oxlint --type-aware src/ test/`)
  3. `npm run build` (`nest build` + mock-biller TypeScript verification)
  4. `npm run test:cov` (unit/integration tests + V8 coverage artifact & summary)
  5. `npx vitest run --config ./vitest.config.e2e.ts test/hard-cases/` (all 8 mandatory hard cases)
  6. Docker image builds for both `paylink-app` (`Dockerfile`) and `paylink-mock-billers` (`mock-billers/Dockerfile`)
- **On `main` / `master`:**
  - Deploys the full stack (`postgres`, `db-migrate`, `kafka`, `kafka-init`, `mock-billers`, `app`) via Docker Compose on a self-hosted runner (or local team host), waits for healthy `/health` (`200 OK`, `database: "up"`) and `/api/docs-json`, and tags the previously running image (`paylink-app:previous`) for deterministic rollback (see [docs/deployment-and-rollback.md](file:///e:/FCAI_work/Adv%20software%20engineering/A1/docs/deployment-and-rollback.md) and [docs/deployment-comparison.md](file:///e:/FCAI_work/Adv%20software%20engineering/A1/docs/deployment-comparison.md)).

---

## 6. Lessons Learned About AI-Assisted Engineering

### Quantitative Breakdown from Prompt Log & Refactoring Reviews
Across our **8 structured team prompts** in [docs/prompt-log.md](file:///e:/FCAI_work/Adv%20software%20engineering/A1/docs/prompt-log.md) plus **5 design-pattern refactoring prompts** in [docs/design-patterns.md](file:///e:/FCAI_work/Adv%20software%20engineering/A1/docs/design-patterns.md) (**13 total evaluated AI sessions**):

| Verdict | Prompt Log (n = 8) | Pattern Refactorings (n = 5) | Combined Total (n = 13) | Share |
| --- | ---: | ---: | ---: | ---: |
| **Accepted as-is** | 4 | 0 | 4 | **30.8%** |
| **Fixed / Hardened after critique** | 3 | 5 | 8 | **61.5%** |
| **Rejected outright & redesigned** | 1 | 0 | 1 | **7.7%** |

### Where AI Helped Most
1. **Boilerplate & Schema Acceleration:** Rapidly scaffolded Drizzle schemas, 16 repository classes, Zod v4 Standard Schema validators, Swagger decorators across 12 controllers, and Mermaid UML diagrams (cutting initial setup time significantly).
2. **TDD Test Generation:** Generated comprehensive unit and E2E test matrices (e.g., all 12 FR-26 reconciliation scenarios and 30 Zod boundary cases) once domain invariants were stated explicitly in prompts.
3. **Cross-File Consistency:** Quickly diagnosed subtle TypeScript discriminated-union mismatches (`AuditService.logAction`) and missing Drizzle migration snapshots (`0005` vs `0006`).

### Where AI Failed or Introduced Risk (Requiring Human Engineering Review)
1. **Financial Precision Drift:** Repeatedly defaulted to JavaScript `number` / `parseFloat` / `.toFixed(2)` for fees and ElectroCo v2 piaster scaling instead of exact `decimal.js` `ROUND_HALF_UP` arithmetic.
2. **Unsafe Failure Semantics:** Suggested auto-refunding `Unknown` payments on `NotFound` during live re-queries and adding a boolean `forceAllowRefund` bypass to `PaymentStateMachine`—both of which would cause financial loss in production.
3. **Timezone & Concurrency Blind Spots:** Defaulted to UTC dates (`toISOString().slice(0, 10)`) instead of `Africa/Cairo` business days, used in-memory `Map` rate limiters instead of DB-backed velocity queries, and shared global HTTP clients across billers.
4. **Over-Engineering on Data Models:** Initial ERD generation invented unneeded config tables, split block flags, and put platform payment limits onto biller services (rejected outright on 11/25/2026 and simplified).

### Core Takeaway
AI is a high-leverage **implementation accelerator**, not an autonomous fintech architect. Every financial invariant—decimal arithmetic, locking, timezone cut-offs, state-machine guards, and failure recovery—required human specification, adversarial critique, and automated Hard Case E2E verification.
