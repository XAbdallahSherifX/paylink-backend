# ADR-002: Inter-Module Communication — Hybrid DI, Event Bus & Apache Kafka

- **Status:** Accepted
- **Date:** 2026-12-18
- **Decision Makers:** PayLink Backend Engineering Team

## Context
PayLink's modules have three fundamentally different interaction profiles:
1. **Hot-path synchronous financial steps** (Fraud checks, Fee calculation, Wallet holds, Audit logging) that must succeed or roll back atomically inside the caller's PostgreSQL transaction.
2. **Post-commit decoupled side effects** (`Notifications` for SMS/Push delivery and 3x retries) that must *never* block payment throughput or fail a committed payment during an SMS gateway outage (Hard Case 5, FR-22, FR-23).
3. **Batch/asynchronous state resolution** (`Reconciliation` resolving `Unknown` payments after nightly settlement file ingestion) that must reuse `PaymentsService`'s row-locked finalization logic without creating circular module dependencies (FR-26, Hard Case 7).

## Options Considered

### Option A: Hybrid Communication — Direct DI + `EventEmitter2` + Apache Kafka (KRaft) (Selected)
- **Synchronous transactional calls** via NestJS DI and explicit ports (`WalletsService`, `FraudChecksService`, `FeesService`, `AuditService`, `IPaymentFinalizationPort`).
- **Notifications evolved over Apache Kafka (KRaft)** running in `docker-compose.yml`: `PaymentProcessingModule` publishes `PAYMENT_EVENTS.COMPLETED` (`payment.completed`) and `PAYMENT_EVENTS.FAILED` (`payment.failed`) **strictly after transaction commit** via `PaymentEventPublisher`. `NotificationsModule` consumes from Kafka (`paylink-notifications-consumer` group) and dispatches SMS/Push independently with idempotent deduplication (`UNIQUE(payment_reference, channel, outcome)`).
- **Reconciliation evolved over the in-process Domain Event Bus (`RECONCILIATION_EVENTS`)**: `ReconciliationService` persists `SettlementFile` + `ReconciliationItem[]`, then emits `reconciliation.payment_confirmed`, `reconciliation.payment_missing`, and `reconciliation.discrepancy_detected`. `ReconciliationEventsListener` in `PaymentProcessingModule` resolves `Unknown` payments cleanly while ignoring `DISCREPANCY_DETECTED` (Hard Case 7).

### Option B: Pure Synchronous Direct Calls Everywhere
`PaymentsService` directly invokes `NotificationsService.sendSms()` and `ReconciliationService` directly mutates wallet ledgers.

### Option C: Pure Event-Driven Choreography for All Modules
Every step (`Initiated -> FraudChecked -> FeeCalculated -> FundsHeld -> SentToBiller`) exchanges messages over Kafka topics.

## Trade-Off Comparison

| Dimension | Option A: Hybrid (DI + Event Bus + Kafka) | Option B: Pure Synchronous DI | Option C: Pure Kafka Choreography |
| --- | --- | --- | --- |
| **Fault Isolation (Hard Case 5)** | SMS/Kafka outage never rolls back or slows `POST /payments` | SMS latency/outage directly stalls or fails `POST /payments` | Full decoupling, but complex failure compensation |
| **Circular Dependencies** | Eliminated via `RECONCILIATION_EVENTS` & `IPaymentFinalizationPort` | High risk of cycles (`Reconciliation <-> Payments <-> BillerIntegration`) | Eliminated |
| **Transaction Atomicity** | Synchronous core shares `DrizzleTx`; events fire strictly post-commit | Easy, except slow external I/O holds DB locks open | Impossible to share single DB transaction across steps |
| **Docker Compose Runtime** | Real `apache/kafka:3.9.0` KRaft + auto `kafka-init` topic creation in `docker-compose.yml` | No broker needed, but violates FR-22/QA2 | Heavy topic sprawl (15+ topics) and eventual consistency UX |

## Decision
We adopt **Option A**. Notifications run over real **Apache Kafka 3.9.0 (KRaft)** in [docker-compose.yml](file:///e:/FCAI_work/Adv%20software%20engineering/A1/docker-compose.yml) (topics `payment.completed` and `payment.failed`, 3 partitions each), and Reconciliation communicates with Payment Processing strictly via typed `RECONCILIATION_EVENTS` ([events.ts](file:///e:/FCAI_work/Adv%20software%20engineering/A1/src/common/constants/events.ts)), with zero direct ledger mutations from Reconciliation.

## Consequences
- **Positive:** Meets ≥ 100 TPS target under SMS outages (Hard Case 5), cleanly decouples `ReconciliationModule` from `PaymentsService` internals, and allows `NotificationsModule` to be split into an independent Kafka microservice container with zero code changes in `PaymentProcessingModule`.
- **Negative:** Requires idempotency on Kafka consumers (enforced via unique index on `(payment_reference, channel, outcome)`) and post-commit emission discipline (verified by rollback tests).
