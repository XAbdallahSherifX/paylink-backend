# ADR-003: Data Ownership — Single PostgreSQL Instance with Module-Owned Tables

- **Status:** Accepted
- **Date:** 2026-12-18
- **Decision Makers:** PayLink Backend Engineering Team

## Context
PayLink manages 20 relational tables covering users, wallets, append-only ledgers, platform fee income, biller catalogs, fee rules, promotions, payments, biller attempts, refund requests, notifications, settlement files, reconciliation items, and immutable audit logs. Cross-cutting financial guarantees require strict referential integrity, exact `NUMERIC(19, 2)` money storage, row-level wallet/payment locking, and database-enforced immutability triggers (`0001_append_only_triggers.sql`).

## Options Considered

### Option A: Single PostgreSQL 16 Database with Strict Module Table & Repository Ownership (Selected)
One PostgreSQL database managed via Drizzle ORM (`src/database/schema/`), where every table has **exactly one owning module** and only that module's Repository is permitted to write to it. Cross-module reads go through exported read services/repositories (e.g., `PaymentRepository.findByBillerAndCairoDate` for Reconciliation).

### Option B: Database-per-Module (Physical Split)
Separate PostgreSQL instances or schemas per module with no cross-module foreign keys and asynchronous data replication.

### Option C: Shared Global Data Access Layer
Any service may directly run ad-hoc Drizzle queries against any table in the database.

## Module Data Ownership Matrix

| Owning Module | Owned Tables (Write Owner) | Key Integrity Guarantees |
| --- | --- | --- |
| `accounts-wallet` | `users`, `wallets`, `ledger_entries`, `wallet_topups`, `platform_accounts`, `platform_ledger_entries` | Append-only DB triggers on `ledger_entries` & `platform_ledger_entries`; `SELECT ... FOR UPDATE` on `wallets`; case-insensitive unique email |
| `biller-catalog` | `billers`, `biller_services`, `biller_codes`, `biller_service_limits` | Soft-disable (`is_active`), unique biller/service names, required input schema validation |
| `fees-commissions` | `biller_fee_rules`, `promotions` | Validated `FIXED`/`PERCENTAGE`/`TIERED` JSON config; date-windowed promotions |
| `biller-integration` | `biller_adapters` | Isolated endpoint & adapter type metadata per biller |
| `payment-processing` | `payments`, `payment_attempts`, `refund_requests` | Unique `idempotency_key` & `payment_reference`; optimistic `version` + `FOR UPDATE`; unique active refund per payment |
| `notifications` | `notifications` | `UNIQUE(payment_reference, channel, outcome)` for Kafka idempotency; `CHECK(retry_count BETWEEN 0 AND 3)` |
| `reconciliation` | `settlement_files`, `reconciliation_items` | `UNIQUE(biller_id, settlement_date)`; `UNIQUE(payment_id)` preventing double reconciliation |
| `audit` | `audit_logs` | Append-only DB trigger blocking `UPDATE`/`DELETE`; automated secret/PAN redaction |

## Trade-Off Comparison

| Dimension | Option A: Single DB + Module Ownership | Option B: Database-per-Module | Option C: Shared Ad-Hoc Queries |
| --- | --- | --- | --- |
| **Atomic Money + Audit Commits** | Native ACID transaction across `payments`, `ledger_entries`, `audit_logs` | Requires distributed outbox + eventual consistency for audit | Native ACID, but high coupling |
| **Referential Integrity** | Enforced via real SQL Foreign Keys (`payment_id`, `biller_id`, `wallet_id`) | Lost at DB level; relies on app checks | Enforced, but schema changes ripple everywhere |
| **Future Split Readiness** | High — zero cross-module writes make extracting `notifications` or `reconciliation` trivial | Already split, but high operational cost today | Very low ("big ball of mud") |

## Decision
We adopt **Option A**. Every write passes exclusively through the owning module's repository/service, while PostgreSQL enforces `DECIMAL(19, 2)` checks, uniqueness constraints, and append-only triggers (`0001_append_only_triggers.sql`) at the storage layer.

## Consequences
- **Positive:** Zero balance drift, atomic audit trail on 100% of money movements, and single-command migration lifecycle (`db-migrate` container in `docker-compose.yml`).
- **Negative:** Discipline (code review + repository conventions) is required to prevent cross-module write shortcuts; Drizzle migration journal timestamps must remain monotonically ordered (enforced automatically by `migration-journal.spec.ts`).
