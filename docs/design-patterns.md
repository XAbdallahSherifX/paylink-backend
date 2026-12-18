# PayLink — Five Design Patterns & AI Refactoring Analysis

This document records the five core Gang-of-Four design patterns applied across PayLink's NestJS modular monolith. For each pattern we document the original problem, the pre-refactoring code, the AI refactoring prompt and response, our engineering critique (identifying bugs, risks, or over-engineering in the AI's output), and the final production code.

---

## Pattern-to-Repository Mapping

| # | Design Pattern | Problem Solved | Repository Folder(s) | Key Symbols |
| --- | --- | --- | --- | --- |
| 1 | **Adapter (+ Factory)** | Isolate heterogeneous biller protocols (ElectroCo REST/JSON v2, AquaCo SOAP/XML, TopUpNet Async REST + HMAC) and absorb API v2 changes without touching core modules | [src/modules/biller-integration/](file:///e:/FCAI_work/Adv%20software%20engineering/A1/src/modules/biller-integration/) | `IBillerAdapter`, `BillerAdapterFactory`, `ElectroCoAdapter`, `AquaCoAdapter`, `TopUpNetAdapter` |
| 2 | **Strategy** | Encapsulate runtime-editable fee calculation algorithms (`FIXED`, `PERCENTAGE` with minimum + `ROUND_HALF_UP`, `TIERED`) with zero floating-point drift | [src/modules/fees-commissions/](file:///e:/FCAI_work/Adv%20software%20engineering/A1/src/modules/fees-commissions/) | `IFeeStrategy`, `FixedFeeStrategy`, `PercentageFeeStrategy`, `TieredFeeStrategy`, `FeesService` |
| 3 | **Chain of Responsibility** | Run ordered, short-circuiting fraud & risk validations (account block → velocity → single limit → daily limit) before placing wallet holds | [src/modules/fraud-checks/](file:///e:/FCAI_work/Adv%20software%20engineering/A1/src/modules/fraud-checks/) | `IFraudRuleHandler`, `BaseFraudRuleHandler`, `BlockedAccountRule`, `VelocityRule`, `SingleLimitRule`, `DailyLimitRule`, `FraudChecksService` |
| 4 | **State (State Machine)** | Enforce the strict 8-state payment lifecycle, rejecting illegal state jumps and guarding terminal states (`Completed`, `Rejected`, `Refunded`) against late callbacks | [src/modules/payment-processing/state-machine/](file:///e:/FCAI_work/Adv%20software%20engineering/A1/src/modules/payment-processing/state-machine/) | `PaymentStateMachine`, `ALLOWED_PAYMENT_TRANSITIONS`, `TERMINAL_PAYMENT_STATUSES`, `InvalidStateTransitionError` |
| 5 | **Command** | Encapsulate scheduled `Unknown` payment re-query execution (1m, 5m, 15m backoff; max 3 attempts) with idempotent outcome finalization | [src/modules/biller-integration/commands/](file:///e:/FCAI_work/Adv%20software%20engineering/A1/src/modules/biller-integration/commands/) | `ICommand<TInput, TOutput>`, `RequeryPaymentCommand`, `RequeryScheduleConfig` |

---

## 1. Adapter (+ Factory) Pattern — Biller Integration

### Problem
PayLink integrates with utility billers speaking incompatible protocols: ElectroCo (REST/JSON v2 with renamed fields, integer piaster amounts, and HMAC request signing), AquaCo (SOAP/XML over HTTP with overpayment rejection), and TopUpNet (async REST with signed webhook callbacks). Coupling protocol serialization, timeout handling, and error translation directly inside `PaymentsService` violates the Open/Closed Principle and would force core domain changes whenever ElectroCo upgrades to API v2 or a new biller is onboarded (Hard Case 8).

### Code Before
```ts
// Anti-pattern: protocol branching inside PaymentsService
async dispatchToBiller(payment: Payment, billerName: string) {
  if (billerName === 'ElectroCo') {
    const res = await fetch('http://electroco/v2/payments', {
      method: 'POST',
      body: JSON.stringify({
        ref: payment.paymentReference,
        amountPiasters: Number(payment.billAmount) * 100, // float bug!
      }),
    });
    return res.json();
  } else if (billerName === 'AquaCo') {
    const xml = `<PayBill><Ref>${payment.paymentReference}</Ref></PayBill>`;
    const res = await fetch('http://aquaco/soap', { method: 'POST', body: xml });
    return res.text(); // leaks raw XML to Payment Processing
  }
  throw new Error('Unknown biller');
}
```

### AI Refactoring Prompt & Answer
- **Prompt:** *"Refactor biller dispatch in NestJS using the Adapter and Factory patterns so `PaymentsService` depends only on a canonical `IBillerAdapter` contract (`inquire`, `pay`, `requery`). Support ElectroCo v2 (piaster conversion + signing), AquaCo SOAP XML, and TopUpNet async REST, plus adding a new biller without touching `PaymentsService`."*
- **AI Answer Summary:** Generated `IBillerAdapter` with `inquire`/`pay`/`requery`, concrete `ElectroCoAdapter`, `AquaCoAdapter`, and `TopUpNetAdapter` classes, and a `BillerAdapterFactory` resolving adapters via a `switch (adapterType)` statement. For ElectroCo v2, the AI computed piasters with `Math.round(parseFloat(amount) * 100)` and shared a single global `axios` instance across all billers.

### Engineering Critique of the AI Answer
1. **Risky floating-point arithmetic:** `Math.round(parseFloat("19.99") * 100)` uses IEEE-754 floats; edge values (e.g., `100.145`) can drift under binary representation. Must use `decimal.js` exact scaling.
2. **Broken fault isolation:** Sharing one global HTTP client means a slow AquaCo or down ElectroCo can exhaust sockets/connections for healthy billers (violating FR-15). Each biller requires an isolated `BillerHttpClient` with its own 10-second timeout via `BillerHttpClientRegistry`.
3. **Rigid `switch` factory:** A hardcoded `switch (adapterType)` forces editing factory internals when adding a second `REST_JSON` biller (like `GasCo` in Hard Case 8). Replaced with pluggable registration (`registerCreator` + `registerBillerCodeCreator`) backed by `BillerAdapterRepository`.
4. **Raw biller error leakage:** The AI re-threw raw HTTP/SOAP faults directly. We wrapped them into canonical `BillerResultStatus` (`Confirmed`, `Accepted`, `Refused`, `Timeout`, `TechnicalError`) with customer-safe messages while logging raw codes in `payment_attempts`.

### Final Production Code
See [biller-adapter.interface.ts](file:///e:/FCAI_work/Adv%20software%20engineering/A1/src/modules/biller-integration/interfaces/biller-adapter.interface.ts) and [biller-adapter.factory.ts](file:///e:/FCAI_work/Adv%20software%20engineering/A1/src/modules/biller-integration/factory/biller-adapter.factory.ts):

```ts
export interface IBillerAdapter {
  readonly billerId: string;
  readonly adapterType: BillerAdapterType;

  inquire(input: BillerInquiryInput): Promise<BillerInquiryResult>;
  pay(input: BillerPaymentInput): Promise<BillerPaymentResult>;
  requery(paymentReference: string): Promise<BillerRequeryResult>;
}
```
Concrete adapters (`ElectroCoAdapter`, `AquaCoAdapter`, `TopUpNetAdapter`) are resolved dynamically by `BillerAdapterFactory.resolve(billerId)` using per-biller isolated `BillerHttpClient` instances. Verified by Hard Cases 2, 3, 6, and 8.

---

## 2. Strategy Pattern — Dynamic Fee Calculation

### Problem
Each biller category uses a different fee pricing model—fixed (Electricity/Water: `2.50` EGP), percentage with floor (Mobile: `1.5%`, min `1.00` EGP, `ROUND_HALF_UP`), or tiered (Internet: `2.00` EGP ≤ `200.00` EGP, `4.00` EGP above)—and Admins can update fee rules at runtime without redeployment (FR-16, FR-24). Conditional `if/else` chains inside `PaymentsService` make adding new fee tiers error-prone and tightly coupled.

### Code Before
```ts
// Anti-pattern: hardcoded fee branching with JS floating-point math
function calculateFee(category: string, billAmount: number): number {
  if (category === 'Electricity' || category === 'Water') return 2.5;
  if (category === 'Mobile') return Math.max(1.0, +(billAmount * 0.015).toFixed(2));
  if (category === 'Internet') return billAmount <= 200 ? 2.0 : 4.0;
  return 0;
}
```

### AI Refactoring Prompt & Answer
- **Prompt:** *"Refactor PayLink's fee calculator into the Strategy pattern (`IFeeStrategy`) supporting `FIXED`, `PERCENTAGE` (with minimum fee), and `TIERED` rules stored in PostgreSQL and editable at runtime via `FeesService`."*
- **AI Answer Summary:** Created `IFeeStrategy { calculate(amount: number): number }` with `FixedFeeStrategy`, `PercentageFeeStrategy`, and `TieredFeeStrategy`. Used JavaScript `number` arithmetic (`Number((amount * rate).toFixed(2))`) and applied promotions by wrapping every strategy in a decorator class.

### Engineering Critique of the AI Answer
1. **Wrong numeric type (IEEE-754 float):** `75.00 * 0.015 = 1.125`; in JS, `(1.005).toFixed(2)` returns `"1.00"` instead of `"1.01"` due to binary representation. All inputs and outputs must be exact 2-decimal EGP strings computed via `decimal.js` with `Decimal.ROUND_HALF_UP`.
2. **Unnecessary Decorator nesting:** Wrapping every strategy in a `PromotionFeeDecorator` added boilerplate when promotions are a single short-circuit rule (`0.00` EGP for the promoted biller inside `[startAt, endAt]`) evaluated cleanly in `FeesService` before dispatching to the active strategy.
3. **Missing boundary validation:** The AI did not validate ascending tier thresholds or reject negative/3-decimal fee configs on Admin updates.

### Final Production Code
See [fee-strategy.interface.ts](file:///e:/FCAI_work/Adv%20software%20engineering/A1/src/modules/fees-commissions/strategies/fee-strategy.interface.ts) and [percentage-fee.strategy.ts](file:///e:/FCAI_work/Adv%20software%20engineering/A1/src/modules/fees-commissions/strategies/percentage-fee.strategy.ts):

```ts
export class PercentageFeeStrategy implements IFeeStrategy {
  constructor(
    private readonly percent: string,
    private readonly minFee: string = '1.00',
  ) {}
  calculate(billAmount: string): string {
    const fee = multiplyMoney(billAmount, new Decimal(this.percent).div(100));
    return compareMoney(fee, this.minFee) < 0 ? toMoney(this.minFee) : fee;
  }
}
```
`FixedFeeStrategy`, `PercentageFeeStrategy`, and `TieredFeeStrategy` all operate strictly on `DECIMAL(19, 2)` EGP strings using `money.util.ts`.

---

## 3. Chain of Responsibility Pattern — Fraud & Limit Checks

### Problem
Every payment must pass four ordered risk gates before any funds are held (FR-18, FR-19, FR-21): (1) account block status (manual or active 10-minute velocity block), (2) rolling 60-second velocity limit (5 requests pass; 6th triggers a 10-minute block + audit log), (3) single-payment min/max bounds (`5.00`–`10,000.00` EGP), and (4) `Africa/Cairo` daily cumulative limit (`5,000.00` Basic / `30,000.00` Verified & Agent). Putting all checks into one monolithic method conflates read-only limit checks with transactional velocity blocking and makes ordering fragile.

### Code Before
```ts
// Anti-pattern: monolithic risk-check method mixing DB queries, blocking, and limits
async validatePaymentRisk(user: User, amount: number) {
  if (user.isBlocked) throw new ForbiddenException('Blocked');
  const recent = await this.countRecent(user.userId);
  if (recent >= 5) {
    await this.blockUser(user.userId); // not transactional with audit!
    throw new BadRequestException('Too fast');
  }
  if (amount < 5 || amount > 10000) throw new BadRequestException('Limit');
  const today = await this.sumUtcToday(user.userId); // wrong timezone (UTC vs Cairo)!
  if (today + amount > 5000) throw new BadRequestException('Daily limit');
}
```

### AI Refactoring Prompt & Answer
- **Prompt:** *"Implement PayLink's fraud validation pipeline using Chain of Responsibility (`IFraudRuleHandler`, `BaseFraudRuleHandler`) with `BlockedAccountRule -> VelocityRule -> SingleLimitRule -> DailyLimitRule`. Support transactional velocity blocking, `Africa/Cairo` daily totals, and structured rejection results."*
- **AI Answer Summary:** Produced `BaseFraudRuleHandler` chaining the four rules. Each rule threw a NestJS `HttpException` on failure; `VelocityRule` used an in-memory `Map<userId, number[]>` for request timestamps; `DailyLimitRule` summed payments using `new Date().toISOString().slice(0, 10)` (UTC).

### Engineering Critique of the AI Answer
1. **Risky in-memory velocity state:** Storing timestamps in a `Map` fails across restarts, breaks multi-instance scaling, and double-counts duplicate idempotency retries. Replaced with a PostgreSQL query (`PaymentRepository.countRecentAttempts`) deduplicated by `idempotencyKey`.
2. **Wrong exception-driven control flow:** Throwing `HttpException` inside a fraud rule prevented `PaymentsService` from cleanly transitioning `Initiated -> Rejected` and persisting the rejection reason + audit log. Replaced with a typed discriminated return value (`FraudValidationResult: { passed: true } | { passed: false; code; reason; ruleName }`).
3. **Wrong timezone boundary:** `toISOString().slice(0, 10)` uses UTC, splitting Cairo evening hours across two dates. Fixed to query `Africa/Cairo` calendar dates via PostgreSQL `AT TIME ZONE 'Africa/Cairo'`.
4. **Non-atomic velocity block:** Setting `blocked_until` without committing the audit log in the same transaction risks lost audit trails. Fixed via `executeInTransaction(context.tx, ...)`.

### Final Production Code
See [fraud-rule-handler.interface.ts](file:///e:/FCAI_work/Adv%20software%20engineering/A1/src/modules/fraud-checks/interfaces/fraud-rule-handler.interface.ts) and [velocity.rule.ts](file:///e:/FCAI_work/Adv%20software%20engineering/A1/src/modules/fraud-checks/rules/velocity.rule.ts):

```ts
export abstract class BaseFraudRuleHandler implements IFraudRuleHandler {
  private nextHandler: IFraudRuleHandler | null = null;

  setNext(next: IFraudRuleHandler): IFraudRuleHandler {
    this.nextHandler = next;
    return next;
  }

  async check(context: FraudCheckContext): Promise<FraudValidationResult> {
    const result = await this.evaluate(context);
    if (!result.passed) return result;
    if (this.nextHandler) {
      return this.nextHandler.check({ ...context, user: result.user });
    }
    return result;
  }

  protected abstract evaluate(context: FraudCheckContext): Promise<FraudValidationResult>;
}
```

---

## 4. State Pattern (State Machine) — Strict Payment Lifecycle

### Problem
A payment moves through 8 states (`Initiated`, `FundsHeld`, `SentToBiller`, `Completed`, `Failed`, `Unknown`, `Refunded`, `Rejected`) driven by synchronous biller responses, asynchronous TopUpNet callbacks, 1/5/15-minute re-queries, nightly reconciliation, and Support refund approvals (FR-11, FR-27). Without a single authoritative state transition guard, a late webhook or retry race could illegally jump `Unknown -> Refunded` or double-refund an already `Completed` payment.

### Code Before
```ts
// Anti-pattern: ad-hoc status overwrites scattered across services
payment.status = 'Completed';
await this.paymentRepository.save(payment);
// Elsewhere in callback handler:
if (callback.result === 'failed') {
  payment.status = 'Refunded'; // Illegal jump & overwrites terminal Completed!
}
```

### AI Refactoring Prompt & Answer
- **Prompt:** *"Create a strict `PaymentStateMachine` implementing the State pattern for PayLink's 8 payment states with allowed transition guards, terminal-state detection, and immutable snapshots."*
- **AI Answer Summary:** Proposed 8 separate `State` subclasses (`InitiatedState`, `FundsHeldState`, etc.) plus a boolean `forceAllowRefund` flag to allow `Completed -> Refunded`. Mutated `payment.status` in place.

### Engineering Critique of the AI Answer
1. **Dangerous boolean bypass (`forceAllowRefund`):** A raw boolean flag could accidentally be set by automated retry or callback code, violating FR-11's rule that `Completed -> Refunded` is permitted *exclusively* via the DB-backed FR-27 Support approval workflow. Replaced with a dedicated typed context (`SupportRefundApprovalTransitionContext`) requiring a verified `RefundRequest` and `reviewedBySupportId`.
2. **Unnecessary class explosion:** Eight near-empty state classes added ~300 lines of boilerplate with no per-state behavior beyond transition validation. A declarative `ReadonlyMap<PaymentStatus, ReadonlySet<PaymentStatus>>` inside `PaymentStateMachine` is far easier to audit against `payment-lifecycle-diagram.mmd`.
3. **In-place mutation risk:** Mutating `payment.status` in place corrupts pre-commit rollback snapshots on failure. Fixed to return a shallow immutable copy (`{ ...payment, status: toStatus }`).

### Final Production Code
See [payment-state-machine.ts](file:///e:/FCAI_work/Adv%20software%20engineering/A1/src/modules/payment-processing/state-machine/payment-state-machine.ts):

```ts
const ALLOWED_PAYMENT_TRANSITIONS: ReadonlyMap<PaymentStatus, ReadonlySet<PaymentStatus>> =
  new Map<PaymentStatus, ReadonlySet<PaymentStatus>>([
    ['Initiated', new Set<PaymentStatus>(['FundsHeld', 'Rejected'])],
    ['FundsHeld', new Set<PaymentStatus>(['SentToBiller'])],
    ['SentToBiller', new Set<PaymentStatus>(['Completed', 'Failed', 'Unknown'])],
    ['Unknown', new Set<PaymentStatus>(['Completed', 'Failed'])],
    ['Failed', new Set<PaymentStatus>(['Refunded'])],
    ['Completed', new Set<PaymentStatus>()],
    ['Rejected', new Set<PaymentStatus>()],
    ['Refunded', new Set<PaymentStatus>()],
  ]);
```

---

## 5. Command Pattern — Scheduled `Unknown` Payment Re-Query

### Problem
When a live biller times out after 10 seconds (Hard Case 2 / FR-13), the payment enters `Unknown` with funds locked in `held_balance`. PayLink must re-query the biller at **1, 5, and 15 minutes** from the timeout timestamp (maximum 3 attempts), recording each `PaymentAttempt`, finalizing or refunding only on a definitive response, and leaving the payment `Unknown` for nightly reconciliation if all 3 attempts are inconclusive.

### Code Before
```ts
// Anti-pattern: inline setTimeout inside PaymentsService request handler
setTimeout(async () => {
  const status = await this.electroCo.check(payment.paymentReference);
  if (status === 'OK') await this.complete(payment.paymentId);
  else await this.refund(payment.paymentId); // Dangerous: refunds on 5xx/pending!
}, 60_000);
```

### AI Refactoring Prompt & Answer
- **Prompt:** *"Encapsulate `Unknown` payment status re-querying using the Command pattern (`ICommand`, `RequeryPaymentCommand`) triggered by `@nestjs/schedule` `@Cron`, enforcing 1/5/15-minute backoff from timeout, max 3 attempts, and zero auto-refund on inconclusive responses."*
- **AI Answer Summary:** Generated `RequeryPaymentCommand.execute(paymentId)` with a `@Cron` polling `findDueRetries()`, calling `adapter.requery(ref)`, and calling `PaymentsService.complete()` or `PaymentsService.fail()` directly. Measured retry delays from `Date.now()` instead of `timeoutAt` and treated `NotFound` as an automatic refund.

### Engineering Critique of the AI Answer
1. **Financial loss bug on `NotFound`:** Live billers can return "no record yet" due to eventual consistency. Treating `NotFound` during live re-query as a definitive refusal causes false refunds on payments the biller actually settled (violating FR-13). Only explicit `Refused` triggers `Failed -> Refunded`; `NotFound`, `Pending`, `Timeout`, and `TechnicalError` are all **inconclusive** and defer to nightly reconciliation after attempt 3.
2. **Schedule drift:** Measuring +5m/+15m from `Date.now()` drifts whenever the cron job lags. Fixed via `computeNextRequeryAt(timeoutAt, nextRetryCount)` anchored to the original timeout timestamp.
3. **Tight coupling to `PaymentsService`:** Direct circular dependency between `BillerIntegrationModule` and `PaymentProcessingModule` was broken by introducing the `IPaymentFinalizationPort` (`PAYMENT_FINALIZATION_PORT`) interface.

### Final Production Code
See [requery-payment.command.ts](file:///e:/FCAI_work/Adv%20software%20engineering/A1/src/modules/biller-integration/commands/requery-payment.command.ts):

```ts
export interface ICommand<TInput, TOutput> {
  execute(input: TInput): Promise<TOutput>;
}
```
`RequeryPaymentCommand` implements `ICommand<string, RequeryPaymentExecutionResult>`, executes on `@Cron(CronExpression.EVERY_MINUTE)` (as well as manual `execute(paymentId, { force: true })`), records every `PaymentAttempt`, and finalizes exclusively through row-locked `IPaymentFinalizationPort` handlers.
