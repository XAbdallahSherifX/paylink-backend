# ADR 0001: Migrate Payment-Event Transport from In-Process EventEmitter2 to Kafka

- **Status**: Accepted
- **Date**: 2026-12-18
- **Scope**: `payment-processing` event publication and `notifications` event consumption

---

## 1. Context & Drivers

PayLink emits `payment.completed` and `payment.failed` domain events immediately after a payment transaction commits so the `notifications` module can dispatch SMS, Push, and optional Email notifications without blocking the HTTP request thread.

Phase 2 used NestJS's in-process `@nestjs/event-emitter` (`EventEmitter2` + `@OnEvent(..., { async: true })`). That design satisfies non-blocking dispatch within a healthy process, but it fails three production drivers:

1. **Durability across crashes/restarts**: In-memory queued events are lost if the Node.js process crashes or restarts between commit and delivery.
2. **Throughput & backpressure**: PayLink targets at least **100 payments/second** sustained load; an external durable log buffers notification bursts independently from API worker threads.
3. **Fault isolation & horizontal scaling**: Consumer groups allow notification workers to scale or restart without losing events or slowing down `PaymentExecutionService`.

Meanwhile, internal-only modules such as `reconciliation` remain on `EventEmitter2` until cross-service durability is required.

---

## 2. Options Considered

| Criterion | In-Process `EventEmitter2` (Phase 2) | RabbitMQ (AMQP Broker) | Apache Kafka (KRaft, Phase 3) |
| --- | --- | --- | --- |
| **Durability** | None (lost on process crash/restart) | Persistent queues + publisher confirms | Replicated append-only commit log with offset retention |
| **Throughput & Ordering** | Fast in-memory, single-process only | Good throughput; per-queue FIFO but harder partitioned scaling | High sustained throughput (>>100 msg/s); strict per-`paymentId` partition ordering |
| **Replay & Consumer Groups** | No replay | Message removed once acked | Consumer-group offset tracking + replay within retention window |
| **Operational Complexity** | Zero external infra | Broker + Erlang runtime + exchange/queue topology | KRaft single-container broker (no ZooKeeper) |

**Decision**: Adopt **Apache Kafka (KRaft mode)** via `@nestjs/microservices` (`Transport.KAFKA`) + `kafkajs`, behind a thin `PaymentEventPublisher` port in `payment-processing` and `@EventPattern` controllers in `notifications`.

---

## 3. Architecture & Wire Contracts

1. **Topics & Partition Key**:
   - Topics map 1:1 to `PAYMENT_EVENTS`: `payment.completed` and `payment.failed`.
   - Every message uses `key: paymentId` with no envelope wrapper so NestJS routes by topic and preserves per-payment ordering within a partition.
   - Non-terminal states (`Accepted`, `Unknown`) emit no events and have no Kafka topic.
2. **Schema-Validated Wire Contracts (Zod)**:
   - Both publish (`KafkaPaymentEventPublisher`) and consume (`PaymentCompletedWirePipe` / `PaymentFailedWirePipe`) validate payloads with Zod (`paymentCompletedWireEventSchema`, `paymentFailedWireEventSchema`).
   - Exact monetary values remain decimal strings (e.g., `"1234.56"`), timestamps serialize as ISO-8601 UTC strings (`occurredAt`), `customerDeviceToken` maps to wire `pushDeviceToken`, and `customerId` is included on the wire so `notifications` retains row-ownership isolation with zero dependency on `payments` or `users` tables.
   - Failed wire schemas intentionally exclude raw biller XML or provider error codes (`rawBillerXml`, `rawBillerErrorCode`, `providerErrorCode`).
3. **Graceful Broker-Less Mode**:
   - When `KAFKA_BROKERS` is unset, `PaymentProcessingModule` binds `NoopPaymentEventPublisher` (debug log only, zero connection attempts) and `src/main.ts` skips `connectMicroservice` / `startAllMicroservices`, keeping unit tests and non-Kafka environments fast and deterministic.

---

## 4. At-Least-Once Delivery & Deduplication Key Equivalence

Kafka provides **at-least-once** delivery: consumer crashes or rebalances before offset commit will redeliver `payment.completed` or `payment.failed`.

The `notifications` table enforces idempotency using:
- Pre-check `NotificationRepository.findExisting({ paymentReference, channel, outcome })`, and
- PostgreSQL unique index `notifications_payment_ref_channel_outcome_uidx` on `(payment_reference, channel, outcome)` combined with `ON CONFLICT DO NOTHING` (raising PG `23505` handled as a duplicate-skip in `NotificationsService`).

Because `paymentReference` is 1:1 (bijective) with `paymentId` on every payment record and `outcome` (`Completed` | `Failed`) is 1:1 (bijective) with Kafka topic (`payment.completed` | `payment.failed`), `(paymentReference, channel, outcome)` is mathematically equivalent to `(paymentId, channel, eventType)`. No schema or migration change is required.

---

## 5. Known Risks & Required Follow-Ups

1. **Produce-After-Commit Loss Window → Transactional Outbox**:
   `PaymentExecutionService` publishes to Kafka strictly *after* the PostgreSQL transaction commits. If the process crashes after commit and before `ClientKafka.emit` flushes to the broker, the event is lost. **Follow-up**: Persist events to an `outbox` table inside the payment ACID transaction and relay them via a debounced/CDC outbox worker.
2. **Poison Messages → Dead-Letter Queue (DLQ)**:
   Currently `PaymentCompletedWirePipe` and `PaymentFailedWirePipe` log an error and throw `RpcException` on invalid wire payloads, and `KafkaPoisonMessageFilter` catches `RpcException` (and any unexpected filter-level error), logs it, and returns `EMPTY` so NestJS v12 `ServerKafka` commits the offset without retrying poison messages in an infinite loop. **Follow-up**: Route rejected payloads and terminal `Undelivered` notifications to dedicated `.dlq` topics with alerting and replay tooling.
3. **Orphaned `Pending` Rows After Crash**:
   If a worker inserts a `Pending` notification row and crashes before `provider.send` / `markRetryScheduled` completes, `nextRetryAt` remains `NULL` and `findPendingRetries` will not pick it up. **Follow-up**: Add a recovery sweep selecting `status = 'Pending' AND next_retry_at IS NULL AND created_at < now() - interval '2 minutes'`.
4. **Multi-Instance Retry Cron Coordination**:
   Running `NotificationsRetryCron` across multiple app replicas can cause concurrent sweeps of the same due rows. **Follow-up**: Claim due retry batches using `FOR UPDATE SKIP LOCKED` or distributed locking (`@nestjs/locks`).
