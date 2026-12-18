# ADR-001: Architecture Style — Modular Monolith with Async Broker Offload

- **Status:** Accepted
- **Date:** 2026-12-18
- **Decision Makers:** PayLink Backend Engineering Team

## Context
PayLink processes EGP digital wallet transactions and utility bill payments under strict financial invariants: zero negative balances under concurrent load (Hard Case 4), atomic ledger + audit log commits (FR-5, FR-25), ≥ 100 payments/second throughput, per-biller fault isolation (FR-15), and rapid absorption of external biller API changes (ElectroCo v2, Hard Case 8). The platform is built by a 4-engineer team on a tight delivery timeline with Docker Compose as the local runtime.

## Options Considered

### Option A: Modular Monolith + Async Broker for Side Effects (Selected)
A single NestJS 12 deployable divided into 9 strictly encapsulated domain modules (`auth`, `accounts-wallet`, `biller-catalog`, `fees-commissions`, `fraud-checks`, `biller-integration`, `payment-processing`, `notifications`, `reconciliation`, plus `audit`), sharing one PostgreSQL 16 instance for ACID financial transactions while offloading notification fan-out onto Apache Kafka (KRaft).

### Option B: Fine-Grained Microservices
Separate deployable services and databases for Accounts/Wallet, Payments, Biller Integration, Fees, Fraud, Notifications, and Reconciliation communicating over HTTP/gRPC and Saga orchestrators.

### Option C: Classic Unstructured 3-Tier Layered Monolith
Single global `controllers/`, `services/`, and `repositories/` folders with unrestricted cross-table queries and synchronous inline SMS/Push delivery.

## Trade-Off Comparison

| Dimension | Option A: Modular Monolith + Kafka | Option B: Microservices | Option C: Layered Monolith |
| --- | --- | --- | --- |
| **ACID Financial Correctness** | Single DB `SELECT ... FOR UPDATE` + atomic ledger & audit commit | Requires distributed 2PC or complex Sagas with compensation bugs | Single DB ACID, but weak domain invariants |
| **Latency & Throughput (≥ 100 TPS)** | Zero inter-module network hops on hot payment path; Kafka absorbs slow SMS/Push | Extra network serialization per hop (Fraud, Fees, Wallet, Audit) hurts p99 latency | Synchronous SMS/Push blocks payment threads |
| **Modifiability (ElectroCo v2)** | Strict module boundaries + `IBillerAdapter` isolate biller changes to 1 folder | Strong isolation, but high cross-repo/contract-versioning overhead | High risk of biller DTOs leaking across layers |
| **Operational Complexity** | One app container + Postgres + Kafka + mock billers in `docker-compose.yml` | 8+ containers, service discovery, distributed tracing, separate DB migrations | Minimal, but unmaintainable at scale |
| **Team Velocity (4 engineers)** | High — clean per-member module ownership without distributed-systems tax | Low — heavy boilerplate and integration debugging | Medium initially, degrades rapidly due to merge conflicts |

## Decision
We adopt **Option A: Modular Monolith with Async Broker Offload**. Core financial transitions (`Payment + Wallet Hold + LedgerEntry + AuditLog`) execute inside a single PostgreSQL ACID transaction with zero network hops, while slow/unreliable external side effects (`Notifications`) are decoupled through Apache Kafka (KRaft) and `Reconciliation` resolves `Unknown` payments via domain events (`RECONCILIATION_EVENTS`).

## Consequences
- **Positive:** Guarantees atomic money-movement + audit logging (FR-25) and linearizable concurrency locks (Hard Case 4) without distributed-transaction overhead; clean extraction path to standalone services because module boundaries are already enforced via ports/events.
- **Negative:** All synchronous modules share a single Node.js process and vertical scaling boundary (mitigated by stateless horizontal replicas behind a load balancer and Kafka consumer groups).
