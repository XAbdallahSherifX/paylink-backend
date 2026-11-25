# **PayLink** 

## **1. Problem Summary** 

PayLink is an Egyptian bill-payment and digital wallet backend platform (comparable to Fawry or Vodafone Cash) that enables millions of customers to pay electricity, water, mobile top-up, and internet bills through a mobile application or shop-based PayLink agent terminals rather than queuing at utility offices. PayLink generates revenue by charging a configurable service fee on each completed bill payment, compensates agents with a 40% commission on that service fee, and custodies customer funds in Egyptian Pound (EGP) wallets. Because charging a customer twice or debiting a wallet for a payment a biller never received causes immediate financial loss, erosion of customer trust, and regulatory exposure, the system shall guarantee strict monetary accuracy, sustain peak monthly billing throughput, and isolate external biller integrations for rapid extensibility. 

### **Core Challenges & System Requirements** 

- **Financial Correctness under Failure and Concurrency:** Every step of the payment workflow — from authentication, limit validation, and fraud checks through placing wallet holds, calling billers, settling charges, and dispatching receipts — can fail. The system shall record every monetary movement in an immutable, append-only ledger using exact decimal arithmetic (2 decimal places in EGP, ROUND_HALF_UP; never IEEE-754 floating point) rather than directly overwriting balance fields, enforce mandatory idempotency keys against duplicate requests, and use atomic concurrency control so simultaneous debits against the same wallet never produce a negative balance. 

- **Resolving Uncertain Biller Outcomes:** When a live biller does not respond within the configurable 10-second timeout, the system shall transition the payment to the Unknown state and keep funds locked in held balance with zero automatic refunds. Held funds shall be finalized or released only once certainty is established via scheduled re-queries (at 1, 5, and 15 minutes from timeout), authenticated asynchronous callbacks, or complete nightly settlement-file reconciliation against each biller's records. 

- **Absorbing Diverse and Changing Biller Integrations:** PayLink shall integrate with heterogeneous billers through isolated protocol adapters: fast synchronous REST/JSON (ElectroCo), slower SOAP-style XML over HTTP with overpayment rejection (AquaCo), asynchronous REST/JSON with signed callbacks (TopUpNet), and optional daily batch CSV exchange (NetCo). Adding a new biller or absorbing breaking API upgrades (specifically ElectroCo API v2 with renamed fields, EGP-to-piaster integer conversion, and request signing) shall require changes exclusively within the Biller Integration module and externalized configuration. 

- **Peak Scale, Fault Isolation, and Auditability:** The backend shall sustain at least 100 payments per second for 1 continuous minute against mock billers, ensure an outage or latency spike in one biller or notification provider never blocks payments to other billers or rolls back completed payments, enforce runtime-configurable business 
 

and fraud rules without redeployment, and write an immutable audit log record (capturing actor, timestamp, action, and reason) for 100% of money movements and administrative actions. 
 

## **2. Stakeholders** 

### **External Stakeholders** 

##### **•  Customers** 

- End users who register for an EGP digital wallet and pay utility bills (electricity, water, mobile top-up, and internet) through the mobile app without queuing at utility offices. 

- They rely on PayLink to safeguard wallet funds with exact decimal accounting so they are never double-charged or debited for a payment a biller never received. 

- They require clear visibility into available and held balances, upfront fee and total previews before paying, full transaction history, timely hold releases on confirmed failures, and SMS and push confirmations or clear failure reasons. 

##### **•  Agents** 

   - Authorized small-shop operators using PayLink terminals to top up customer wallets with cash and submit bill payments on behalf of customers from the agent's funded EGP wallet. 

   - Their primary financial interest is earning an exact 40% commission on the applicable service fee, credited automatically to their wallet available balance upon payment completion. 

- **Billers (Utility Companies)** 

   - External utility and telecom providers — specifically ElectroCo (electricity), AquaCo (water), TopUpNet (mobile top-up), and optional NetCo (internet) — that issue bills and collect payments. 

   - They require fast, accurate, idempotent payment delivery through their native protocols (REST/JSON, SOAP-style XML, asynchronous REST callbacks, or daily batch CSV files). 

   - They rely on daily settlement files and nightly reconciliation to detect and resolve any discrepancy between biller records and PayLink records. 

##### **•  Regulators** 

- Financial and payment-system authorities overseeing entities that hold customer wallet funds and process electronic bill payments. 

- PayLink faces regulatory penalties if customers are double-charged, balances drift due to floating-point errors, or financial trails are incomplete, making append-only ledgers, exact decimal types, and 100% immutable audit logging mandatory. 

##### **•  External Notification Providers (SMS, Email, and Push Services)** 

- Third-party messaging gateways responsible for delivering customer payment receipts, failure notices, and refund alerts. 

- Because external gateways can experience transient outages, PayLink shall decouple notification delivery from core payment completion and automatically retry failed messages up to 3 times before marking them undelivered. 
 

### **Internal Stakeholders** 

##### **•  PayLink Management** 

- Business decision-makers accountable for net revenue (service fees earned minus agent commissions paid), customer trust, regulatory compliance, and market growth. 

- They require a backend that handles money with zero double charges or negative balances, sustains peak monthly load (≥ 100 payments/second for 1 minute), isolates biller outages, and minimizes engineering effort when onboarding new billers. 

##### **•  Admins** 

- Internal platform operators authorized to configure catalog offerings, commercial terms, and account verification tiers. 

- They require role-restricted capabilities to add, edit, disable, and re-enable billers and services; upgrade customer verification levels; adjust fees, promotions, and spending limits at runtime without redeployment; and inspect daily operational totals. 

##### **•  Support Employees** 

- Customer service and operations personnel responsible for investigating payment inquiries, resolving disputes, and handling operational exceptions. 

- They require role-restricted capabilities to look up any payment by exact reference to inspect its complete chronological history, block or unblock customer accounts, review nightly reconciliation discrepancy reports, and review or approve post-completion refund requests. 

##### **•  Engineering Team** 

- Software engineers and architects responsible for designing, implementing, testing (with ≥ 70% domain-logic coverage), containerizing, and deploying PayLink through CI/CD. 

- They require a clean modular monolith architecture with clear module interfaces and design patterns so biller API changes (such as ElectroCo API v2) or new biller integrations are absorbed with zero modifications to core domain modules. 
 

## **3. Functional Requirements (User Stories)** 

### **US-01 (FR-1) — Priority: Must** 

**As a Customer, I want to register for a PayLink account with validated credentials, So that I can securely access an EGP digital wallet with a default basic verification level and pay utility bills without queuing at biller offices.** 

##### **Acceptance Criteria:** 

- **Scenario 1: Successful customer registration with default basic verification level** 

   - Given an unregistered individual provides valid registration details: full name "Sara Ahmed", unique Egyptian mobile number "+201001234567" (E.164 format matching +201[0125]XXXXXXXX), unique email "sara@example.com", and a password meeting complexity rules (minimum 8 characters including uppercase, lowercase, and numeric characters), and the system is configured with a 5,000.00 EGP daily payment limit for basic accounts, 

   - When the Customer submits the registration request, 

   - Then the system shall create a new active Customer account with an immutable UUID, store the password exclusively as a salted cryptographic hash (Argon2id or bcrypt, never plaintext), set verification level to "basic" (carrying the configured 5,000.00 EGP daily limit), initialize a linked EGP wallet with 0.00 EGP available balance and 0.00 EGP held balance, record an account-creation audit entry, and return a registration confirmation without exposing the password hash. 

- **Scenario 2: Duplicate registration with an existing mobile number or email** 

   - Given a Customer account already exists with mobile number "+201001234567" or email "sara@example.com" (compared case-insensitively), 

   - When an individual submits a registration request reusing either the existing mobile number or email, 

   - Then the system shall reject the registration with a 409 Conflict validation error indicating that an account with those contact details already exists, and no duplicate account or wallet shall be created. 

##### **•  Scenario 3: Registration with missing or invalid required fields** 

- Given an unregistered individual submits incomplete or malformed registration details (such as a blank full name, an invalid mobile number "12345", a malformed email "sara-at-example", or a weak password shorter than 8 characters), 

- When the Customer submits the registration request, 

- Then the system shall reject the registration with a 400 Bad Request response containing specific field-level validation errors, and no account or wallet shall be created. 
 

### **US-02 (FR-2) — Priority: Should** 

##### **As a Admin,** 

**I want to upgrade a Customer account's verification level from basic to verified, So that eligible customers can immediately access the higher verified daily payment limit to pay larger or more frequent utility bills.** 

##### **Acceptance Criteria:** 

- **Scenario 1: Successful upgrade of an active basic Customer account to verified** 

   - Given an active Customer account (ID "CUST-1001") has verification level "basic" (configured daily payment limit 5,000.00 EGP), the system is configured with a 30,000.00 EGP daily payment limit for "verified" accounts, and an authenticated Admin is performing the action with a mandatory reason/reference note, 

   - When the Admin upgrades Customer account "CUST-1001" to "verified", 

   - Then the system shall update the account's verification level from "basic" to "verified" (one-way upgrade), immediately apply the 30,000.00 EGP daily payment limit while keeping single-payment limits (5.00 EGP minimum, 10,000.00 EGP maximum) and velocity rules unchanged, write an immutable audit log entry capturing the Admin ID, timestamp, previous/new level, and reason, and return confirmation of the upgrade. 

- **Scenario 2: Attempt to upgrade a Customer account that is already verified** 

   - Given an active Customer account (ID "CUST-1002") already has verification level "verified" with a 30,000.00 EGP daily payment limit, and an authenticated Admin is performing the action, 

   - When the Admin attempts to upgrade Customer account "CUST-1002" to "verified", 

   - Then the system shall reject the request with a 409 Conflict error stating the account is already verified, and the account state and 30,000.00 EGP daily limit shall remain unchanged. 

##### **•  Scenario 3: Attempt to upgrade a blocked Customer account** 

   - Given a Customer account (ID "CUST-1003") has verification level "basic" and is currently blocked (either manually by Support or under an active 10-minute velocity block), and an authenticated Admin is performing the action, 

   - When the Admin attempts to upgrade Customer account "CUST-1003" to "verified", 

   - Then the system shall reject the request with a clear error stating that a blocked account cannot be upgraded until active, and the account shall remain blocked at the "basic" verification level. 

- **Scenario 4: Attempt to upgrade a non-existent Customer account** 

   - Given no Customer account exists with ID "CUST-9999", and an authenticated Admin is performing the action, 

   - When the Admin attempts to upgrade Customer account "CUST-9999" to "verified", 

   - Then the system shall reject the request with a 404 Not Found error indicating that the Customer account was not found. 
 

##### **•  Scenario 5: Unauthorized role attempts to upgrade a Customer account** 

- Given an active Customer account (ID "CUST-1001") has verification level "basic", and an authenticated user without Admin privileges (such as a Customer, Agent, or Support Employee) submits the request, 

- When the unauthorized user attempts to upgrade Customer account "CUST-1001" to "verified", 

- Then the system shall reject the request with a 403 Forbidden authorization error, and Customer account "CUST-1001" shall remain at "basic" with a 5,000.00 EGP daily limit. 

### **US-03a (FR-3) — Priority: Must** 

##### **As a Customer,** 

**I want to view my wallet's available balance and held balance in EGP, So that I know exactly how much money is immediately spendable and how much is currently reserved for pending bill payments.** 

##### **Acceptance Criteria:** 

##### **•  Scenario 1: View wallet balances with active hold** 

   - Given an authenticated Customer has an active EGP wallet whose append-only ledger sums to 1,000.00 EGP total deposits, of which 352.50 EGP is actively reserved in a hold for a payment in state FundsHeld, SentToBiller, or Unknown, 

   - When the Customer requests their wallet balance, 

   - Then the system shall compute and return an available balance of 647.50 EGP and a held balance of 352.50 EGP in exact decimal format (2 decimal places, EGP), derived dynamically from the wallet's ledger entries. 

- **Scenario 2: View wallet balances with zero balance and no holds** 

   - Given a newly registered authenticated Customer has an active EGP wallet with zero ledger entries, 

   - When the Customer requests their wallet balance, 

   - Then the system shall return an available balance of 0.00 EGP and a held balance of 0.00 EGP. 

##### **•  Scenario 3: Unauthenticated access denied** 

- Given an unauthenticated requester without a valid signed JWT session token (or with an expired/revoked token), 

- When a request is made to view wallet balances, 

- Then the system shall reject the request with a 401 Unauthorized error and disclose no balance information. 
 

### **US-03b (FR-3) — Priority: Must** 

**As a Customer, I want to view my wallet's transaction history, So that I can track my past top-ups, bill payments, service fees, and refunds in exact detail.** 

##### **Acceptance Criteria:** 

- **Scenario 1: View populated transaction history** 

   - Given an authenticated Customer has a wallet with recorded transactions (including a 1,000.00 EGP top-up, a Completed payment of 350.00 EGP with a 2.50 EGP service fee, and a Refunded payment of 120.00 EGP), 

   - When the Customer requests their transaction history, 

   - Then the system shall return the Customer's own transactions in reverse chronological order (newest first, with pagination support), showing for each item its unique reference, transaction type, biller name (if applicable), exact decimal bill amount in EGP, service fee (if applicable), total amount, current status (e.g., Completed, Failed, Refunded, Rejected, Unknown), and ISO-8601 UTC timestamp. 

##### **•  Scenario 2: Empty transaction history** 

   - Given an authenticated Customer has an active wallet with no prior top-ups or payments, 

   - When the Customer requests their transaction history, 

   - Then the system shall return a 200 OK response with an empty transaction list and zero errors. 

- **Scenario 3: Blocked account viewing history** 

   - Given an authenticated Customer whose account is currently blocked (either due to a 10-minute velocity block or a manual Support Employee block), 

   - When the Customer requests their wallet balance and transaction history, 

   - Then the system shall still allow read-only access to view current balances and past transaction history while continuing to reject any new outgoing payments or top-ups. 

### **US-04a (FR-4) — Priority: Must** 

##### **As a Customer,** 

##### **I want to top up my PayLink wallet using a simulated card,** 

**So that I have available EGP funds in my wallet to pay utility bills directly from the app without queuing at biller offices.** 

##### **Acceptance Criteria:** 

- **Scenario 1: Successful wallet top-up with a valid simulated card** 

   - Given an active, unblocked Customer account (ID "CUST-1001") has verification level "basic", an EGP wallet with 100.00 EGP available balance and 50.00 EGP held balance, and submits a valid simulated card test number configured to approve authorization, 
 

- When the Customer submits a wallet top-up request for 500.00 EGP using the simulated card, 

- Then the system shall append a credit ledger entry of +500.00 EGP to the wallet, increase available balance from 100.00 EGP to 600.00 EGP while held balance remains 50.00 EGP, write an immutable audit log entry, exclude the top-up from daily payment and velocity limits, and return a synchronous confirmation with a unique transaction reference and updated balances (without storing raw card numbers). 

##### **•  Scenario 2: Simulated card payment is declined** 

- Given an active Customer account (ID "CUST-1001") has 100.00 EGP available balance and 50.00 EGP held balance, and uses a simulated card test number configured to decline authorization, 

- When the Customer submits a wallet top-up request for 500.00 EGP using the declined simulated card, 

- Then the system shall reject the top-up with a clear error stating the card payment was declined, create no credit ledger entry, and leave balances unchanged at 100.00 EGP available and 50.00 EGP held. 

##### **•  Scenario 3: Invalid top-up amount** 

   - Given an active Customer account (ID "CUST-1001") has 100.00 EGP available balance and 0.00 EGP held balance, 

   - When the Customer submits a simulated card top-up with an invalid amount (such as 0.00 EGP, -50.00 EGP, non-numeric input, or 10.555 EGP exceeding two decimal places), 

   - Then the system shall reject the request with a 400 Bad Request validation error stating that the top-up amount must be a positive EGP value with at most two decimal places, create no ledger entry, and keep available balance at 100.00 EGP. 

- **Scenario 4: Blocked Customer account attempts a simulated card top-up** 

   - Given a Customer account (ID "CUST-1003") is currently blocked and has 100.00 EGP available balance and 0.00 EGP held balance, 

   - When the Customer submits a wallet top-up request for 200.00 EGP using a valid simulated card, 

   - Then the system shall reject the top-up with a clear error stating the account is blocked, create no ledger entry, and leave available balance unchanged at 100.00 EGP. 

### **US-04b (FR-4) — Priority: Must** 
 

##### **As a Agent,** 

##### **I want to top up a Customer's PayLink wallet with cash at my PayLink terminal, So that customers paying in cash can fund their digital wallets in EGP and pay utility bills through PayLink.** 

##### **Acceptance Criteria:** 

- **Scenario 1: Successful wallet top-up via agent cash** 

   - Given an active, unblocked authenticated Agent (ID "AGENT-201") at a PayLink terminal and an active, unblocked Customer account (ID "CUST-1001") whose EGP wallet has 100.00 EGP available balance and 0.00 EGP held balance, 

   - When the Agent submits a cash top-up of 350.00 EGP for Customer "CUST-1001", 

   - Then the system shall append a credit ledger entry of +350.00 EGP to Customer "CUST-1001"'s wallet, increase available balance from 100.00 EGP to 450.00 EGP while held balance remains 0.00 EGP, charge zero fee and credit zero commission, write an immutable audit log entry recording Agent "AGENT-201" and Customer "CUST-1001", and return a confirmation with a unique transaction reference. 

- **Scenario 2: Agent attempts to top up a non-existent Customer account** 

   - Given an active authenticated Agent (ID "AGENT-201") and no Customer account exists with ID "CUST-9999", 

   - When the Agent submits a cash top-up of 350.00 EGP for Customer "CUST-9999", 

   - Then the system shall reject the request with a 404 Not Found error stating the target Customer account was not found, and create no ledger entry. 

- **Scenario 3: Cash top-up involving a blocked Customer or blocked Agent account** 

   - Given Customer account "CUST-1003" is currently blocked with 100.00 EGP available balance (or authenticated Agent account "AGENT-202" is blocked), 

   - When the Agent submits a cash top-up of 200.00 EGP for Customer "CUST-1003", 

   - Then the system shall reject the top-up with a clear error stating that the blocked account status prevents the top-up, create no ledger entry, and keep Customer "CUST-1003"'s available balance at 100.00 EGP. 

- **Scenario 4: Invalid agent cash top-up amount** 

   - Given an active authenticated Agent (ID "AGENT-201") and an active Customer account (ID "CUST-1001") with 100.00 EGP available balance, 

   - When the Agent submits a cash top-up with an invalid amount (such as 0.00 EGP, -100.00 EGP, or 25.999 EGP exceeding two decimal places), 

   - Then the system shall reject the request with a 400 Bad Request validation error stating the top-up amount must be a positive EGP value with at most two decimal places, create no ledger entry, and keep Customer "CUST-1001"'s available balance at 100.00 EGP. 

##### **•  Scenario 5: Unauthorized role attempts to perform an agent cash top-up** 

- Given an authenticated Customer (ID "CUST-1002") or Support Employee without Agent privileges and an active target Customer account (ID "CUST-1001") with 100.00 EGP available balance, 
 

- When the unauthorized user attempts to submit an agent cash top-up of 200.00 EGP for Customer "CUST-1001", 

- Then the system shall reject the request with a 403 Forbidden authorization error, create no ledger entry, and leave Customer "CUST-1001"'s available balance at 100.00 EGP. 

### **US-05a (FR-5) — Priority: Must** 

**As a System,** 

**I want to record an immutable ledger entry for every wallet balance change using exact decimal values in EGP,** 

**So that every financial movement is accurately tracked in an append-only ledger without ever overwriting balances directly.** 

##### **Acceptance Criteria:** 

- **Scenario 1: Credit ledger entry recorded on wallet top-up** 

   - Given a Customer has an active EGP wallet with an existing ledger sum of 200.00 EGP (available balance 200.00 EGP, held balance 0.00 EGP), 

   - When a wallet top-up of 500.00 EGP succeeds, 

   - Then the system shall append a new immutable credit ledger entry of +500.00 EGP (stored as exact decimal, scale 2) linked to the top-up reference without modifying prior ledger entries or mutating a stored balance column directly. 

- **Scenario 2: Hold and final charge ledger entries recorded across payment lifecycle** 

   - Given a Customer has 500.00 EGP available balance and 0.00 EGP held balance, and initiates an electricity bill payment of 350.00 EGP with a 2.50 EGP service fee (total 352.50 EGP), 

   - When the payment transitions from Initiated to FundsHeld and subsequently to Completed upon biller confirmation, 

   - Then the system shall append a hold ledger entry moving 352.50 EGP from available to held (yielding 147.50 EGP available and 352.50 EGP held), and upon completion shall append final settlement ledger entries releasing the 352.50 EGP hold, finalizing the 352.50 EGP charge, and crediting PayLink's fee-income ledger account with +2.50 EGP. 

- **Scenario 3: Hold release ledger entry recorded when payment fails** 

   - Given a payment of 352.50 EGP is in SentToBiller with 352.50 EGP in held balance and 147.50 EGP in available balance, 

   - When the biller refuses the payment and the state transitions to Failed and then Refunded, 

   - Then the system shall append a hold-release/refund ledger entry of +352.50 EGP to available balance and -352.50 EGP to held balance, restoring held balance to 0.00 EGP and available balance to 500.00 EGP without deleting or altering the original hold entry. 
 

- **Scenario 4: No ledger entry created when payment is rejected before hold** 

   - Given a Customer has 100.00 EGP available balance and attempts a payment totaling 352.50 EGP, 

   - When the payment fails validation, fraud, or balance checks and transitions from Initiated to Rejected, 

   - Then the system shall write zero ledger entries, leaving available balance at 100.00 EGP and held balance at 0.00 EGP. 

### **US-05b (FR-5) — Priority: Must** 

**As a System,** 

**I want to compute a wallet's available balance and held balance as the exact decimal sum of its ledger entries,** 

**So that wallet balances are always mathematically consistent with the underlying ledger and never suffer from floating-point drift or negative balances.** 

##### **Acceptance Criteria:** 

- **Scenario 1: Compute available and held balances from multiple ledger entries** 

   - Given a Customer's wallet ledger contains a +1,000.00 EGP top-up entry, a -202.50 EGP completed payment settlement, and an active 352.50 EGP hold entry, 

   - When the wallet's balances are queried or evaluated for a new transaction, 

   - Then the system shall compute available balance as 445.00 EGP and held balance as 352.50 EGP using exact decimal arithmetic (never binary floating-point types). 

- **Scenario 2: Concurrent debits prevented from causing a negative computed balance** 

   - Given a Customer's wallet ledger yields 400.00 EGP available balance, and two concurrent payment requests of 352.50 EGP each arrive simultaneously for the same wallet, 

   - When the system evaluates available funds and acquires a serialized row-level lock (e.g., SELECT ... FOR UPDATE on the wallet record) inside an ACID database transaction, 

   - Then exactly one hold ledger entry of 352.50 EGP shall be committed (leaving 47.50 EGP available and 352.50 EGP held), while the second request shall observe the updated 47.50 EGP balance, transition to Rejected with an insufficient-funds reason, write zero ledger entries, and guarantee the computed available balance never drops below 0.00 EGP. 

### **US-06a (FR-6) — Priority: Must** 
 

##### **As a Admin,** 

##### **I want to add a new biller or service to the Biller Catalog, So that PayLink can expand its supported utility offerings so customers can pay additional bill types through the platform.** 

##### **Acceptance Criteria:** 

- **Scenario 1: Successfully add a new biller to the Biller Catalog** 

   - Given an authenticated Admin is managing the Biller Catalog and no biller exists with code "GASCO" or name "GasCo", 

   - When the Admin adds a new biller with unique code "GASCO", display name "GasCo", status "active", and a change reason, 

   - Then the system shall create biller "GasCo" (code "GASCO") with status "active", write an immutable audit log entry capturing the Admin ID, timestamp, biller code, and reason, and return confirmation with the new biller identifier. 

- **Scenario 2: Successfully add a new service under an existing biller** 

   - Given an authenticated Admin is managing the Biller Catalog, active biller "ElectroCo" (code "ELECTROCO") exists with no service named "Electricity bills", and the platform single-payment limits are 5.00 EGP minimum and 10,000.00 EGP maximum, 

   - When the Admin adds a service named "Electricity bills" under "ElectroCo" with required input field "meter number", minimum amount 5.00 EGP, maximum amount 10,000.00 EGP, status "active", and a change reason, 

   - Then the system shall create service "Electricity bills" under "ElectroCo" with status "active", required input field "meter number", and bounds 5.00 EGP to 10,000.00 EGP, record an immutable audit log entry, and return confirmation with the new service identifier. 

- **Scenario 3: Reject duplicate biller or service creation** 

   - Given an authenticated Admin is managing the Biller Catalog and biller "ElectroCo" (code "ELECTROCO") already exists with an active service named "Electricity bills", 

   - When the Admin attempts to add another biller with code "ELECTROCO" or another service named "Electricity bills" under "ElectroCo", 

   - Then the system shall reject the request with a 409 Conflict error stating the biller or service already exists, and create no duplicate catalog entry. 

- **Scenario 4: Reject service creation with invalid input fields or min/max amounts** 

   - Given an authenticated Admin is managing the Biller Catalog, active biller "TopUpNet" (code "TOPUPNET") exists, and platform single-payment limits are 5.00 EGP minimum and 10,000.00 EGP maximum, 

   - When the Admin attempts to add service "Mobile top-up" under "TopUpNet" with invalid configuration (such as an empty required input fields list, minimum amount 500.00 EGP exceeding maximum amount 200.00 EGP, minimum 0.00 EGP below the 5.00 EGP platform floor, maximum 15,000.00 EGP above the 10,000.00 EGP platform ceiling, or 5.555 EGP exceeding two decimal places), 
 

   - Then the system shall reject the request with a 400 Bad Request validation error identifying each invalid attribute, and create no service. 

- **Scenario 5: Reject service creation under a non-existent biller** 

   - Given an authenticated Admin is managing the Biller Catalog and no biller exists with code "UNKNOWNCO", 

   - When the Admin attempts to add service "Water bills" under biller "UNKNOWNCO", 

   - Then the system shall reject the request with a 404 Not Found error stating the specified biller was not found, and create no service. 

- **Scenario 6: Unauthorized role attempts to add a biller or service** 

   - Given an authenticated user without Admin privileges (such as a Customer, Agent, or Support Employee) is signed in, 

   - When the unauthorized user attempts to add biller "GasCo" or a new service under "ElectroCo", 

   - Then the system shall reject the request with a 403 Forbidden authorization error, and leave the Biller Catalog unchanged. 

### **US-06b (FR-6) — Priority: Must** 

##### **As a Admin,** 

**I want to edit an existing biller or service in the Biller Catalog, So that PayLink keeps biller details, required customer inputs, and payment amount limits accurate as utility requirements change.** 

##### **Acceptance Criteria:** 

- **Scenario 1: Successfully edit an existing service's required input fields and amount limits** 

   - Given an authenticated Admin is managing the Biller Catalog, active biller "TopUpNet" has active service "Mobile top-up" (ID "SVC-301") configured with required input field "phone number", minimum 5.00 EGP, and maximum 10,000.00 EGP within platform bounds (5.00 EGP to 10,000.00 EGP), 

   - When the Admin updates service "SVC-301" to minimum 10.00 EGP, maximum 5,000.00 EGP, and required input fields ("phone number", "operator plan") with a change reason, 

   - Then the system shall persist the updated configuration for subsequent inquiries and payments, leave all previously completed or in-progress payments unaffected, write an immutable audit log entry with before/after values, and return confirmation of the update. 

- **Scenario 2: Successfully edit an existing biller's details** 

   - Given an authenticated Admin is managing the Biller Catalog and active biller "ElectroCo" (code "ELECTROCO") has active service "Electricity bills", 

   - When the Admin updates biller "ELECTROCO"'s display name from "ElectroCo" to "ElectroCo Egypt" with a change reason, 

   - Then the system shall display "ElectroCo Egypt" in the Biller Catalog, preserve its "active" status and "Electricity bills" service configuration, write an immutable audit 
 

log entry, and return confirmation. 

- **Scenario 3: Reject edit with invalid min/max amounts or missing required input fields** 

   - Given an authenticated Admin is managing the Biller Catalog and active service "SVC-301" has minimum 5.00 EGP, maximum 10,000.00 EGP, and required input field "phone number", 

   - When the Admin attempts to update "SVC-301" with invalid values (minimum 1,000.00 EGP > maximum 500.00 EGP, minimum 2.00 EGP below 5.00 EGP floor, maximum 12,000.00 EGP above 10,000.00 EGP ceiling, or removing all required input fields), 

   - Then the system shall reject the update with a 400 Bad Request validation error identifying each invalid attribute, and retain "SVC-301"'s previous configuration intact. 

- **Scenario 4: Reject edit of a non-existent biller or service** 

   - Given an authenticated Admin is managing the Biller Catalog and neither biller "UNKNOWNCO" nor service "SVC-999" exists, 

   - When the Admin attempts to edit biller "UNKNOWNCO" or service "SVC-999", 

   - Then the system shall reject the request with a 404 Not Found error stating the biller or service was not found. 

- **Scenario 5: Unauthorized role attempts to edit a biller or service** 

   - Given an authenticated user without Admin privileges (Customer, Agent, or Support Employee) is signed in and active service "SVC-301" has bounds 5.00 EGP to 10,000.00 EGP, 

   - When the unauthorized user attempts to edit biller "ELECTROCO" or service "SVC-301", 

   - Then the system shall reject the request with a 403 Forbidden authorization error and leave all catalog configurations unchanged. 

### **US-06c (FR-6) — Priority: Must** 

**As a Admin,** 

**I want to disable an active biller or service in the Biller Catalog, So that customers are prevented from submitting new inquiries or payments to unavailable or retired utility offerings without disrupting other billers or historical records.** 

##### **Acceptance Criteria:** 

##### **•  Scenario 1: Successfully disable an active service** 

- Given an authenticated Admin is managing the Biller Catalog and active biller "AquaCo" has active service "Water bills" (ID "SVC-201"), 

- When the Admin disables service "SVC-201" with a change reason, 

- Then the system shall transition "SVC-201" from "active" to "disabled", reject all new bill inquiries and payment requests for "SVC-201" with a clear service-unavailable error, allow any in-progress payments (e.g., in SentToBiller or 
 

Unknown) to complete their normal lifecycle, preserve all historical records, record an immutable audit log entry, and return confirmation. 

- **Scenario 2: Successfully disable an active biller** 

   - Given an authenticated Admin is managing the Biller Catalog and active biller "AquaCo" (code "AQUACO") has active services while "ElectroCo" and "TopUpNet" are also active, 

   - When the Admin disables biller "AQUACO" with a change reason, 

   - Then the system shall transition "AQUACO" from "active" to "disabled", reject new inquiries and payments for any service under "AQUACO", keep "ElectroCo" and "TopUpNet" completely unaffected, preserve all historical and in-progress "AQUACO" payments, record an immutable audit log entry, and return confirmation. 

##### **•  Scenario 3: Attempt to disable a biller or service that is already disabled** 

- Given an authenticated Admin is managing the Biller Catalog and biller "NetCo" (or service "SVC-401") already has status "disabled", 

- When the Admin attempts to disable "NetCo" (or service "SVC-401"), 

- Then the system shall reject the request with a 409 Conflict error stating the biller or service is already disabled, and its status shall remain "disabled". 

##### **•  Scenario 4: Attempt to disable a non-existent biller or service** 

- Given an authenticated Admin is managing the Biller Catalog and neither biller "UNKNOWNCO" nor service "SVC-999" exists, 

- When the Admin attempts to disable biller "UNKNOWNCO" or service "SVC-999", 

- Then the system shall reject the request with a 404 Not Found error stating the biller or service was not found. 

##### **•  Scenario 5: Unauthorized role attempts to disable a biller or service** 

- Given an authenticated user without Admin privileges (Customer, Agent, or Support Employee) is signed in and biller "AquaCo" and service "SVC-201" are "active", 

- When the unauthorized user attempts to disable biller "AquaCo" or service "SVC-201", 

- Then the system shall reject the request with a 403 Forbidden authorization error and keep both "AquaCo" and "SVC-201" in "active" status. 

### **US-07 (FR-7) — Priority: Must** 
 

##### **As a Customer,** 

**I want to view the list of available billers along with the input fields each requires, So that I know which utility bills are supported on PayLink and can prepare the exact customer reference details needed before inquiring or paying.** 

##### **Acceptance Criteria:** 

- **Scenario 1: Customer views active billers and their required input fields** 

   - Given an authenticated Customer (ID "CUST-1001", "basic" verification level) is signed in, and the Biller Catalog contains active billers "ElectroCo" (active service "Electricity bills", required input "meter number", 5.00 to 10,000.00 EGP), "AquaCo" (active service "Water bills", required input "account number", 5.00 to 10,000.00 EGP), and "TopUpNet" (active service "Mobile top-up", required input "phone number", 5.00 to 10,000.00 EGP), 

   - When the Customer requests the list of billers, 

   - Then the system shall return all three active billers ("ElectroCo", "AquaCo", and "TopUpNet") with each active service name, required input field schema ("meter number", "account number", "phone number"), live-inquiry capability flag, and configured minimum and maximum payment amounts (5.00 EGP to 10,000.00 EGP). 

- **Scenario 2: Disabled billers and disabled services are excluded from the Customer's view** 

   - Given an authenticated Customer (ID "CUST-1001") is signed in, and the Biller Catalog contains active biller "ElectroCo" (active service "Electricity bills"), active biller "TopUpNet" (active service "Mobile top-up" and disabled service "Postpaid mobile"), disabled biller "AquaCo", and active biller "NetCo" (whose only service "Internet bills" is disabled), 

   - When the Customer requests the list of billers, 

   - Then the system shall return only "ElectroCo" (with "Electricity bills") and "TopUpNet" (with only "Mobile top-up"), excluding disabled biller "AquaCo", disabled service "Postpaid mobile", and biller "NetCo" (which has zero active services). 

- **Scenario 3: No active billers are available in the Biller Catalog** 

   - Given an authenticated Customer (ID "CUST-1001") is signed in, and the Biller Catalog contains zero active billers (either none configured or all disabled), 

   - When the Customer requests the list of billers, 

   - Then the system shall return a 200 OK response containing an empty biller list with an informational message indicating no billers are currently available. 

- **Scenario 4: Unauthenticated user attempts to view the list of billers** 

   - Given a requester is not authenticated with a valid PayLink session token, 

   - When the unauthenticated user attempts to request the list of billers, 

   - Then the system shall reject the request with a 401 Unauthorized authentication error and return no Biller Catalog data. 
 

### **US-08 (FR-8) — Priority: Must** 

##### **As a Customer,** 

**I want to run a bill inquiry and see the bill amount, service fee, and total amount before paying, So that I can review the exact payable cost of a bill before authorizing a wallet payment.** 

##### **Acceptance Criteria:** 

- **Scenario 1: Successful live bill inquiry with fee and total calculation** 

   - Given an active, authenticated Customer selects an active live biller (such as ElectroCo with valid meter number "MTR-1001" or AquaCo with valid account number) and no active promotion overrides the standard fee, 

   - When the Customer submits a bill inquiry and ElectroCo returns a bill amount of 350.00 EGP within the 10-second timeout, 

   - Then the system shall return a read-only inquiry preview showing bill amount 350.00 EGP, applicable service fee 2.50 EGP, and total payable 352.50 EGP in exact decimal format without placing any wallet hold or debiting funds. 

- **Scenario 2: Promotional fee applied during an active promotion period** 

   - Given an authenticated Customer runs a valid live bill inquiry for a biller that has an active promotion period covering the current UTC timestamp, 

   - When the bill amount is returned by the biller, 

   - Then the system shall calculate and display the service fee as 0.00 EGP and set the total payable equal to the exact bill amount. 

- **Scenario 3: Biller has no live inquiry support (batch-only biller)** 

   - Given a Customer selects a biller configured for batch processing without live inquiry support (such as NetCo), 

   - When the Customer attempts to run a live bill inquiry, 

   - Then the system shall reject the live inquiry with a 400 Bad Request / unsupported-operation error indicating live inquiry is not supported for that biller, making zero wallet balance changes. 

- **Scenario 4: Biller or service is disabled, missing adapter, or inquiry times out / fails** 

   - Given a Customer submits a bill inquiry for a disabled biller/service, a biller without a registered integration adapter, provides missing/invalid required input fields, or the live biller returns an error or fails to respond within the 10-second timeout, 

   - When the inquiry is processed, 

   - Then the system shall reject or abort the inquiry with a clear customer-safe reason (without leaking raw biller protocol errors), display no confirmed payable total, and leave the Customer's available and held balances unchanged. 
 

### **US-09 (FR-9) — Priority: Must** 

##### **As a Customer,** 

**I want to pay a bill from my digital wallet, So that I can settle my utility bills conveniently with guaranteed financial accuracy and clear status feedback.** 

##### **Acceptance Criteria:** 

- **Scenario 1: Successful immediate bill payment from wallet** 

   - Given an active, unblocked Customer has 1,000.00 EGP available balance and 0.00 EGP held balance, has not exceeded the 5,000.00 EGP basic daily limit or velocity limit, and submits a 350.00 EGP ElectroCo bill payment (2.50 EGP fee, 352.50 EGP total) with a unique idempotency key, 

   - When the Customer initiates the payment and ElectroCo confirms within the 10-second timeout, 

   - Then the payment shall transition Initiated → FundsHeld → SentToBiller → Completed, the wallet available balance shall decrease by 352.50 EGP to 647.50 EGP with 0.00 EGP held, corresponding append-only ledger and immutable audit entries shall be recorded, PayLink's 2.50 EGP fee income shall be credited, and SMS and push receipt notifications shall be dispatched. 

##### **•  Scenario 2: Insufficient available wallet balance** 

- Given an active Customer has 200.00 EGP available balance and 0.00 EGP held balance, and attempts a 350.00 EGP bill plus 2.50 EGP service fee (352.50 EGP total payable), 

- When the Customer submits the payment, 

- Then the payment shall transition Initiated → Rejected with a clear insufficient-balance reason, zero funds shall be held or debited (available balance remains 200.00 EGP), no biller request shall be dispatched, and zero ledger entries shall be created. 

##### **•  Scenario 3: Biller refuses payment after funds are held** 

- Given a Customer has 1,000.00 EGP available balance and passes all fraud and balance checks so 352.50 EGP moves to held balance (647.50 EGP available, 352.50 EGP held), 

- When the biller (such as AquaCo) explicitly refuses the payment with an error code, 

- Then the payment shall transition SentToBiller → Failed → Refunded, the 352.50 EGP hold shall be released back to available balance (1,000.00 EGP available, 0.00 EGP held) with ledger and audit entries, and the Customer shall receive SMS and push notifications with a clear customer-safe failure reason. 

##### **•  Scenario 4: Biller times out with no response within 10 seconds** 

- Given a Customer has 1,000.00 EGP available balance and 352.50 EGP is moved to held balance (647.50 EGP available, 352.50 EGP held), 

- When the live biller does not respond within the configured 10-second timeout, 

- Then the payment shall transition SentToBiller → Unknown, the 352.50 EGP shall remain locked in held balance (647.50 EGP available, 352.50 EGP held) with zero 
 

automatic refund, scheduled re-queries shall be enqueued, and the Customer shall be informed that the payment is currently being processed. 

- **Scenario 5: Payment amount outside single-payment limits, exceeds daily limit, or account is blocked** 

   - Given a Customer's account is blocked, or the bill amount is outside the configured 5.00 EGP minimum to 10,000.00 EGP maximum single-payment range (or effective service bounds), or adding the bill amount to today's completed and in-flight bill amounts exceeds the account's daily limit, 

   - When the Customer attempts to pay the bill, 

   - Then the payment shall transition Initiated → Rejected with a specific rejection reason, no biller call shall be made, and the wallet's available and held balances shall remain unchanged. 

### **US-10 (FR-10) — Priority: Must** 

##### **As a Customer,** 

**I want to have a repeated payment request with the same idempotency key return the original result,** 

**So that I am never charged twice for one bill when my mobile app retries a request over a slow or unstable network.** 

##### **Acceptance Criteria:** 

- **Scenario 1: Duplicate request after the payment is Completed** 

   - Given an active, unblocked Customer "CUST-1001" had 1,000.00 EGP available and 0.00 EGP held, and has already submitted a 350.00 EGP ElectroCo payment (2.50 EGP fee, 352.50 EGP total) with idempotency key "IDK-0001" that reached Completed with reference "PAY-20261123-0001", 

   - When the Customer's app resends the identical payment request with idempotency key "IDK-0001", 

   - Then the system shall return the original result (reference "PAY-20261123-0001", state Completed, total 352.50 EGP), create no new payment, hold, or ledger entry, send no duplicate SMS or push notification, and keep the wallet at 647.50 EGP available and 0.00 EGP held. 

- **Scenario 2: Duplicate request while the original payment is still in progress** 

   - Given a payment with idempotency key "IDK-0002" is currently in FundsHeld, SentToBiller, or Unknown with 352.50 EGP held (647.50 EGP available), 

   - When the identical request is sent again with idempotency key "IDK-0002", 

   - Then the system shall return the original payment reference and its current in-progress state without placing a second hold or sending a second request to the biller, keeping the wallet at 647.50 EGP available and 352.50 EGP held. 
 

- **Scenario 3: Duplicate request after the original payment was Rejected or Failed** 

   - Given a payment with idempotency key "IDK-0003" ended in Rejected (insufficient balance) or Failed/Refunded (biller refusal), and the Customer's wallet has since been topped up to 1,000.00 EGP, 

   - When the same request is sent again with idempotency key "IDK-0003", 

   - Then the system shall return the original recorded result with its original state and reason without creating a new payment or debiting funds; retrying after a terminal failure requires a new idempotency key. 

- **Scenario 4: Two identical requests arrive at the same moment** 

   - Given a Customer has 1,000.00 EGP available and no payment exists yet for idempotency key "IDK-0004", 

   - When two identical requests carrying idempotency key "IDK-0004" for the same 350.00 EGP ElectroCo bill arrive concurrently, 

   - Then the system shall enforce a database unique constraint on (account_id, idempotency_key) so exactly one payment is created and charged 352.50 EGP once (647.50 EGP available after completion), and both callers receive the same payment reference and result. 

##### **•  Scenario 5: Same idempotency key sent with different payment details** 

- Given a payment with idempotency key "IDK-0005" already exists for a 350.00 EGP ElectroCo bill (meter number "MTR-1001"), 

- When a request with the same idempotency key "IDK-0005" is submitted with a different bill amount (e.g., 500.00 EGP), biller, or customer reference (detected via cryptographic request-payload hash comparison), 

- Then the system shall reject the request with a 422 Unprocessable Entity / 409 Conflict error stating the idempotency key was already used with different payment details, leaving the original payment and wallet balances unchanged. 

##### **•  Scenario 6: Payment request without an idempotency key** 

- Given an active Customer with sufficient available balance, 

- When the Customer submits a payment request with a missing, empty, or whitespace-only idempotency key, 

- Then the system shall reject the request with a 400 Bad Request validation error stating an idempotency key is mandatory, creating no payment and holding or debiting zero funds. 

##### **•  Scenario 7: Different idempotency keys for otherwise identical payments** 

- Given a Customer has 1,000.00 EGP available and has completed a 350.00 EGP ElectroCo payment with idempotency key "IDK-0006", 

- When the Customer submits another 350.00 EGP ElectroCo payment for the same meter number using a distinct idempotency key "IDK-0007", 

- Then the system shall process it as a new, independent payment with its own reference and charge 352.50 EGP again, subject to normal limit and fraud checks. 
 

### **US-11 (FR-11) — Priority: Must** 

**As a System,** 

**I want to move every payment exclusively through the allowed lifecycle state transitions,** 

**So that payment states remain trustworthy, money is never released or charged via an illegal state change, and support can rely on the recorded transition history.** 

##### **Acceptance Criteria:** 

##### **•  Scenario 1: Successful payment follows the full happy path** 

- Given an active, unblocked Customer "CUST-1001" has 1,000.00 EGP available and 0.00 EGP held, and submits a 350.00 EGP ElectroCo payment (2.50 EGP fee, 352.50 EGP total) that passes all fraud checks, 

- When the payment is processed and ElectroCo confirms within 10 seconds, 

- Then the payment shall transition strictly in order Initiated → FundsHeld → SentToBiller → Completed, exist in exactly one state at any instant, persist every transition with its UTC timestamp and trigger event, and expose the final state Completed to the Customer. 

##### **•  Scenario 2: Payment rejected before funds are held** 

   - Given a Customer has 200.00 EGP available and submits a 352.50 EGP payment, or fails a fraud check (daily limit, single-payment limit, velocity rule, or blocked account), 

   - When the payment is evaluated in state Initiated, 

   - Then the payment shall transition Initiated → Rejected with a clear reason, never enter FundsHeld or SentToBiller, and treat Rejected as a terminal state. 

- **Scenario 3: Biller refusal leads to Failed and then Refunded** 

   - Given a payment of 352.50 EGP is in SentToBiller with 352.50 EGP held (647.50 EGP available), 

   - When AquaCo refuses the payment with an error code, 

   - Then the payment shall transition SentToBiller → Failed, release the hold, and transition Failed → Refunded (restoring 1,000.00 EGP available and 0.00 EGP held), with Refunded treated as a terminal state. 

- **Scenario 4: Timeout leads to Unknown and later resolves** 

   - Given a payment of 352.50 EGP is in SentToBiller and ElectroCo does not respond within 10 seconds, 

   - When the timeout expires, 

   - Then the payment shall transition SentToBiller → Unknown with 352.50 EGP remaining held and zero automatic refund; if the biller later confirms (via callback, re-query, or settlement file) it shall transition Unknown → Completed, and if the biller explicitly refuses or a complete settlement file lacks the payment it shall transition Unknown → Failed → Refunded. 

##### **•  Scenario 5: Illegal transition is rejected** 

- Given payments exist in states Initiated, FundsHeld, SentToBiller, and Unknown, 
 

   - When any internal process or external event attempts a transition not defined in the state machine (such as Initiated → SentToBiller, FundsHeld → Completed, SentToBiller → Refunded, or Unknown → Refunded directly), 

   - Then the State pattern implementation shall reject the transition with an illegal-state-transition error, preserve the current state, write zero ledger entries, and log the rejected attempt. 

- **Scenario 6: Final states cannot change via normal payment events** 

   - Given payments exist in terminal states Completed, Rejected, or Refunded, 

   - When a late biller callback, delayed re-query result, or duplicate event attempts to mutate their state (such as a late 'failed' callback on a Completed payment), 

   - Then the system shall leave the state and balances unchanged, create zero ledger entries, and log the event (flagging conflicting outcomes for Support review). The sole documented exception out of Completed is a Support-approved post-completion refund under FR-27 (US-27b). 

- **Scenario 7: Two conflicting outcomes arrive at the same moment** 

   - Given a payment is in Unknown with 352.50 EGP held, 

   - When a biller confirmation (e.g., callback) and a biller refusal (e.g., re-query) arrive concurrently for the same payment, 

   - Then the system shall serialize state transitions via optimistic or pessimistic locking on the payment record so only the first committed outcome is applied (Unknown → Completed or Unknown → Failed), the second conflicting event is ignored, logged, and flagged for Support review, and the payment is never both charged and refunded. 

### **US-12a (FR-12) — Priority: Must** 

**As a System,** 

**I want to place a hold on the total payment amount in the customer's wallet before dispatching the payment request to the biller,** 

**So that sufficient funds are atomically reserved and cannot be double-spent while awaiting biller confirmation.** 

##### **Acceptance Criteria:** 

- **Scenario 1: Funds held before calling the biller** 

   - Given a Customer has an active wallet with 500.00 EGP available balance and 0.00 EGP held balance, and initiates a 350.00 EGP electricity bill payment plus 2.50 EGP service fee (total 352.50 EGP) that passes all fraud and limit checks, 

   - When the payment transitions from Initiated to FundsHeld prior to calling ElectroCo, 

   - Then the system shall commit the 352.50 EGP hold ledger entry (updating computed balances to 147.50 EGP available and 352.50 EGP held) before initiating any outbound HTTP/SOAP call to ElectroCo and transitioning to SentToBiller. 

- **Scenario 2: Insufficient available funds prevents hold and biller call** 

   - Given a Customer has an active wallet with 200.00 EGP available balance and 0.00 EGP held balance, and initiates a payment totaling 352.50 EGP, 
 

   - When the system evaluates available funds before placing a hold, 

   - Then the payment shall transition Initiated → Rejected with an insufficient-balance reason, place no hold (available remains 200.00 EGP, held remains 0.00 EGP), and send zero requests to the biller. 

- **Scenario 3: Concurrent payment requests exceeding available balance** 

   - Given a Customer has an active wallet with 400.00 EGP available balance and two concurrent payment requests of 352.50 EGP each arrive simultaneously, 

   - When the system executes the atomic hold step for both requests, 

   - Then the first request shall commit the 352.50 EGP hold (leaving 47.50 EGP available and 352.50 EGP held) and proceed to SentToBiller, while the second request shall fail the funds check, transition to Rejected, and never call the biller. 

### **US-12b (FR-12) — Priority: Must** 

**As a System,** 

**I want to release held funds back to the customer's available wallet balance when a payment is confirmed failed,** 

**So that customers never lose money on unsuccessful bill payments while protecting PayLink against premature refunds.** 

##### **Acceptance Criteria:** 

- **Scenario 1: Held funds released immediately when biller refuses payment** 

   - Given a payment of 352.50 EGP (350.00 EGP water bill + 2.50 EGP service fee) is in SentToBiller with 352.50 EGP in held balance and 147.50 EGP in available balance, 

   - When AquaCo refuses the payment with an error code and the payment transitions SentToBiller → Failed, 

   - Then the system shall immediately append a hold-release ledger entry returning 352.50 EGP to available balance (restoring 500.00 EGP available and 0.00 EGP held), record an audit entry, and transition the payment Failed → Refunded. 

- **Scenario 2: Held funds remain locked while payment is in Unknown state** 

   - Given a payment of 352.50 EGP is in SentToBiller with 352.50 EGP held and 147.50 EGP available, 

   - When ElectroCo does not respond within the 10-second timeout and the payment transitions SentToBiller → Unknown, 

   - Then the 352.50 EGP shall remain strictly locked in held balance (147.50 EGP available, 352.50 EGP held) with zero automatic refund unless a subsequent explicit biller refusal (via re-query or callback) or complete nightly settlement file confirms non-receipt and transitions the payment to Failed. 

- **Scenario 3: Held funds released after Unknown payment is confirmed failed** 

   - Given a payment of 352.50 EGP is in Unknown with 352.50 EGP held and 147.50 EGP available, 

   - When a subsequent explicit biller refusal or complete nightly reconciliation confirms the biller did not receive the payment and transitions the payment Unknown → Failed, 
 

- Then the system shall append a hold-release ledger entry restoring available balance to 500.00 EGP and held balance to 0.00 EGP, write an audit entry, and transition the payment Failed → Refunded. 

### **US-13 (FR-13) — Priority: Must** 

**As a System,** 

**I want to move a payment to Unknown when a live biller does not answer within the timeout and re-query it on a configurable retry schedule, So that customers are neither charged for a payment the biller never received nor prematurely refunded for one the biller actually processed.** 

##### **Acceptance Criteria:** 

##### **•  Scenario 1: Timeout moves the payment to Unknown** 

- Given a Customer "CUST-1001" has 1,000.00 EGP available and 0.00 EGP held, and a 350.00 EGP ElectroCo payment (2.50 EGP fee, 352.50 EGP total) is in SentToBiller with 352.50 EGP held (647.50 EGP available), 

- When ElectroCo does not answer within the configured 10-second live biller timeout, 

- Then the payment shall transition SentToBiller → Unknown, keep 352.50 EGP in held balance with zero automatic refund, inform the Customer that the payment is being processed, and schedule the first re-query for 1 minute after the timeout timestamp. 

##### **•  Scenario 2: Re-query confirms the payment** 

- Given a payment of 352.50 EGP is in Unknown with 352.50 EGP held and the 1-minute re-query executes, 

- When ElectroCo responds that it received and paid the bill, 

- Then the payment shall transition Unknown → Completed, convert the 352.50 EGP hold into a final charge (647.50 EGP available, 0.00 EGP held), credit PayLink's 2.50 EGP fee income (and any agent commission if agent-assisted), record ledger and audit entries, send SMS and push receipts, and cancel all remaining scheduled re-queries. 

##### **•  Scenario 3: Re-query is inconclusive, so the next scheduled re-query runs** 

   - Given a payment is in Unknown and the biller returns no answer, a "pending" status, or a live "no record yet" response during a re-query, 

   - When the 1-minute re-query concludes without a definitive confirmation or explicit refusal, 

   - Then the payment shall remain in Unknown with the hold unchanged, and the remaining configured re-queries shall execute at 5 minutes and 15 minutes from the original timeout timestamp, each logged in payment history with its UTC timestamp and outcome. 

- **Scenario 4: Re-query receives an explicit biller refusal** 

   - Given an AquaCo payment of 202.50 EGP is in Unknown with 202.50 EGP held, 
 

- When a scheduled re-query returns an explicit refusal/rejected status from AquaCo confirming the payment was not accepted, 

- Then the payment shall transition Unknown → Failed → Refunded, release the 202.50 EGP hold to available balance, record ledger and audit entries, send SMS and push failure notifications with a clear reason, and cancel remaining re-queries. (A live 'no record yet' response is treated as inconclusive per Scenario 3 and never triggers an immediate refund.) 

##### **•  Scenario 5: All 3 re-queries are inconclusive** 

- Given a payment of 352.50 EGP is in Unknown and all 3 scheduled re-queries at 1, 5, and 15 minutes returned no answer, "pending", or "no record yet", 

- When the 3rd re-query finishes inconclusively, 

- Then the system shall schedule zero additional re-queries, keep the payment in Unknown with 352.50 EGP held and zero automatic refund, and defer final resolution to an authenticated late callback or nightly settlement-file reconciliation. 

##### **•  Scenario 6: Re-query call itself fails due to a technical error** 

- Given a payment is in Unknown and the biller is unreachable or returns a 5xx/network error during a scheduled re-query, 

- When the re-query attempt fails, 

- Then the attempt shall count as one of the 3 configured retries, the payment shall remain in Unknown with the hold unchanged, and the technical error shall be recorded in the payment history. 

##### **•  Scenario 7: Biller answers before the timeout** 

- Given a payment is in SentToBiller and ElectroCo returns "paid" at 9 seconds (within the 10-second timeout), 

- When the confirmation is received before timeout expiry, 

- Then the payment shall transition SentToBiller → Completed directly, never enter Unknown, and schedule zero re-queries. 

##### **•  Scenario 8: Late biller answer arrives between re-queries** 

- Given a payment is in Unknown after the 1-minute re-query was inconclusive and before the 5-minute re-query runs, 

- When an authenticated late biller confirmation or explicit refusal arrives, 

- Then the payment shall transition immediately to Completed (or Failed → Refunded), cancel all remaining scheduled re-queries, and ignore and log any stale re-query result that arrives afterward. 

### **US-14 (FR-14) — Priority: Must** 
 

##### **As a System,** 

**I want to accept authenticated asynchronous callbacks from TopUpNet and ignore duplicates,** 

**So that a mobile top-up payment is completed or refunded exactly once, even when TopUpNet responds minutes later or delivers the same callback multiple times.** 

##### **Acceptance Criteria:** 

##### **•  Scenario 1: Callback 'success' completes the payment** 

- Given a Customer "CUST-1001" had 1,000.00 EGP available, and a 100.00 EGP TopUpNet mobile top-up (1.5% fee = 1.50 EGP, 101.50 EGP total) is in SentToBiller after TopUpNet replied "accepted" within 10 seconds, with 101.50 EGP held (898.50 EGP available), 

- When TopUpNet invokes the callback endpoint with a valid HMAC signature/shared secret and a "success" result for the payment reference, 

- Then the payment shall transition SentToBiller → Completed, convert the 101.50 EGP hold into a final charge (898.50 EGP available, 0.00 EGP held), credit PayLink's 1.50 EGP fee income (and any agent commission if applicable), record ledger and audit entries, and send SMS and push receipts. 

##### **•  Scenario 2: Callback 'failed' fails and refunds the payment** 

- Given a 100.00 EGP TopUpNet payment (101.50 EGP total) is in SentToBiller with 101.50 EGP held (898.50 EGP available), 

- When TopUpNet invokes the callback endpoint with a valid signature and a "failed" result, 

- Then the payment shall transition SentToBiller → Failed → Refunded, release the 101.50 EGP hold (restoring 1,000.00 EGP available and 0.00 EGP held), record ledger and audit entries, and send SMS and push notifications with a clear customer-safe failure reason. 

##### **•  Scenario 3: Duplicate 'success' callback is ignored** 

- Given a TopUpNet payment is already Completed from a prior "success" callback (898.50 EGP available, 0.00 EGP held), 

- When TopUpNet delivers the same authenticated "success" callback a second time, 

- Then the system shall acknowledge the callback idempotently (200 OK), keep the payment Completed once, create zero additional charges, fee credits, ledger entries, or notifications, and log the duplicate callback. 

##### **•  Scenario 4: Duplicate 'failed' callback is ignored** 

   - Given a TopUpNet payment is already Refunded from a prior "failed" callback (1,000.00 EGP available, 0.00 EGP held), 

   - When TopUpNet delivers the same authenticated "failed" callback again, 

   - Then the system shall acknowledge idempotently, perform no second release or refund (available remains 1,000.00 EGP), send no duplicate notification, and log the duplicate callback. 

- **Scenario 5: Conflicting callback after the payment is final** 

   - Given a TopUpNet payment is already in a terminal state Completed (or Refunded), 
 

- When TopUpNet sends an authenticated callback with the opposite outcome ("failed" for Completed, or "success" for Refunded), 

- Then the system shall leave the payment state and balances unchanged, create zero ledger entries, and log and flag the conflicting callback for Support Employee investigation. 

##### **•  Scenario 6: Two identical callbacks arrive at the same moment** 

- Given a TopUpNet payment is in SentToBiller with 101.50 EGP held, 

- When two identical authenticated "success" callbacks for the same payment arrive concurrently, 

- Then serialized locking on the payment record shall guarantee the payment completes exactly once (898.50 EGP available, 0.00 EGP held, one 1.50 EGP fee credit, one SMS/push pair), while the second callback is ignored and logged. 

##### **•  Scenario 7: Callback resolves a payment in Unknown** 

- Given a TopUpNet payment is in Unknown with 101.50 EGP held (898.50 EGP available), 

- When TopUpNet delivers an authenticated callback with "success" (or "failed"), 

- Then the payment shall transition Unknown → Completed (or Unknown → Failed → Refunded), settle or release the hold accordingly, and cancel all remaining scheduled re-queries. 

##### **•  Scenario 8: Callback for an unknown payment reference** 

- Given no payment exists with reference "PAY-99999999-9999", 

- When TopUpNet delivers an authenticated callback with "success" for that reference, 

- Then the system shall change no payment or wallet, create zero ledger entries, reject the callback with a 404 Not Found "payment not found" response, and log the event. 

##### **•  Scenario 9: Malformed, incomplete, or unauthenticated callback** 

- Given a TopUpNet payment is in SentToBiller with 101.50 EGP held, 

- When a callback arrives with a missing/invalid HMAC signature or shared secret, missing payment reference, missing result, or a result value other than "success" or "failed", 

- Then the system shall reject the callback with 401 Unauthorized (for invalid authentication) or 400 Bad Request (for invalid schema), keep the payment in SentToBiller with the hold unchanged, and log the rejected callback for security auditing. 
 

### **US-15 (FR-15) — Priority: Must** 

**As a System,** 

**I want to support payments to ElectroCo, AquaCo, and TopUpNet through one common payment flow despite differing protocols and formats, So that customers can pay any supported utility bill uniformly and PayLink can add or upgrade billers without modifying core domain modules.** 

##### **Acceptance Criteria:** 

- **Scenario 1: ElectroCo (REST/JSON) payment completes immediately** 

   - Given an active Customer "CUST-1001" has 1,000.00 EGP available and 0.00 EGP held, and ElectroCo is active with service "Electricity bills", 

   - When the Customer pays a 350.00 EGP bill for meter number "MTR-1001" (2.50 EGP fee, 352.50 EGP total) and the ElectroCo adapter confirms immediately (under 1 second), 

   - Then the payment shall transition Initiated → FundsHeld → SentToBiller → Completed, the wallet shall reflect 647.50 EGP available and 0.00 EGP held, and the Customer shall receive the standardized PayLink payment result (reference, biller, bill amount, fee, total, state, timestamp). 

- **Scenario 2: AquaCo (SOAP-style XML) payment completes despite slower response** 

   - Given an active Customer has 1,000.00 EGP available and AquaCo is active with service "Water bills", 

   - When the Customer pays a 200.00 EGP bill for account number "ACC-2001" (2.50 EGP fee, 202.50 EGP total) and the AquaCo XML adapter confirms after 3 seconds (within the 10-second timeout), 

   - Then the payment shall transition to Completed, the wallet shall reflect 797.50 EGP available and 0.00 EGP held, and the Customer shall receive the same standardized result schema as for any other biller. 

- **Scenario 3: TopUpNet (asynchronous REST/JSON) payment is accepted first and completed by callback** 

   - Given an active Customer has 1,000.00 EGP available and TopUpNet is active with service "Mobile top-up", 

   - When the Customer pays a 100.00 EGP top-up for phone number "+201001234567" (1.50 EGP fee, 101.50 EGP total) and TopUpNet replies "accepted" within 10 seconds, 

   - Then the payment shall stay in SentToBiller with 101.50 EGP held (898.50 EGP available), inform the Customer the payment is being processed, and upon receiving TopUpNet's authenticated "success" callback transition to Completed (898.50 EGP available, 0.00 EGP held). 

- **Scenario 4: AquaCo refuses with its own error code (e.g., overpayment)** 

   - Given an active Customer has 1,000.00 EGP available and a 200.00 EGP AquaCo payment (202.50 EGP total) is in SentToBiller with 202.50 EGP held, 
 

- When AquaCo refuses the payment with a biller-specific XML error code (such as "ERR_OVERPAYMENT" for exceeding the bill amount), 

- Then the AquaCo adapter shall map the error to a standardized PayLink refusal reason, transition the payment SentToBiller → Failed → Refunded, release the 202.50 EGP hold (1,000.00 EGP available, 0.00 EGP held), record the raw biller error code exclusively in internal payment history for Support, and notify the Customer with a clear customer-safe reason. 

##### **•  Scenario 5: Same customer-facing result for every biller** 

- Given an active Customer completes one payment each with ElectroCo, AquaCo, and TopUpNet, 

- When the Customer views each payment result and transaction history, 

- Then every payment shall expose the identical canonical fields (reference, biller, bill amount, service fee, total, state, UTC timestamp) in exact 2-decimal EGP format, fully hiding protocol differences (JSON vs. SOAP XML, field names, or piaster scaling). 

##### **•  Scenario 6: One biller's outage does not stop the others** 

- Given ElectroCo is unreachable or timing out while Customers "CUST-1001" and "CUST-1002" each have 1,000.00 EGP available, 

- When "CUST-1001" pays an ElectroCo bill and "CUST-1002" simultaneously pays an AquaCo bill (or TopUpNet top-up), 

- Then the ElectroCo payment shall transition to Unknown at 10 seconds with funds held, while the AquaCo (or TopUpNet) payment shall process normally with zero delay or failure caused by ElectroCo's outage (isolated via per-biller HTTP clients/timeouts). 

##### **•  Scenario 7: Biller rejects the customer's input during inquiry** 

- Given an active Customer selects an active biller (such as ElectroCo with unrecognized meter number "MTR-0000"), 

- When the Customer runs a bill inquiry, 

- Then the system shall reject the inquiry with a standardized customer-safe reason (e.g., "meter number not found"), display no payable total, and leave wallet balances unchanged. 

##### **•  Scenario 8: Optional NetCo is not integrated** 

- Given the optional NetCo batch CSV integration is not implemented or disabled in configuration, while ElectroCo, AquaCo, and TopUpNet are active, 

- When a Customer requests the biller catalog and pays through any of the three active billers, 

- Then NetCo shall not be offered for customer payment, and ElectroCo, AquaCo, and TopUpNet payments shall operate normally. 
 

### **US-16 (FR-16) — Priority: Must** 

**As a System,** 

**I want to calculate service fees according to runtime-configured fee rules and active promotion periods using exact decimal arithmetic, So that customers and PayLink are charged accurate, deterministic fees across all billers and promotions without floating-point rounding errors.** 

##### **Acceptance Criteria:** 

- **Scenario 1: Fixed fee for electricity or water outside a promotion period** 

   - Given an electricity or water biller (ElectroCo or AquaCo) has no active promotion period and the configured fixed fee is 2.50 EGP, 

   - When the system calculates the fee for a 350.00 EGP bill, 

   - Then the service fee shall equal 2.50 EGP and the total payable shall equal 352.50 EGP using exact decimal arithmetic. 

- **Scenario 2: Percentage fee with minimum floor and half-up rounding for mobile top-up** 

   - Given a mobile top-up biller (TopUpNet) has no active promotion period and the configured rule is 1.5% of the bill amount with a 1.00 EGP minimum floor, 

   - When fees are calculated for a 40.00 EGP top-up (1.5% = 0.60 EGP, below floor), a 200.00 EGP top-up (1.5% = 3.00 EGP), and a 75.00 EGP top-up (1.5% = 1.125 EGP), 

   - Then the system shall compute 1.00 EGP fee for 40.00 EGP (41.00 EGP total), 3.00 EGP fee for 200.00 EGP (203.00 EGP total), and 1.13 EGP fee for 75.00 EGP (76.13 EGP total, applying ROUND_HALF_UP to 0.01 EGP). 

- **Scenario 3: Tiered fee for internet at and above the 200.00 EGP threshold** 

   - Given an internet biller (such as NetCo) has no active promotion period and the configured tiered rule is 2.00 EGP up to and including 200.00 EGP, and 4.00 EGP strictly above 200.00 EGP, 

   - When fees are calculated for a 200.00 EGP bill and a 200.01 EGP bill, 

   - Then the 200.00 EGP bill shall incur a 2.00 EGP fee (202.00 EGP total) and the 200.01 EGP bill shall incur a 4.00 EGP fee (204.01 EGP total). 

- **Scenario 4: Zero fee during an active promotion period for the chosen biller** 

   - Given exactly one biller (e.g., ElectroCo) has an active promotion configured from 2026-11-01T00:00:00Z to 2026-11-30T23:59:59Z inclusive, while AquaCo is not promoted, 

   - When fees are calculated at 2026-11-15T12:00:00Z for a 350.00 EGP ElectroCo bill and a 350.00 EGP AquaCo bill, 

   - Then ElectroCo's service fee shall be 0.00 EGP (350.00 EGP total) while AquaCo's service fee shall remain 2.50 EGP (352.50 EGP total). 

- **Scenario 5: Promotion boundary outside start/end dates or unconfigured fee rule** 

   - Given a promotion period ended at 2026-10-31T23:59:59Z (or has not yet started), or a biller lacks a valid configured fee rule, 
 

- When a fee calculation is invoked outside the promotion window or with missing/invalid fee configuration, 

- Then standard non-promotional fee rules shall apply outside the active window, and a missing/invalid fee configuration shall abort the calculation with a clear configuration error without placing any hold or debiting funds. 

### **US-17a (FR-17) — Priority: Should** 

**As a Agent,** 

**I want to submit a bill payment on behalf of a customer through my PayLink terminal,** 

**So that customers without app access or personal wallet balances can pay utility bills at a local shop.** 

##### **Acceptance Criteria:** 

##### **•  Scenario 1: Successful agent-assisted bill payment** 

- Given an active, unblocked authenticated Agent has 2,000.00 EGP available balance and 0.00 EGP held balance in the Agent's funding wallet (subject to the 30,000.00 EGP verified daily limit and 5.00 to 10,000.00 EGP single-payment limit), and submits a 350.00 EGP ElectroCo bill payment (2.50 EGP fee, 352.50 EGP total) on behalf of a customer (optionally providing the customer's mobile number for receipt delivery) with a unique idempotency key, 

- When the Agent initiates the payment and ElectroCo confirms within 10 seconds, 

- Then the payment shall transition Initiated → FundsHeld → SentToBiller → Completed, 352.50 EGP shall be debited from the Agent's wallet (leaving 1,647.50 EGP available prior to commission credit and 0.00 EGP held), append-only ledger and immutable audit entries shall record the Agent ID, and receipt notifications shall be dispatched to the provided customer contact (or Agent terminal confirmation). 

##### **•  Scenario 2: Insufficient available funds or limit/account check failure** 

- Given an Agent initiates a 352.50 EGP payment on behalf of a customer, and either the Agent's funding wallet has only 200.00 EGP available, the Agent account is blocked, or single-payment (5.00 to 10,000.00 EGP) or daily limits (30,000.00 EGP) are exceeded, 

- When the Agent submits the payment, 

- Then the payment shall transition Initiated → Rejected with a specific rejection reason, zero funds shall be held or debited (200.00 EGP remains available), and zero requests shall be sent to the biller. 

##### **•  Scenario 3: Biller refuses payment after funds are held** 

- Given 352.50 EGP has been placed in held balance (1,647.50 EGP available, 352.50 EGP held) in the Agent's wallet for an Agent-initiated payment, 

- When the biller refuses the payment and it transitions SentToBiller → Failed, 

- Then the payment shall transition Failed → Refunded, release 352.50 EGP back to the Agent's available balance (2,000.00 EGP available, 0.00 EGP held), credit zero commission, record ledger and audit entries, and send failure notifications. 
 

### **US-17b (FR-17) — Priority: Should** 

**As a System,** 

**I want to calculate and credit the agent's commission to the agent's wallet when an agent-initiated payment completes, So that agents are compensated accurately and transparently for collecting and processing customer bill payments.** 

##### **Acceptance Criteria:** 

##### **•  Scenario 1: Commission credited on completed agent payment** 

- Given an Agent-initiated bill payment with a 2.50 EGP service fee reaches Completed, and the configured agent commission rate is 40% of the service fee, 

- When the system settles the completed payment, 

- Then the system shall compute 40% of 2.50 EGP = 1.00 EGP using exact decimal arithmetic (ROUND_HALF_UP to 0.01 EGP), append a +1.00 EGP commission credit ledger entry to the Agent's wallet available balance, record PayLink's net fee income of 1.50 EGP (2.50 EGP gross fee minus 1.00 EGP commission expense), and write an immutable audit log entry. 

##### **•  Scenario 2: Zero commission during a zero-fee promotion period** 

   - Given an Agent-initiated bill payment completes for a biller during an active zero-fee promotion period (service fee = 0.00 EGP), 

   - When the system calculates the 40% agent commission, 

   - Then the commission shall be 0.00 EGP and no positive commission credit shall be posted to the Agent's wallet. 

- **Scenario 3: No commission credited when payment fails, is rejected, or remains Unknown** 

   - Given an Agent-initiated bill payment is in Initiated, FundsHeld, SentToBiller, Unknown, Rejected, Failed, or Refunded, 

   - When the payment is in any non-Completed state, 

   - Then zero commission shall be credited to the Agent's wallet. 

### **US-18 (FR-18) — Priority: Must** 

**As a System,** 

**I want to reject payments outside the configured single-payment limits or exceeding the daily payment limit with a clear reason,** 

**So that PayLink enforces configured spending controls and protects customers and the platform from unauthorized or excessive outflows.** 

##### **Acceptance Criteria:** 

- **Scenario 1: Payment within single-payment and daily limits** 

   - Given an unblocked basic Customer has a 5,000.00 EGP daily limit, 0.00 EGP in completed or in-flight bill amounts today (Africa/Cairo local date), single-payment bounds of 5.00 EGP minimum to 10,000.00 EGP maximum (evaluated on bill amount), and sufficient wallet balance for a 350.00 EGP bill plus 2.50 EGP fee (352.50 EGP total), 
 

   - When the payment is evaluated against payment limits, 

   - Then the payment shall pass limit checks and proceed in the payment flow. 

- **Scenario 2: Payment outside single-payment limits (below minimum or above maximum)** 

   - Given an unblocked verified Customer has a 30,000.00 EGP daily limit, 0.00 EGP paid today, sufficient wallet balance, and configured single-payment bounds of 5.00 EGP minimum and 10,000.00 EGP maximum, 

   - When a payment with a bill amount of 4.99 EGP (below minimum) or 10,000.01 EGP (above maximum) is submitted, 

   - Then the payment shall transition Initiated → Rejected with a specific reason stating the single-payment limit (5.00 EGP minimum or 10,000.00 EGP maximum) was violated, zero funds shall be held or debited, and zero requests shall be sent to the biller. 

- **Scenario 3: Payment exceeding basic account daily limit (including in-flight payments)** 

   - Given an unblocked basic Customer has a 5,000.00 EGP daily limit and already has 4,800.00 EGP in Completed plus in-flight (FundsHeld, SentToBiller, Unknown) bill amounts today (Africa/Cairo date), 

   - When an additional payment with a 300.00 EGP bill amount (bringing today's total to 5,100.00 EGP) is submitted, 

   - Then the payment shall transition Initiated → Rejected with a clear reason stating the 5,000.00 EGP basic daily payment limit would be exceeded, zero funds shall be held or debited, and no request shall be sent to the biller. 

- **Scenario 4: Verified account allowed above basic daily limit within verified daily limit** 

   - Given an unblocked verified Customer has a 30,000.00 EGP daily limit, 6,000.00 EGP in completed/in-flight bill amounts today, and sufficient wallet balance, 

   - When a 4,000.00 EGP bill payment (within the 10,000.00 EGP single-payment limit, bringing today's total to 10,000.00 EGP) is submitted, 

   - Then the payment shall pass daily limit validation and proceed in the payment flow. 

- **Scenario 5: Payment exceeding verified account daily limit** 

   - Given an unblocked verified Customer has a 30,000.00 EGP daily limit and 25,000.00 EGP in completed/in-flight bill amounts today, 

   - When a 5,000.01 EGP bill payment (within the 10,000.00 EGP single-payment limit, bringing today's total to 30,000.01 EGP) is submitted, 

   - Then the payment shall transition Initiated → Rejected with a clear reason stating the 30,000.00 EGP verified daily payment limit would be exceeded, zero funds shall be held or debited, and no request shall be sent to the biller. 
 

### **US-19 (FR-19) — Priority: Should** 

**As a System,** 

**I want to block an account for 10 minutes when more than 5 distinct payment requests occur from that account within a rolling 60-second window, So that PayLink mitigates rapid automated or abusive payment bursts and protects accounts from fraudulent activity.** 

##### **Acceptance Criteria:** 

- **Scenario 1: Payment rate at or within the 5-payments-per-60-seconds threshold** 

   - Given an unblocked account has recorded 4 distinct payment requests (deduplicated by idempotency key) within the past rolling 60 seconds and has sufficient wallet balance and limits for a 100.00 EGP payment, 

   - When a 5th distinct payment request is submitted within that same 60-second window, 

   - Then the account shall not be velocity-blocked and the 5th payment shall proceed through the remaining checks. 

- **Scenario 2: More than 5 payments in 60 seconds triggers a 10-minute block** 

   - Given an unblocked account has already recorded 5 distinct payment requests within the past rolling 60 seconds (e.g., between 12:00:00 and 12:00:45 UTC) and has sufficient balance and limits, 

   - When a 6th distinct payment request (exceeding 5 in 60 seconds) is submitted at 12:00:50 UTC, 

   - Then the system shall apply a temporary 10-minute velocity block on the account (active until 12:10:50 UTC), transition the 6th payment Initiated → Rejected with a clear velocity-limit reason, hold or debit zero funds, and write an immutable audit log entry recording the automated velocity block. 

- **Scenario 3: Payment attempted while account is in the 10-minute velocity block** 

   - Given an account is under an active velocity block from 12:00:50 to 12:10:50 UTC and has 1,000.00 EGP available balance, 

   - When a payment attempt is made at 12:05:00 UTC (before block expiry), 

   - Then the payment shall transition Initiated → Rejected with a clear reason stating the account is temporarily blocked (including expiry time), hold or debit zero funds, and send no request to the biller. 

- **Scenario 4: Payment attempted after the 10-minute velocity block expires** 

   - Given an account was velocity-blocked from 12:00:50 to 12:10:50 UTC with no manual Support block applied, and no new burst occurs, 

   - When a payment is submitted at 12:11:00 UTC (after the 10-minute window elapses), 

   - Then the expired temporary velocity block shall automatically clear and the payment shall not be rejected for velocity-block reasons. 
 

### **US-20 (FR-20) — Priority: Must** 

**As a Support Employee,** 

**I want to search for a payment using its unique PayLink reference to inspect its complete lifecycle history, So that I can quickly investigate customer inquiries, diagnose failed or pending transactions, and resolve payment disputes accurately.** 

##### **Acceptance Criteria:** 

- **Scenario 1: Successful search for a completed payment and its full history** 

   - Given an authenticated Support Employee (ID "SUP-501") is signed in, and payment "PAY-20261123-0001" exists for Customer "CUST-1001" (ElectroCo electricity bill, 350.00 EGP bill, 2.50 EGP fee, 352.50 EGP total, 0.00 EGP commission, Initiated → FundsHeld → SentToBiller → Completed), 

   - When the Support Employee searches by exact reference "PAY-20261123-0001" (trimmed, case-insensitive), 

   - Then the system shall return the complete read-only payment summary and chronological lifecycle history (all state transitions with UTC timestamps, all associated ledger entries, biller confirmation metadata, and SMS/push notification delivery statuses while omitting credentials/secrets) and write a read-access audit log entry recording SUP-501 and timestamp. 

- **Scenario 2: Successful search for a payment with timeout retries or failure and refund history** 

   - Given an authenticated Support Employee (ID "SUP-501") is signed in, and payment "PAY-20261123-0002" (AquaCo water bill, 200.00 EGP + 2.50 EGP fee = 202.50 EGP) timed out at 10 seconds, ran re-queries at 1 minute and 5 minutes, received AquaCo refusal "ERR_OVERPAYMENT", and released its hold (Initiated → FundsHeld → SentToBiller → Unknown → Failed → Refunded), 

   - When the Support Employee searches for "PAY-20261123-0002", 

   - Then the system shall return the current terminal state Refunded along with the complete chronological timeline: initial 202.50 EGP hold, 10-second timeout transition to Unknown, each re-query attempt and timestamp, raw AquaCo refusal code "ERR_OVERPAYMENT", hold-release ledger entry, and failure notification statuses. 

- **Scenario 3: Payment reference does not exist** 

   - Given an authenticated Support Employee (ID "SUP-501") is signed in and no payment exists with reference "PAY-99999999-9999" (or the reference belongs to a wallet top-up rather than a bill payment), 

   - When the Support Employee searches for "PAY-99999999-9999", 

   - Then the system shall return a 404 Not Found "payment not found" response with no payment details. 

- **Scenario 4: Missing or malformed payment reference input** 

   - Given an authenticated Support Employee (ID "SUP-501") is signed in, 
 

   - When the Support Employee submits a blank reference ("") or a malformed reference (e.g., "###" or a wildcard string not matching PAY-YYYYMMDD-NNNN), 

   - Then the system shall reject the search with a 400 Bad Request validation error requesting a valid exact PayLink payment reference. 

- **Scenario 5: Unauthorized role attempts to search a payment by reference** 

   - Given an authenticated user without Support Employee privileges (Customer, Agent, or Admin under least-privilege RBAC) is signed in, 

   - When the unauthorized user attempts to query the support payment lookup endpoint for "PAY-20261123-0001", 

   - Then the system shall reject the request with a 403 Forbidden authorization error and disclose no payment details. 

### **US-21a (FR-21) — Priority: Should** 

**As a Support Employee, I want to block a customer account with a documented reason, So that suspicious or high-risk activity is halted promptly and customer wallets are protected from unauthorized or abusive payments.** 

##### **Acceptance Criteria:** 

- **Scenario 1: Block an active customer account** 

   - Given an authenticated Support Employee is viewing an active Customer account (basic or verified) with 500.00 EGP available and 0.00 EGP held balance, 

   - When the Support Employee applies a manual block with a mandatory reason, 

   - Then the system shall set the account status to manually blocked (which does not auto-expire), reject all subsequent outgoing payment and top-up attempts, preserve read-only balance/history access, keep any in-flight held funds untouched until their lifecycle resolves, and write an immutable audit log entry capturing the Support Employee ID, timestamp, account ID, and reason. 

- **Scenario 2: Block an already manually blocked account** 

   - Given an authenticated Support Employee attempts to manually block a Customer account that is already manually blocked, 

   - When the block action is submitted, 

   - Then the system shall return a 409 Conflict status indicating the account is already manually blocked without corrupting prior block metadata or balances. (If the account only had a temporary 10-minute velocity block, applying a manual block escalates it to a persistent manual block.) 

##### **•  Scenario 3: Unauthorized role attempts to block an account** 

- Given a user without Support Employee privileges (Customer, Agent, Admin, or unauthenticated requester) attempts to block a Customer account, 

- When the block request is submitted, 

- Then the system shall reject the request with a 401 Unauthorized or 403 Forbidden error and leave the account status unchanged. 
 

### **US-21b (FR-21) — Priority: Should** 

**As a Support Employee, I want to unblock a blocked customer account with a documented reason, So that legitimate customers can resume normal bill payments once a security review or temporary restriction is resolved.** 

##### **Acceptance Criteria:** 

- **Scenario 1: Unblock a manually blocked or velocity-blocked customer account** 

   - Given an authenticated Support Employee is viewing a Customer account that is currently manually blocked or under an active 10-minute velocity block and has 500.00 EGP available balance, 

   - When the Support Employee unblocks the account with a mandatory reason, 

   - Then the system shall clear both any manual block and any active temporary velocity block, return account status to active so the Customer can resume payments within their tier's limits (5,000.00 EGP basic or 30,000.00 EGP verified daily limit; 5.00 to 10,000.00 EGP single-payment limit), and record an immutable audit log entry capturing the Support Employee ID, timestamp, and reason. 

- **Scenario 2: Unblock an account that is not currently blocked** 

   - Given an authenticated Support Employee attempts to unblock a Customer account that is already active and not blocked, 

   - When the unblock action is submitted, 

   - Then the system shall return a 409 Conflict response stating the account is not currently blocked while keeping the account active. 

- **Scenario 3: Unauthorized role attempts to unblock an account** 

   - Given a user without Support Employee privileges attempts to unblock a Customer account, 

   - When the unblock request is submitted, 

   - Then the system shall reject the request with a 401 Unauthorized or 403 Forbidden error and leave the account status unchanged. 

### **US-22 (FR-22) — Priority: Must** 

##### **As a System,** 

**I want to send both an SMS and a push notification to a customer whenever a payment completes or fails,** 

**So that the customer receives timely, clear confirmation of payment outcomes and wallet changes without uncertainty.** 

##### **Acceptance Criteria:** 

##### **•  Scenario 1: Both SMS and push notifications sent on payment completion** 

- Given an active Customer has a registered Egyptian mobile number (e.g., "+201000000001") and a registered push notification device token, and a 350.00 EGP payment plus 2.50 EGP fee (352.50 EGP total) transitions to Completed, 
 

- When the payment completion event is published asynchronously, 

- Then the Notifications module shall dispatch both an SMS and a push notification independently using configured templates containing the outcome (Completed), PayLink payment reference, biller name, and exact total (352.50 EGP), while the payment remains Completed. 

##### **•  Scenario 2: Both SMS and push notifications sent on payment failure** 

- Given an active Customer has a registered mobile number and push token, and a payment transitions to Failed and Refunded (e.g., after biller refusal), 

- When the payment failure event is published, 

- Then the Notifications module shall dispatch both an SMS and a push notification stating the payment failed, providing a clear customer-safe failure reason (hiding raw biller codes), and confirming that the held funds have been released back to the wallet. 

##### **•  Scenario 3: Missing or invalid customer contact/device destination** 

- Given a payment transitions to Completed or Failed, and the Customer lacks a valid push device token (or SMS destination), 

- When the system attempts channel dispatch, 

- Then the unaffected channel shall still be dispatched independently, the missing-destination channel shall be recorded as undelivered with reason, and the payment's Completed or Failed/Refunded state and ledger entries shall remain completely unaffected. 

##### **•  Scenario 4: Notification channel outage during completion or failure** 

- Given a payment transitions to Completed or Failed, and the external SMS or push provider is temporarily unreachable, 

- When the Notifications module attempts delivery, 

- Then the core payment shall still finalize as Completed or Failed/Refunded with zero rollback or blocking, and the failed notification channel shall enter the asynchronous retry workflow (US-23). No completion/failure receipt shall be sent while a payment remains in Unknown. 

### **US-23 (FR-23) — Priority: Should** 

##### **As a System,** 

**I want to automatically retry failed notifications (SMS, push, or email) up to 3 times before marking them undelivered,** 

**So that transient messaging gateway outages do not prevent customers from receiving receipts, while permanent failures are cleanly tracked without blocking payments.** 

##### **Acceptance Criteria:** 

##### **•  Scenario 1: Notification succeeds on a retry attempt** 

- Given a payment has transitioned to Completed or Failed and the initial SMS, push, or email notification attempt fails due to a transient provider error, 
 

   - When the system executes scheduled retries (up to 3 retries using configurable backoff intervals, defaulting to 1, 5, and 15 minutes), 

   - Then upon delivery success on attempt 1, 2, or 3, the notification status shall be recorded as delivered with timestamp and attempt count, all remaining retries shall be cancelled, and the underlying payment state shall remain unaffected. 

- **Scenario 2: Notification exhausts all 3 retries and is marked undelivered** 

   - Given an external SMS, push, or email provider remains unavailable across the initial attempt plus all 3 configured retry attempts, 

   - When the 3rd retry fails, 

   - Then the system shall stop retrying, mark the notification record with terminal status undelivered (logging the final provider error), and keep the associated payment in its final state (Completed or Refunded) with zero rollback. 

- **Scenario 3: Notification succeeds on initial dispatch without triggering** 

##### **retries** 

- Given a payment transitions to Completed or Failed and the notification provider is healthy, 

- When the initial dispatch succeeds on the first attempt, 

- Then the system shall record the notification as delivered immediately with 0 retries scheduled. 

### **US-24 (FR-24) — Priority: Should** 

**As a Admin,** 

**I want to edit fee and limit values through the system at runtime without redeploying,** 

**So that PayLink can respond immediately to commercial, promotional, or regulatory changes without interrupting live payment processing.** 

##### **Acceptance Criteria:** 

- **Scenario 1: Edit the fixed fee takes effect without redeploying** 

   - Given an authenticated Admin "ADM-001" is signed in, the configured fixed fee for electricity and water is 2.50 EGP, and no promotion is active, 

   - When the Admin updates the electricity and water fixed fee from 2.50 EGP to 3.00 EGP with a mandatory reason, 

   - Then the system shall persist the change immediately with zero redeployment or restart, apply 3.00 EGP to the next 350.00 EGP ElectroCo inquiry (353.00 EGP total), write an immutable audit log entry (Admin ID, timestamp, previous 2.50 EGP, new 3.00 EGP, reason), and return confirmation. 

- **Scenario 2: Edit the daily payment limit of basic accounts** 

   - Given an authenticated Admin is signed in, the basic daily limit is 5,000.00 EGP, the verified daily limit is 30,000.00 EGP, and basic Customer "CUST-1001" has already paid 4,800.00 EGP today under the 5,000.00 EGP setting, 

   - When the Admin raises the basic daily limit from 5,000.00 EGP to 6,000.00 EGP with a reason, 
 

   - Then a new 1,000.00 EGP payment from "CUST-1001" (total 5,800.00 EGP today) shall pass daily-limit validation, a subsequent 400.00 EGP payment (total 6,200.00 EGP today) shall be Rejected stating the 6,000.00 EGP basic daily limit would be exceeded, and the verified daily limit shall remain 30,000.00 EGP. 

- **Scenario 3: Edit the percentage fee of mobile top-up** 

   - Given an authenticated Admin is signed in and TopUpNet's fee is 1.5% with a 1.00 EGP minimum floor, 

   - When the Admin updates the percentage from 1.5% to 2.0% with a reason, 

   - Then a new 200.00 EGP top-up shall compute a 4.00 EGP fee (204.00 EGP total), a new 40.00 EGP top-up shall still apply the 1.00 EGP minimum floor (since 0.80 EGP < 1.00 EGP; 41.00 EGP total), and other billers' fees shall remain unchanged. 

- **Scenario 4: Edit the promotion period** 

   - Given an authenticated Admin is signed in and no active promotion is configured, 

   - When the Admin configures a promotion for ElectroCo from 2026-12-01T00:00:00Z to 2026-12-31T23:59:59Z with a reason, 

   - Then on 2026-12-10 a 350.00 EGP ElectroCo inquiry shall show a 0.00 EGP fee (350.00 EGP total), AquaCo shall still charge 2.50 EGP (352.50 EGP total), and on 2027-01-01 the standard ElectroCo fee shall resume automatically. 

- **Scenario 5: Edit the single-payment limits** 

   - Given an authenticated Admin is signed in and single-payment limits are 5.00 EGP minimum and 10,000.00 EGP maximum, 

   - When the Admin updates the maximum single-payment limit to 8,000.00 EGP with a reason, 

   - Then a new 8,000.00 EGP payment shall pass single-payment validation, while an 8,000.01 EGP payment shall be Rejected stating the 8,000.00 EGP single-payment limit was exceeded, with zero holds placed. 

- **Scenario 6: Payments already in progress keep their original values** 

   - Given a 350.00 EGP ElectroCo payment with a snapshotted 2.50 EGP fee (352.50 EGP total) is already in SentToBiller with 352.50 EGP held, 

   - When the Admin updates the fixed fee to 3.00 EGP before ElectroCo confirms, 

   - Then the in-progress payment shall settle using its snapshotted 2.50 EGP fee and 352.50 EGP charge, while only newly created payments use 3.00 EGP. 

- **Scenario 7: Changed value is kept after a restart** 

   - Given the Admin has updated the fixed fee to 3.00 EGP and the change is persisted in the relational database, 

   - When the application service restarts, 

   - Then the system shall load 3.00 EGP from persistent configuration storage rather than reverting to initial defaults. 

##### **•  Scenario 8: Invalid values are rejected** 

- Given an authenticated Admin is signed in and the fixed fee is 2.50 EGP and basic daily limit is 5,000.00 EGP, 
 

   - When the Admin submits an invalid configuration value (e.g., negative fee -1.00 EGP, 2.555 EGP exceeding two decimal places, percentage > 100%, blank/non-numeric value, minimum single-payment limit > maximum, basic daily limit 40,000.00 EGP exceeding verified limit 30,000.00 EGP, or promotion end date before start date), 

   - Then the system shall reject the update with a 400 Bad Request validation error naming each invalid field, retain prior active values, and write no configuration-change audit entry. 

- **Scenario 9: Unknown setting or biller** 

   - Given an authenticated Admin is signed in and no biller or configuration key exists for "UNKNOWNCO", 

   - When the Admin attempts to edit the fee configuration for "UNKNOWNCO", 

   - Then the system shall reject the request with a 404 Not Found error stating the biller or setting was not found and leave all configurations unchanged. 

- **Scenario 10: Unauthorized role attempts to edit fees or limits** 

   - Given an authenticated user without Admin privileges (Customer, Agent, or Support Employee) is signed in and the fixed fee is 2.50 EGP, 

   - When the unauthorized user attempts to modify any fee, promotion, or limit setting, 

   - Then the system shall reject the request with a 403 Forbidden authorization error, keep the fixed fee at 2.50 EGP, and create no configuration-change audit entry. 

### **US-25a (FR-25) — Priority: Must** 

**As a System,** 

**I want to write an immutable audit log record for every money movement across wallets, holds, payments, fees, commissions, and refunds, So that PayLink maintains complete financial traceability, regulatory accountability, and verifiable proof of who initiated each monetary event, when it occurred, and why.** 

##### **Acceptance Criteria:** 

- **Scenario 1: Audit record written on wallet top-up** 

   - Given an authenticated Customer (or Agent) initiates a valid wallet top-up of 500.00 EGP, 

   - When the top-up succeeds and appends a credit entry to the Customer's wallet ledger, 

   - Then the system shall atomically write an append-only audit log entry within the same database transaction capturing actor ID/role (who), ISO-8601 UTC timestamp (when), action type (wallet top-up), exact decimal amount (500.00 EGP), target wallet and transaction reference, and reason (why). 
 

- **Scenario 2: Audit records written across payment hold, completion, fee, and agent commission** 

   - Given an authenticated Agent initiates a 350.00 EGP electricity payment with a 2.50 EGP service fee (352.50 EGP total) and a 40% commission (1.00 EGP) on behalf of a customer, 

   - When the payment transitions Initiated → FundsHeld → SentToBiller → Completed, 

   - Then the system shall write immutable audit log entries for the 352.50 EGP hold, the 352.50 EGP final charge, PayLink's fee income accounting, and the 1.00 EGP agent commission credit, each capturing who, when, and why. 

- **Scenario 3: Audit record written when a failed payment is refunded** 

   - Given a 352.50 EGP payment is in SentToBiller with 352.50 EGP held, 

   - When the biller refuses the payment and it transitions Failed → Refunded upon hold release, 

   - Then the system shall write an immutable audit log entry for the 352.50 EGP hold release/refund capturing the triggering actor/system event, UTC timestamp, payment reference, and refusal reason. 

- **Scenario 4: Audit records cannot be modified or deleted** 

   - Given an audit log record already exists for any money movement or administrative action, 

   - When any user (including an Admin) or application process attempts to UPDATE or DELETE that audit record, 

   - Then the system shall reject the mutation at both the application and database permission/constraint layers and preserve the original audit record intact. 

### **US-25b (FR-25) — Priority: Must** 

**As a System,** 

**I want to write an immutable audit log record for every administrative and privileged support action,** 

**So that configuration changes and privileged operations are fully accountable and auditable for security and regulatory compliance.** 

##### **Acceptance Criteria:** 

- **Scenario 1: Audit record written when an Admin updates fee or limit configuration** 

   - Given an authenticated Admin updates the electricity/water fixed fee from 2.50 EGP to 3.00 EGP (or updates the basic daily limit from 5,000.00 EGP to 6,000.00 EGP), 

   - When the configuration change is committed, 

   - Then the system shall atomically write an append-only audit log entry capturing Admin ID (who), UTC timestamp (when), configuration key, previous value, new value, and mandatory reason (why). 
 

- **Scenario 2: Audit record written when an Admin manages billers, services, or verification upgrades** 

   - Given an authenticated Admin adds, edits, disables, or re-enables a biller/service in the Biller Catalog, or upgrades a Customer from basic to verified, 

   - When the change is committed, 

   - Then the system shall write an append-only audit log entry capturing Admin ID, UTC timestamp, target identifier, action performed, before/after state, and reason. 

- **Scenario 3: Audit record written for privileged account status, support lookup, or manual refund approval actions** 

   - Given an authenticated Support Employee blocks/unblocks a customer account, looks up a payment by reference, or approves/rejects a post-completion refund request, 

   - When the action is executed, 

   - Then the system shall write an append-only audit log entry capturing the operator's ID, UTC timestamp, target account or payment reference, state change (if any), and reason. 

- **Scenario 4: Unauthorized action attempt rejected without mutating state** 

   - Given a Customer or other unauthorized role attempts to modify system fee settings, catalog entries, or account statuses, 

   - When the unauthorized request is rejected with 403 Forbidden, 

   - Then zero state mutations shall occur and no state-change audit entry shall be created (security logs may separately record the denied access attempt). 

### **US-26 (FR-26) — Priority: Should** 

##### **As a System,** 

**I want to compare PayLink's payments for each biller against that biller's daily settlement file and produce a reconciliation report of all differences, So that unclear payment outcomes are resolved deterministically and discrepancies between PayLink and billers are surfaced promptly for Support review.** 

##### **Acceptance Criteria:** 

- **Scenario 1: All payments match the settlement file** 

   - Given on Africa/Cairo date "2026-11-23" PayLink has 3 Completed ElectroCo payments (bill amounts 350.00, 120.00, and 80.00 EGP) and ElectroCo's settlement file lists the exact same 3 payment references and bill amounts, 

   - When nightly reconciliation executes for "2026-11-23", 

   - Then the reconciliation report shall show 3 matched payments totaling 550.00 EGP, 0 discrepancies, and zero changes to payment states, ledger entries, or wallet balances. 

- **Scenario 2: Settlement lists a payment PayLink has as Failed or Refunded** 

   - Given payment "PAY-20261123-0002" (200.00 EGP bill amount) is Failed/Refunded in PayLink after AquaCo refused it, yet AquaCo's settlement file lists it as received, 
 

   - When reconciliation runs, 

   - Then the report shall flag the discrepancy as "settled by biller but Failed in PayLink" with reference, biller, bill amount, and both states, without automatically altering payment state or wallet balances, and expose it for Support Employee review. 

- **Scenario 3: Unknown payment confirmed by the settlement file** 

   - Given payment "PAY-20261123-0003" (350.00 EGP bill, 352.50 EGP total) is in Unknown with 352.50 EGP held (647.50 EGP available), and ElectroCo's complete valid settlement file lists it as received with matching bill amount 350.00 EGP, 

   - When reconciliation runs, 

   - Then the payment shall transition Unknown → Completed, finalize the 352.50 EGP charge (647.50 EGP available, 0.00 EGP held), credit PayLink's 2.50 EGP fee income (and any agent commission if agent-assisted), record ledger and audit entries, send SMS and push receipts, and report it as "resolved: confirmed". 

- **Scenario 4: Unknown payment not found in the complete settlement file** 

   - Given payment "PAY-20261123-0004" (200.00 EGP bill, 202.50 EGP total) remains Unknown with 202.50 EGP held after all 3 re-queries, and AquaCo's complete, schema-valid settlement file for "2026-11-23" does not contain it, 

   - When reconciliation runs, 

   - Then the payment shall transition Unknown → Failed → Refunded, release the 202.50 EGP hold to available balance, record ledger and audit entries, send SMS and push failure notifications with a clear reason, and report it as "resolved: not received by biller". 

- **Scenario 5: PayLink has a Completed payment missing from the settlement file** 

   - Given payment "PAY-20261123-0005" is Completed in PayLink and the biller's settlement file for that date omits it, 

   - When reconciliation runs, 

   - Then the report shall flag it as "completed in PayLink but missing from settlement" without automatically altering payment state or wallet balances. 

- **Scenario 6: Settlement lists a payment PayLink does not have** 

   - Given the biller's settlement file lists reference "PAY-20261123-9999" which does not exist in PayLink, 

   - When reconciliation runs, 

   - Then the report shall flag it as "in settlement but unknown to PayLink" with reference and amount, creating zero payment, ledger, or balance records. 

- **Scenario 7: Amount differs between PayLink and the settlement file** 

   - Given payment "PAY-20261123-0006" is Completed in PayLink with a 350.00 EGP bill amount, while the settlement file lists the same reference with 305.00 EGP, 

   - When reconciliation runs, 

   - Then the report shall flag an amount mismatch displaying both amounts and the exact 45.00 EGP variance without automatically mutating payment or wallet state. 
 

##### **•  Scenario 8: Settlement file lists the same payment twice** 

   - Given the settlement file contains two duplicate lines for reference "PAY-20261123-0001", 

   - When reconciliation runs, 

   - Then the report shall flag the duplicate line, count the payment exactly once in matched totals, and create zero duplicate charges, fee credits, or ledger entries. 

- **Scenario 9: Same settlement file processed twice (idempotent reconciliation)** 

   - Given reconciliation for ElectroCo on "2026-11-23" has already executed and resolved an Unknown payment, 

   - When the identical settlement file is reprocessed, 

   - Then the system shall produce the identical report idempotently, resolve no payment a second time, create zero duplicate ledger entries, fee credits, or notifications, and log the repeat run. 

##### **•  Scenario 10: Settlement file not received for a biller** 

- Given settlement files arrive for ElectroCo and TopUpNet for "2026-11-23" but none arrives for AquaCo, 

- When nightly reconciliation runs, 

- Then ElectroCo and TopUpNet shall reconcile normally, AquaCo shall be flagged "settlement file not received", and zero AquaCo payments in Unknown shall be moved to Failed or refunded. 

##### **•  Scenario 11: Malformed or incomplete settlement file** 

- Given a settlement file has missing required columns, unparseable syntax, invalid decimal values, or a settlement date mismatching "2026-11-23", 

- When reconciliation validates the file, 

- Then the system shall reject the entire file with a clear schema error in the report, make zero payment state, ledger, or balance changes, and log the rejection. 

##### **•  Scenario 12: Support Employee reviews the report** 

- Given an authenticated Support Employee "SUP-501" is signed in and the report for "2026-11-23" contains 4 flagged discrepancies, 

- When the Support Employee requests the reconciliation report for that date, 

- Then the system shall display matched totals, resolved Unknown payments, and every flagged discrepancy (reference, biller, amounts, states, difference type); any Customer or Agent attempting access shall be rejected with 403 Forbidden. 

### **US-27a (FR-27) — Priority: Could** 
 

##### **As a Customer,** 

##### **I want to submit a refund request for a completed bill payment, So that I can recover funds through a controlled support review when a completed payment must be reversed due to a billing error.** 

##### **Acceptance Criteria:** 

- **Scenario 1: Submit refund request for a Completed payment** 

   - Given an authenticated Customer owns Completed payment "PAY-20261123-1001" (350.00 EGP bill + 2.50 EGP fee = 352.50 EGP total) and no prior Pending or Approved refund request exists for it, 

   - When the Customer submits a refund request for "PAY-20261123-1001" with a non-empty reason, 

   - Then the system shall create a refund request in status Pending linked to "PAY-20261123-1001", keep the payment in Completed and wallet balances unchanged pending Support review, and return confirmation with the refund request ID. 

- **Scenario 2: Reject refund request for a payment not in Completed state** 

   - Given an authenticated Customer owns payment "PAY-20261123-1002" in state Initiated, FundsHeld, SentToBiller, Unknown, Failed, Rejected, or Refunded, 

   - When the Customer attempts to submit a refund request for "PAY-20261123-1002", 

   - Then the system shall reject the request with a 409 Conflict error stating that only Completed payments are eligible for a customer refund request. 

- **Scenario 3: Reject duplicate refund request for the same payment** 

   - Given an authenticated Customer already has a Pending or Approved refund request for Completed payment "PAY-20261123-1001", 

   - When the Customer submits another refund request for "PAY-20261123-1001", 

   - Then the system shall reject the duplicate request with 409 Conflict and leave the existing refund request and wallet balances unchanged. 

- **Scenario 4: Reject refund request for another customer's payment** 

   - Given an authenticated Customer attempts to request a refund for Completed payment "PAY-20261123-9999" owned by a different customer, 

   - When the refund request is submitted, 

   - Then the system shall reject the request with 403 Forbidden / 404 Not Found and create no refund request. 

### **US-27b (FR-27) — Priority: Could** 
 

##### **As a Support Employee,** 

**I want to review and approve or reject a customer's refund request for a completed payment,** 

**So that verified refund claims are reversed accurately back to the funding wallet with full ledger, fee/commission reversal, and audit traceability.** 

##### **Acceptance Criteria:** 

##### **•  Scenario 1: Support Employee approves a pending refund request** 

- Given an authenticated Support Employee views a Pending refund request for Completed payment "PAY-20261123-1001" (350.00 EGP bill + 2.50 EGP fee = 352.50 EGP total) where the Customer's wallet currently has 147.50 EGP available, 

- When the Support Employee approves the refund request with an approval reason, 

- Then within a single atomic transaction the system shall update the refund request to Approved, apply the documented FR-27 exception transitioning Completed → Refunded, append reversal ledger entries (+352.50 EGP to the funding wallet restoring available balance to 500.00 EGP, -2.50 EGP offsetting PayLink's fee income, and offsetting any credited agent commission if agent-assisted), write an immutable audit log entry (Support Employee ID, UTC timestamp, approval reason), and dispatch SMS and push refund notifications. 

##### **•  Scenario 2: Support Employee rejects a pending refund request** 

   - Given an authenticated Support Employee views a Pending refund request for Completed payment "PAY-20261123-1001", 

   - When the Support Employee declines the refund request with a mandatory rejection reason, 

   - Then the refund request status shall change to Rejected, the underlying payment shall remain Completed, zero ledger entries shall be created, and an immutable audit log entry shall be written. 

- **Scenario 3: Reject approval attempt on an already processed refund request** 

   - Given a refund request for "PAY-20261123-1001" has already been Approved (and the payment is already Refunded), 

   - When a Support Employee submits a second approval action for the same refund request, 

   - Then the system shall reject the duplicate approval with 409 Conflict and never credit the wallet a second time. 

##### **•  Scenario 4: Unauthorized role attempts to approve a refund request** 

- Given a Customer, Agent, or Admin without Support Employee privileges attempts to approve or reject a Pending refund request, 

- When the request is submitted, 

- Then the system shall reject the request with 403 Forbidden and leave the refund request Pending and wallet balances unchanged. 
 

### **US-28 (FR-28) — Priority: Could** 

**As a Admin,** 

**I want to view daily operational totals (completed payments, fees earned, commissions paid, and failures per biller) for a selected date, So that I can monitor PayLink's daily transaction volume, revenue, agent payouts, and biller reliability in exact EGP figures.** 

##### **Acceptance Criteria:** 

- **Scenario 1: Admin views daily totals for a date with completed, failed, and pending payments** 

   - Given an authenticated Admin "ADM-001" is signed in, fees are 2.50 EGP fixed (ElectroCo/AquaCo) and 1.5% min 1.00 EGP (TopUpNet), agent commission is 40%, and on Africa/Cairo date "2026-11-23" the following payment records exist: 

      - 1 Completed direct Customer payment for "ElectroCo" (350.00 EGP bill, 2.50 EGP fee, 0.00 EGP commission), 

      - 1 Completed Agent-assisted payment for "TopUpNet" (100.00 EGP bill, 1.50 EGP fee, 0.60 EGP commission), 

      - 1 Completed Agent-assisted payment for "AquaCo" (200.00 EGP bill, 2.50 EGP fee, 1.00 EGP commission), 

      - 2 "AquaCo" payments and 1 "TopUpNet" payment that reached Failed (and subsequently Refunded), 

      - 1 "ElectroCo" payment currently in Unknown state (400.00 EGP bill, 2.50 EGP fee) awaiting resolution, 

   - When the Admin requests daily totals for "2026-11-23", 

   - Then the system shall return exact decimal totals for "2026-11-23": 3 completed payments with total bill volume 650.00 EGP, gross fees earned 6.50 EGP, agent commissions paid 1.60 EGP, and failures per biller {"ElectroCo": 0, "AquaCo": 2, "TopUpNet": 1}, excluding the in-flight Unknown payment and all wallet top-ups. 

- **Scenario 2: Admin views daily totals during a zero-fee promotion period** 

   - Given an authenticated Admin "ADM-001" is signed in, "ElectroCo" had an active zero-fee promotion on "2026-11-21", and 1 Agent-assisted "ElectroCo" payment of 300.00 EGP Completed (0.00 EGP fee, 0.00 EGP commission) with 0 failures, 

   - When the Admin requests daily totals for "2026-11-21", 

   - Then the system shall return 1 completed payment totaling 300.00 EGP, 0.00 EGP fees earned, 0.00 EGP commissions paid, and 0 failures for "ElectroCo". 

- **Scenario 3: Admin views daily totals for a date with no payment activity** 

   - Given an authenticated Admin "ADM-001" is signed in, active billers "ElectroCo", "AquaCo", and "TopUpNet" exist, and zero payments occurred on "2026-11-22", 

   - When the Admin requests daily totals for "2026-11-22", 

   - Then the system shall return 200 OK showing 0 completed payments totaling 0.00 EGP, 0.00 EGP fees earned, 0.00 EGP commissions paid, and 0 failures for each active biller ("ElectroCo": 0, "AquaCo": 0, "TopUpNet": 0). 
 

- **Scenario 4: Admin requests daily totals with an invalid or future date** 

   - Given an authenticated Admin "ADM-001" is signed in and the current Africa/Cairo date is "2026-11-23", 

   - When the Admin requests daily totals for a malformed date ("2026-13-45") or a future date ("2026-12-31"), 

   - Then the system shall reject the request with a 400 Bad Request validation error stating the date must be a valid YYYY-MM-DD calendar date on or before the current Africa/Cairo date. 

- **Scenario 5: Unauthorized role attempts to view daily totals** 

   - Given an authenticated user without Admin privileges (Customer, Agent, or Support Employee) is signed in, 

   - When the unauthorized user requests daily totals for "2026-11-23", 

   - Then the system shall reject the request with a 403 Forbidden authorization error and disclose no operational metrics. 
 

## **4. Non-Functional Requirements** 

- **QA1: Reliability (transactional correctness)** 

   - **Scenario:** A customer's mobile app sends duplicate payment requests sharing an idempotency key, or two concurrent payment requests hit the same wallet when the available balance covers only one, or duplicate TopUpNet callbacks arrive simultaneously. 

   - **Response Measure:** 0 double charges, 0 negative wallet balances, and 0 floating-point rounding discrepancies across 100% of automated concurrency, duplicate-request, and callback-idempotency tests, with all monetary columns stored as exact DECIMAL(19, 2) using ROUND_HALF_UP. 

##### **•  QA2: Performance (throughput and latency)** 

- **Scenario:** Customers and agents submit concurrent bill payments against mock billers during peak monthly load (busiest day of the month). 

- **Response Measure:** The system shall sustain ≥ 100 completed payments per second continuously for 60 seconds against mock billers (verified via load test), while enforcing the configured 10-second timeout on 100% of live biller calls. 

##### **•  QA3: Availability / Reliability (fault isolation)** 

- **Scenario:** One external biller (e.g., ElectroCo) experiences a total outage or >10s latency spike, or an external SMS/push notification provider is unreachable during normal operation. 

- **Response Measure:** 0% of payments targeting healthy billers are blocked or degraded by another biller's outage (isolated via independent per-biller HTTP client pools/timeouts); 100% of timed-out live biller payments transition to Unknown at 10 seconds with 0 automatic refunds; 100% of completed payments remain Completed when notification providers are down. 

##### **•  QA4: Maintainability (modifiability)** 

- **Scenario:** An engineer adds a new utility biller or implements the Phase 2 ElectroCo API v2 breaking change (renamed fields, EGP-to-piaster integer conversion, and request signing). 

- **Response Measure:** 0 source files are modified outside the Biller Integration module and externalized configuration (verified via git diff on the Phase 2 ElectroCo v2 change-request pull request). 

##### **•  QA5: Security (auditability)** 

- **Scenario:** Any Customer, Agent, Support Employee, Admin, or automated system process executes a money movement, administrative/catalog change, privileged support lookup, or external callback. 

- **Response Measure:** 100% of money movements and administrative/support actions atomically write an immutable append-only audit record capturing actor (who), UTC timestamp (when), and reason (why); 100% of protected endpoints enforce JWT authentication and least-privilege RBAC; 100% of TopUpNet callbacks verify HMAC/shared-secret authenticity; 0 plaintext passwords or raw card numbers are persisted. 
 

##### **•  QA6: Maintainability (testability)** 

- **Scenario:** A developer pushes commits or opens a pull request against the protected main branch, triggering the GitHub Actions CI workflow. 

- **Response Measure:** CI executes build, lint, unit tests, API/database integration tests, and all 8/8 automated hard-case tests (Brief Section 2.7) with 100% pass rate and ≥ 70% line coverage on domain logic reported automatically in the pipeline. 
 

## **5. Ambiguities and Decisions** 

- **Registration input fields:** The brief does not specify the required customer registration fields. 

**Decision:** Require four mandatory fields: full name, unique Egyptian mobile number (E.164 +201[0125]XXXXXXXX), unique email address (case-insensitive), and password (minimum 8 characters with uppercase, lowercase, and numeric characters), stored exclusively as a salted cryptographic hash (Argon2id or bcrypt). **Why:** Egyptian mobile numbers are required for SMS receipts (FR-22), unique email/mobile prevents duplicate accounts, and salted adaptive hashing protects stored credentials against rainbow-table and brute-force attacks without adding unnecessary onboarding friction. 

- **Unique account identifier:** The brief does not specify how customer accounts are uniquely identified. 

**Decision:** Assign every account an immutable UUID primary key while enforcing database-level uniqueness on both mobile number and normalized email address; either may be used as the login identifier. 

**Why:** Immutable UUIDs decouple internal foreign keys (wallets, ledger entries, audit logs) from mutable contact details and prevent sequential-ID enumeration attacks, while unique email/mobile indexes guarantee unambiguous login resolution. 

- **Wallet initialization upon registration:** The brief does not specify whether wallets are created automatically upon registration. 

**Decision:** Automatically create one linked EGP wallet upon registration with 0.00 EGP available balance and 0.00 EGP held balance (zero initial ledger entries). **Why:** Eliminates null-wallet edge cases in balance queries (FR-3) and top-ups (FR-4), guarantees every customer immediately has a valid 1:1 EGP wallet, and preserves ledger purity by starting with zero synthetic entries. 

- **Authentication and identity verification:** The brief does not define login mechanisms, session tokens, or KYC verification workflows. 

   - **Decision:** Use email/mobile and password authentication issuing signed JWT access tokens with role claims. Exclude OTP, email confirmation, and external KYC integrations in Phase 1/2. All new customer accounts start at the basic verification level. 

**Why:** Stateless signed JWTs support the 100 payments/second throughput target without centralized session-store bottlenecks, enforce role claims cleanly across endpoints, and keep external dependencies within project scope. 

• **Initiating actor for verification upgrade:** The brief does not specify which role upgrades a customer's verification level. **Decision:** Restrict verification upgrades exclusively to Admins, requiring a mandatory reason/reference note and writing an immutable audit log entry. **Why:** Raising a daily spending cap from 5,000 EGP to 30,000 EGP is a privileged risk-tier change; restricting it to Admins with audit logging upholds separation of duties and regulatory accountability (FR-25). 
 

- **Verification / KYC requirements:** The brief does not define identity document uploads or multi-step KYC review. 

**Decision:** Implement a direct single-step Admin upgrade from basic to verified with a mandatory audit reason. Exclude document uploads, National ID storage, and third-party KYC APIs. 

**Why:** Avoids storing high-liability PII (National ID scans) that is out of scope for the backend brief while still delivering a complete, auditable verification-tier workflow (FR-2). 

- **Customer notifications and downgrades on verification:** The brief does not specify whether customers receive upgrade notifications or can be downgraded. **Decision:** Make verification upgrades one-way (basic → verified) with no downgrade path and no SMS/push notification required. 

**Why:** Prevents mid-day limit-contradiction edge cases (where a verified user who already spent 12,000 EGP is downgraded to a 5,000 EGP tier) and keeps notification traffic strictly scoped to payment outcomes (FR-22). 

- **Blocked account restriction on verification upgrade:** The brief does not specify whether blocked customers can be upgraded. **Decision:** Reject verification upgrades for any blocked account (manual Support block or active 10-minute velocity block) until the account returns to active status. **Why:** Upgrading spending limits on a flagged or fraud-blocked account violates basic financial risk controls; requiring active status ensures security investigations finish before privileges expand. 

- **Scope of raised limits after verification:** The brief does not explicitly confirm whether single-payment or velocity limits change upon verification. **Decision:** Raise only the daily payment limit from 5,000.00 EGP to 30,000.00 EGP. Keep single-payment limits (5.00 EGP minimum, 10,000.00 EGP maximum) and velocity rules (5 payments per 60 seconds) unchanged. 

**Why:** Aligns strictly with Brief Section 2.6, which differentiates only the daily limit by verification tier, while keeping single-transaction blast radius and anti-bot burst protection uniform across all accounts. 

- **Top-up limits, fees, and commissions:** The brief does not define top-up limits, wallet balance caps, fees, or agent commissions on top-ups. **Decision:** Apply no top-up limits, wallet caps, service fees, or commissions on top-ups. Accept strictly positive EGP amounts with at most two decimal places, and exclude top-ups from daily payment and velocity limits. 

**Why:** The brief defines fees, commissions, and spending limits solely for outbound bill payments; charging no top-up fee prevents unrequested revenue logic and avoids blocking customers from funding their wallets. 

- **Simulated card specification:** The brief does not define the simulated card processor or decline triggers. 

**Decision:** Use an internal mock card processor with deterministic test card numbers for approve/decline flows. Approved requests append a credit ledger entry and audit record; declined requests return a clear error with no balance change. Raw card 
 

numbers are never stored. 

**Why:** Deterministic test cards make automated integration and CI testing repeatable with zero external gateway flakiness, while never persisting raw PANs adheres to PCI-DSS security fundamentals. 

- **Blocked account restriction (Top-ups):** The brief does not specify whether blocked Customers or blocked Agents can perform top-ups. **Decision:** Reject simulated-card top-ups for blocked Customer accounts and reject agent-cash top-ups if either the initiating Agent or target Customer account is blocked. 

**Why:** Prevents funds from being moved into or through compromised or suspended accounts during fraud holds, avoiding trapped customer cash and regulatory disputes. 

- **Top-up notifications:** The brief does not specify whether customers receive SMS/push notifications after top-ups. 

**Decision:** Do not dispatch SMS, email, or push notifications for wallet top-ups. Return a synchronous confirmation containing the transaction reference and updated wallet balances. 

**Why:** FR-22 mandates SMS and push specifically on bill payment completion and failure; synchronous API confirmation gives immediate user feedback without inflating SMS gateway costs. 

- **Service amount bounds vs. global payment limits:** The brief defines global single-payment limits (5.00 to 10,000.00 EGP) and per-service min/max amounts without stating how they interact. 

**Decision:** Require every service's configured min/max bounds to stay within the global 5.00 to 10,000.00 EGP range and validate every payment against the effective intersection of global and service-specific bounds. 

**Why:** Guarantees global platform risk ceilings can never be accidentally bypassed by a misconfigured service while allowing individual billers to enforce tighter utility-specific limits. 

- **Re-enabling and hard deletion of billers/services:** The brief specifies adding, editing, and disabling billers/services but does not mention deletion or re-enabling. **Decision:** Prohibit hard deletion to preserve historical referential integrity; allow Admins to re-enable disabled billers and services, with every state change recorded in the audit log. 

**Why:** Hard-deleting a biller would break foreign keys on historical payments, ledger reports, and audit logs; soft-disabling with re-enable support preserves complete financial traceability and supports temporary maintenance. 

- **Impact of disabling a biller or service on in-progress payments:** The brief does not specify what happens to in-flight payments when a biller or service is disabled. **Decision:** Reject only new inquiries and payment submissions. Allow existing in-progress payments (FundsHeld, SentToBiller, Unknown) to complete their lifecycle normally and preserve all historical records. 

**Why:** Aborting already-dispatched payments would leave held funds stranded or create mismatches with billers that already accepted the payment; draining in-flight 
 

transactions cleanly protects financial consistency. 

- **Link between Biller Catalog and Biller Integration:** The brief does not specify whether a biller must have an integration adapter registered before catalog creation. **Decision:** Decouple Biller Catalog metadata from Biller Integration adapters via a unique biller code. Validate adapter presence at runtime before placing any wallet hold and reject requests cleanly if no adapter is registered. 

**Why:** Preserves clean modular boundaries (Brief Section 3.1) so catalog management does not depend on integration internals, while pre-hold runtime validation prevents funds from being locked for an unroutable biller. 

- **Visibility of disabled billers and services:** The brief does not specify whether disabled catalog items appear to customers. **Decision:** Exclude disabled billers, disabled services, and billers with zero active services from Customer and Agent catalog endpoints. Expose all statuses to Admins and enforce active-status checks at inquiry and payment time. 

   - **Why:** Prevents poor UX from showing unpayable services to customers while still enforcing server-side active checks against stale mobile app caches. 

- **Admin access to support payment lookup:** The brief names only Support Employee for payment lookup and does not clarify Admin access. **Decision:** Restrict the support payment lookup endpoint exclusively to Support Employee (rejecting Customer, Agent, and Admin with 403 Forbidden) to enforce strict least-privilege RBAC. 

**Why:** Follows the Principle of Least Privilege and separation of duties: Admins configure commercial rules and view aggregate totals (FR-28), whereas Support Employees inspect individual customer transaction histories. 

- **Matching rules and reference scope:** The brief does not specify wildcard matching, case sensitivity, or external/top-up reference lookups. **Decision:** Require an exact match (trimmed, case-insensitive) on PayLink's internal payment reference format (PAY-YYYYMMDD-NNNN). Exclude partial/wildcard searches, external biller references, and wallet top-up references. 

**Why:** Prevents unintended bulk enumeration of customer payment data, guarantees indexed O(1)/O(log n) lookups, and keeps the endpoint strictly scoped to bill payment lifecycle investigations. 

- **Scope of lifecycle history and data exposure:** The brief does not enumerate every event included in 'full history' or sensitive-data redaction rules. **Decision:** Return a read-only chronological timeline combining state transitions, ledger entries, biller request/callback/re-query/settlement events (including raw biller error codes for Support diagnostics), and notification delivery statuses, while redacting credentials, secrets, and auth tokens. 

**Why:** Gives Support complete root-cause visibility to resolve disputes quickly without exposing secrets or risking accidental mutation through a read-only diagnostic endpoint. 

- **Audit logging of read lookups:** The brief mandates audit logging for money movements and admin actions without specifying read-only support lookups. 
 

**Decision:** Record every Support Employee payment lookup in the audit log (actor ID, payment reference, UTC timestamp) for customer-data access traceability without mutating payment or wallet state. 

**Why:** Fintech privacy and compliance standards require accountability not only for financial mutations but also for internal staff accessing customer financial records. 

- **Payment volume definition in daily totals:** The brief does not specify whether daily 'payments' totals sum bill amounts alone or bill amounts plus service fees. **Decision:** Sum exact bill amounts alone for completed payment volume (e.g., 350.00 + 100.00 + 200.00 = 650.00 EGP) and report gross service fees earned separately to prevent double-counting. 

**Why:** Separating principal bill volume (payable to billers) from service fee revenue (retained by PayLink) reflects standard payment-processor accounting and aligns directly with settlement reconciliation. 

- **Date attribution and timezone boundary:** The brief does not specify the reporting timezone or timestamp attribution across midnight. **Decision:** Evaluate all daily payment limits, reconciliation dates, and daily operational totals in Africa/Cairo local time (00:00:00 to 23:59:59). Attribute completed payments, fees earned, and commissions paid to completion timestamp; attribute failures to Failed timestamp; attribute settlement-file matching to SentToBiller date. 

**Why:** PayLink operates in Egypt; using UTC would split Egyptian evening business hours across two dates and misalign daily limits and biller settlement files with local Egyptian business days. 

- **In-flight states, refunds, and wallet top-ups in daily totals:** The brief does not specify how non-terminal payments, Failed → Refunded transitions, or wallet top-ups affect daily totals. 

**Decision:** Exclude all non-terminal/in-flight payments and wallet top-ups from daily totals. Count each payment reaching Failed (including those subsequently Refunded) exactly once under failures per biller. 

**Why:** Prevents unconfirmed or non-revenue wallet deposits from distorting daily financial KPIs and avoids double-counting failed payments once their holds are released. 

• **Disabled billers in failures per biller:** The brief does not specify whether disabled billers appear in historical daily totals. **Decision:** Return all currently active billers (defaulting to 0 failures) plus any disabled biller that recorded at least one failure on the queried date so historical failure data is never silently dropped. 

**Why:** Ensures operational post-mortems remain accurate even when an Admin disables an unstable biller mid-day after a spike in failures. 

- **Same-day live reporting and export scope:** The brief does not specify real-time vs. snapshot reporting or file exports. 

**Decision:** Require an explicit YYYY-MM-DD date on or before the current Africa/Cairo 
 

date and compute real-time aggregates directly from persisted payment and ledger tables; exclude multi-day ranges and CSV/PDF exports. 

**Why:** Real-time indexed SQL aggregation guarantees zero staleness for operational monitoring without introducing extra batch ETL pipelines or out-of-scope export formats. 

• **Bill inquiry expiry and quote locking:** The brief does not specify whether a bill inquiry locks a price quote for a fixed TTL. **Decision:** Treat bill inquiries as stateless, read-only previews without placing holds or locking quotes; authoritative fee, limit, and balance checks execute atomically at payment submission. 

**Why:** Avoids holding customer funds prematurely or maintaining distributed quote-lock state for abandoned inquiries, keeping the backend stateless and scalable under 100 payments/sec load. 

- **Agent daily payment limit:** Section 2.6 specifies daily limits for basic (5,000 EGP) and verified (30,000 EGP) accounts without a separate Agent limit. **Decision:** Treat active Agents as verified-tier actors (30,000.00 EGP daily limit, 5.00 to 10,000.00 EGP single-payment limit) under the distinct Agent role, debiting the Agent's own funding wallet for agent-assisted payments. 

**Why:** Shop agents process multiple walk-in customer bills per day and require the higher verified limit (30,000 EGP) while still remaining bounded by the platform's configured risk ceilings. 

- **Limit evaluation basis and in-flight inclusion:** Section 2.6 does not state whether limits apply to bill amount or bill + fee, nor whether in-flight payments count toward daily totals. 

**Decision:** Evaluate single-payment limits (5.00 to 10,000.00 EGP) and daily limits (5,000.00 / 30,000.00 EGP) against bill amount alone, counting all Completed plus in-flight (FundsHeld, SentToBiller, Unknown) bill amounts for the current Africa/Cairo day. Wallet balance checks always require sufficient funds for bill amount + service fee. 

**Why:** Evaluating limits on bill amount ensures a 10,000.00 EGP bill is not unexpectedly rejected due to a 2.50 EGP fee, while counting in-flight payments closes a critical concurrency loophole where parallel or timed-out requests could bypass daily limits. 

- **Counted payment events and idempotent retries in velocity rule:** The brief does not state whether duplicate requests sharing an idempotency key or Rejected attempts count toward the 5-in-60s velocity rule. 

**Decision:** Count every distinct payment request (including Rejected attempts) within a rolling 60-second lookback window, while counting duplicate retries sharing the same idempotency key exactly once. 

**Why:** Counting Rejected attempts stops automated probing/card-testing bursts, while deduplicating by idempotency key prevents benign mobile network retries from falsely triggering a 10-minute account lockout. 
 

- **Notification channel coverage and retry backoff:** Brief Section 2.6 mentions 'SMS or email' retries without backoff timings, while FR-22 requires SMS and push and Section 3.1 includes SMS, email, and push. 

**Decision:** Apply the 3-retry policy uniformly across all configured notification channels (SMS, push, and email) using externalized, configurable retry backoff intervals (defaulting to 1, 5, and 15 minutes). Dispatch SMS and push independently on Completed and Failed outcomes, never while a payment remains Unknown. **Why:** Eliminates the channel inconsistency across brief sections, uses stepped backoff to let transient gateway outages recover without hammering downstream APIs, and honors Section 2.6's rule to keep timing values in configuration rather than code. 

- **Percentage fee and agent commission rounding:** Section 2.6 mandates exact decimal types without naming a rounding mode for fractional piasters or overlapping promotions. 

**Decision:** Compute all monetary amounts using exact DECIMAL(19, 2) with ROUND_HALF_UP to 0.01 EGP (after enforcing the 1.00 EGP floor on 1.5% mobile top-up fees). Allow at most one active non-overlapping promotion window at a time. Credit 40% agent commission only upon reaching Completed, never while Unknown, Rejected, Failed, or Refunded. 

**Why:** Explicitly fixing ROUND_HALF_UP guarantees deterministic cross-platform arithmetic across Java/.NET/Node/Python, prevents ambiguous overlapping promotions, and protects PayLink from paying commissions on unconfirmed or failed payments. 

- **Blocked account behavior and manual vs. velocity block interaction:** The brief does not specify read-only access while blocked or how Support block/unblock interacts with the automatic 10-minute velocity block. **Decision:** Allow read-only balance and history access while blocked, while rejecting all outgoing payments and top-ups. Track manual Support blocks and automatic 10-minute velocity blocks as distinct states: velocity blocks auto-expire after 10 minutes (unless cleared earlier by a Support unblock), whereas manual Support blocks persist until explicitly unblocked by Support. 

**Why:** Customers need read-only visibility into their funds even during a temporary lock, and separating manual vs. automated block states prevents a fraud-team hold from silently auto-expiring after 10 minutes. 

- **Ledger sign convention and entry sub-types:** The brief mandates computed ledger balances without prescribing exact debit/credit signs or bucket columns. **Decision:** Persist append-only ledger entries with signed exact-decimal deltas per balance bucket (available_delta, held_delta) and explicit entry types (TOP_UP, HOLD, FINAL_CHARGE, HOLD_RELEASE, FEE_INCOME, AGENT_COMMISSION, POST_COMPLETION_REFUND) so available and held balances are always exact sums. **Why:** Explicit bucket deltas make SUM(available_delta) and SUM(held_delta) O(1)-verifiable invariants with zero ambiguity, directly satisfying Brief Section 2.3 ('a balance is the sum of its ledger entries; you never overwrite a balance directly'). 
 

- **Idempotency key rules: mandatory, scope, lifetime, and payload mismatch:** The brief does not specify whether idempotency keys are mandatory, global vs. per-account, reusable after failure, or how payload mismatches are handled. **Decision:** Require a non-blank idempotency key on every payment request, scoped uniquely per account (account_id, idempotency_key) with no expiry. Bind keys permanently to their original outcome (retrying after Rejected/Failed requires a new key). Reject same-key requests with altered payment payloads via request-hash comparison. 

**Why:** Per-account scoping avoids cross-customer key collisions, permanent binding prevents accidental replay of stale failures after a top-up, and payload-hash verification catches client bugs that accidentally reuse a key for a different bill. 

- **Completed finality vs. post-completion refund exception:** Section 2.5 defines Completed as final, whereas FR-27 (Could) allows a Support-approved refund of a Completed payment. 

**Decision:** Enforce Completed as terminal for all automated 

payment/biller/reconciliation events. Permit Completed → Refunded exclusively via the Support-approved FR-27 workflow, atomically posting offsetting wallet, fee-income, and agent-commission reversal ledger entries plus an immutable audit record. 

**Why:** Preserves the integrity of the core automated state machine against late/conflicting biller callbacks while still supporting the optional Support-supervised dispute reversal cleanly. 

- **Failure while in FundsHeld before biller dispatch:** Section 2.5 defines only FundsHeld → SentToBiller without a direct FundsHeld → Failed transition. **Decision:** Preserve the exact state machine in Section 2.5 without inventing unapproved transitions: if the application crashes or fails after committing FundsHeld before biller transmission, an internal outbox/recovery worker dispatches the request idempotently to enter SentToBiller rather than silently refunding. 

**Why:** Guarantees strict compliance with Brief Section 2.5 ('allow only the transitions below') while preventing stranded FundsHeld balances during process crashes via transactional outbox recovery. 

- **Retry timing reference, failed re-queries, and refund certainty:** The brief says 'after 1, 5 and 15 minutes' without specifying the reference clock, technical failure counting, or what constitutes certainty to refund. 

**Decision:** Measure configurable retry intervals (1, 5, and 15 minutes) from the timeout timestamp when the payment entered Unknown. Count technical/network errors during re-query toward the 3-attempt limit. Refund an Unknown payment ONLY upon an explicit biller refusal or absence from a complete, schema-valid nightly settlement file; treat 'pending' or live 'no record yet' responses as inconclusive. **Why:** In distributed payment systems, eventual consistency or ingestion lag at a biller can cause a live status check to return 'not found' before the biller commits it; waiting for explicit refusal or complete nightly settlement eliminates double-loss risk. 
 

- **Live biller timeout scope, TopUpNet callback state, and authenticity:** The brief does not define TopUpNet's state while awaiting callback or how callback authenticity is verified. 

**Decision:** Apply the 10-second timeout to ElectroCo, AquaCo, and TopUpNet's initial synchronous 'accepted' response (NetCo batch is optional). Keep accepted TopUpNet payments in SentToBiller until the callback arrives; if 'accepted' times out, transition to Unknown. Verify every TopUpNet callback with an HMAC signature or shared secret before processing; reject invalid signatures with 401 Unauthorized. 

**Why:** Avoids inventing an unapproved 'Accepted' state outside Section 2.5, ensures network hangs on TopUpNet's initial call still trigger Unknown recovery, and prevents attackers from forging unauthenticated callbacks to trigger fraudulent completions or refunds. 

- **Biller error mapping and customer-safe messaging:** AquaCo and other billers use proprietary error codes not enumerated in the brief. **Decision:** Map all biller-specific error codes inside each biller adapter to a canonical set of customer-safe reasons for API responses and SMS/push messages, while preserving raw biller error codes in internal payment history exclusively for Support Employees. 

**Why:** Prevents leaking internal XML/protocol error strings to end users, keeps the core domain decoupled from biller error taxonomies (Adapter pattern), and still gives Support full diagnostic fidelity. 

- **Runtime-editable configuration scope and in-progress payment snapshotting:** The brief does not enumerate which business rules are runtime-editable or how mid-flight changes behave. 

**Decision:** Allow Admins to edit fixed/percentage/tiered fees, active promotion biller and date window, daily limits, and single-payment limits at runtime with persistence across restarts and mandatory audit reasons. Keep agent commission rate, velocity rule parameters, and biller timeouts in externalized deployment configuration. Snapshot applicable fees on payment creation so in-progress payments retain their original values. 

**Why:** Snapshotting fees at payment initiation prevents a mid-flight fee edit from causing a mismatch between the held amount and the settled amount, while persisting edits in the database guarantees durability across container restarts. 

- **Settlement file format, matching key, and cut-off boundary:** The brief mentions settlement files for ElectroCo without specifying multi-biller scope, matching key, or cut-off rules. 

**Decision:** Ingest daily settlement files for all three live billers (ElectroCo, AquaCo, TopUpNet) through the Biller Integration module, matching records by PayLink payment reference and comparing exact bill amount (excluding service fee) per Africa/Cairo calendar date based on SentToBiller timestamp. 

**Why:** Billers only know the principal bill amount (not PayLink's service fee) and PayLink's unique payment reference; matching on reference and bill amount across all live billers ensures comprehensive daily financial reconciliation. 


- **Concurrent wallet debit serialization and locking strategy:** The brief requires zero negative balances when two payments hit the same wallet simultaneously, without specifying the database concurrency control mechanism. 

   - **Decision:** Acquire a pessimistic row-level lock (SELECT ... FOR UPDATE on the target wallet row) inside an ACID database transaction before summing ledger entries and appending a HOLD entry, combined with a unique constraint on (account_id, idempotency_key). 

**Why:** Application-level checks or non-serialized reads suffer from time-of-check to time-of-use (TOCTOU) race conditions under concurrent load; row-level wallet locking guarantees linearizable balance evaluation with zero negative balances while keeping contention localized to a single wallet. 

- **Agent-assisted payment receipt recipient:** The brief states agents pay bills on behalf of walk-in customers at terminals and customers receive SMS/push receipts, without specifying notification delivery when a walk-in customer has no PayLink account or app. 

**Decision:** Allow the Agent payment request to include an optional customer mobile number; dispatch the SMS receipt to that customer mobile number (if provided) and return a synchronous terminal receipt to the Agent, omitting push notification when no registered app device token exists. 

**Why:** Ensures walk-in shop customers still receive verifiable SMS proof of payment without forcing them to register for a PayLink account, while keeping push dispatch cleanly scoped to registered app devices. 

- **Agent wallet funding and negative-balance prevention:** The brief specifies that agents earn 40% commission credited to their wallet and pay on behalf of customers, without clarifying whether an agent wallet can go negative or how it is funded. **Decision:** Require every Agent to maintain a pre-funded EGP wallet governed by the exact same append-only ledger and zero-negative-balance hold rules as Customer wallets; reject agent-assisted payments whenever the Agent's available balance cannot cover bill amount + service fee. 

**Why:** Enforcing pre-funded agent wallets eliminates credit-default exposure for PayLink and reuses the single, battle-tested Accounts and Wallet ledger engine without introducing separate credit-line accounting. 

- **Partial bill payments vs. overpayment handling:** The brief notes that AquaCo rejects payments above the bill amount, without clarifying whether PayLink validates bill amounts against inquiry results or allows partial/underpayments. **Decision:** For live billers supporting inquiry (ElectroCo, AquaCo), validate that submitted amounts satisfy platform/service min-max bounds and forward the customer's requested amount; rely on the biller's authoritative validation (such as AquaCo's overpayment rejection mapped cleanly by the AquaCo adapter) rather than caching stale inquiry balances. 

**Why:** Biller balances can change between inquiry and payment; delegating authoritative bill-amount acceptance to the biller avoids rejecting legitimate updates while AquaCo's adapter cleanly maps overpayment refusals into customer-safe failure reasons and hold releases. 


- **Unknown payment resolution across midnight settlement cut-off:** The brief does not specify which settlement file owns a payment that times out near midnight (e.g., 23:58 Africa/Cairo time) and is settled by the biller after midnight (00:02). **Decision:** Anchor settlement-file matching to the payment's SentToBiller Africa/Cairo calendar date, and allow Support to flag cross-midnight timing differences when a payment appears in the next day's settlement file rather than auto-mutating already-settled balances. 

**Why:** Using a deterministic SentToBiller date prevents ambiguous file ownership, while flagging cross-midnight discrepancies for Support prevents false refunds on payments that settled minutes after cut-off. 

- **Audit log transactional atomicity and database-level immutability:** The brief requires 100% of money movements and admin actions to be audit-logged without specifying whether audit writes must commit atomically with business mutations or how immutability is enforced. 

**Decision:** Commit every financial and administrative audit log entry inside the exact same ACID database transaction as the ledger or configuration change, and enforce append-only immutability by revoking UPDATE/DELETE privileges on audit_logs (and ledger_entries) at both the application and database layers. 

**Why:** Writing audit logs outside the transaction risks lost audit records on crash (violating QA5's 100% auditability target), and database-level append-only enforcement ensures even a compromised application or Admin credential cannot tamper with financial history. 

- **Decoupled asynchronous notification execution:** The brief requires payment completion to succeed even when the SMS provider is down, without specifying the decoupling mechanism. 

**Decision:** Publish payment-outcome domain events (PaymentCompleted, PaymentFailed) asynchronously after the payment transaction commits (via in-process event bus/outbox in early Phase 2 and a message broker such as RabbitMQ or Kafka in Phase 2), isolating notification retries from the payment HTTP request thread. 

**Why:** Decoupling notification I/O guarantees external SMS/push latency or outages never block the 100 payments/second throughput target or roll back committed financial settlements. 

- **ElectroCo API v2 piaster scaling and request signing isolation (Section 2.4 / QA4):** The brief states Phase 2 ElectroCo API v2 renames fields, changes amounts from EGP pounds to integer piasters, and signs every request, without specifying where conversion and signing reside. 

**Decision:** Encapsulate all DTO field mapping, exact integer piaster conversion (amount_egp * 100 using exact decimal-to-integer arithmetic, never float), and cryptographic request signing strictly inside the ElectroCo adapter and externalized configuration within the Biller Integration module. 

**Why:** Guarantees QA4 modifiability (0 files changed outside Biller Integration and configuration during the Phase 2 change request) and prevents floating-point precision bugs such as 19.99 * 100 = 1998.9999. 


- **Sensitive credential and secret redaction:** The brief does not specify security rules for credentials, simulated card numbers, or biller signing secrets across logs and API responses. 

**Decision:** Never persist raw simulated card numbers or plaintext passwords; store biller API keys, callback HMAC secrets, and JWT signing keys exclusively in environment variables/secrets configuration; redact all tokens, secrets, and password hashes from API responses, Support history views, and application logs. **Why:** Protects customer and platform credentials from accidental disclosure in logs, repositories, or Support UIs, satisfying security best practices and Brief Section 5 data-hygiene rules. 

- **Post-completion refund request eligibility and duplicate prevention:** The brief allows customers to request a refund of a completed payment for Support approval without specifying duplicate-request prevention or ownership verification. **Decision:** Permit refund requests only by the owning Customer on payments currently in Completed state, enforce at most one active (Pending) or Approved refund request per payment via a database constraint, and require a mandatory reason on both customer submission and Support approval/rejection. 

**Why:** Prevents unauthorized refund requests on other customers' payments and eliminates race conditions where duplicate approvals could credit a customer's wallet twice. 


