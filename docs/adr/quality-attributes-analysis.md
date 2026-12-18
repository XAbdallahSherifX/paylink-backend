# PayLink — Architecture Quality Attributes Analysis

This one-page analysis evaluates how PayLink's chosen **Modular Monolith + Apache Kafka (KRaft) + Single PostgreSQL (Module-Owned Tables)** architecture satisfies the three critical non-functional quality attributes: **Performance**, **Availability**, and **Modifiability**.

---

## 1. Performance (Target: ≥ 100 Payments/Second Sustained)

### Architectural Mechanisms
- **Zero Inter-Module Network Overhead on the Hot Path:** Fraud checks, fee strategy evaluation, wallet row locking (`SELECT ... FOR UPDATE`), ledger append, and audit logging execute in-process over a single PostgreSQL connection pool with zero internal HTTP/gRPC serialization hops.
- **Asynchronous Kafka Decoupling (`payment.completed`, `payment.failed`):** Slow external SMS and Push gateway calls are pushed off the `POST /payments` request thread to Apache Kafka (3 partitions per topic in `docker-compose.yml`). An SMS latency spike adds **0 ms** to payment p99 response time (verified in Hard Case 5).
- **Localized Pessimistic Concurrency Control:** Locking occurs per individual wallet row (`wallets.wallet_id`) rather than globally, allowing hundreds of distinct customers to pay concurrently while serializing simultaneous debits on the same wallet (verified in Hard Case 4).
- **Targeted Database Indexes:** Composite indexes on `payments(customer_id, created_at)`, `payments(status, next_retry_at)`, `payments(service_id, created_at)`, `notifications(status, retry_count, next_retry_at)`, and `settlement_files(biller_id, settlement_date)` keep fraud velocity, daily limit, retry polling, and reconciliation queries index-backed.

### Bottlenecks & Trade-Offs
- **Hot-wallet contention:** A high-volume Agent terminal executing dozens of simultaneous payments from one agent wallet serializes on that single wallet row. Mitigation: keep the hold transaction strictly DB-only (release the DB transaction *before* making the outbound HTTP call to the external biller).
- **Single-node PostgreSQL write ceiling:** Sufficient for 100–500 TPS on modern NVMe; beyond that, read replicas can serve Support lookup (`FR-20`) and Admin reporting (`FR-28`).

---

## 2. Availability & Fault Isolation

### Architectural Mechanisms
- **Strict Per-Biller Fault Isolation (FR-15):** `BillerHttpClientRegistry` allocates an isolated HTTP client with a hard **10-second timeout** per `billerId`. If ElectroCo hangs (12s+) or crashes, AquaCo and TopUpNet payments continue unaffected.
- **Deterministic Recovery from Uncertainty (FR-13, FR-14, FR-26):** Live timeouts never silently refund or lose funds; payments transition to `Unknown` (funds held) and recover via three independent safety nets: (1) scheduled `RequeryPaymentCommand` retries at 1, 5, and 15 minutes, (2) HMAC-authenticated asynchronous callbacks (`POST /callbacks/topupnet`), and (3) nightly settlement-file reconciliation (`RECONCILIATION_EVENTS`).
- **Independent Notification Channels & Retries (FR-22, FR-23):** SMS and Push dispatch independently per Kafka message. If SMS fails, Push still delivers immediately while `NotificationsRetryCron` retries SMS up to 3 times (`1m / 5m / 15m`) before marking `Undelivered`.
- **Container Health Checks & Startup Ordering:** `docker-compose.yml` enforces health gates (`postgres` → `db-migrate` → `kafka` → `kafka-init` → `mock-billers` → `app` `/health` executing `SELECT 1`).

### Residual Risks
- **Single-broker Kafka & single-instance Postgres in local Docker Compose:** Acceptable for local/dev evaluation, but production requires multi-AZ managed PostgreSQL (RDS/Cloud SQL) and a 3-broker Kafka cluster (MSK/Confluent) to eliminate single points of failure.

---

## 3. Modifiability (Target: 0 Core Files Changed for New/Upgraded Billers)

### Architectural Mechanisms
- **Adapter + Factory Isolation (Hard Case 8 & ElectroCo API v2):** Every external biller protocol is confined strictly inside `src/modules/biller-integration/adapters/<biller>/`. Absorbing ElectroCo API v2's breaking changes (renamed DTO fields, exact `decimal.js` EGP-to-piaster integer scaling, and request signing) required **zero modifications** outside `src/modules/biller-integration/` and externalized environment configuration.
- **Runtime-Configurable Commercial Rules (FR-24):** Fees (`FIXED`, `PERCENTAGE`, `TIERED`), zero-fee promotions, single-payment bounds, and daily verification limits are stored in PostgreSQL and edited via Admin REST endpoints with zero redeployment, while in-progress payments retain snapshotted fees.
- **Strict Type Safety & Schema Contracts:** Zod v4 Standard Schemas power both runtime HTTP validation (`StandardSchemaValidationPipe`) and auto-generated OpenAPI 3.0 Swagger docs (`setup-swagger.ts`), eliminating drift between validation code and API documentation.

### Trade-Offs
- **Modular boundary discipline:** Because modules share a repository and TypeScript runtime, architectural fitness relies on automated lint/type checks (`oxlint --type-aware`), repository ownership rules (ADR-003), and Hard Case 8 extensibility tests in CI.
