CREATE TYPE "public"."biller_adapter_type" AS ENUM('REST_JSON', 'SOAP_XML', 'ASYNC_REST', 'BATCH_CSV');--> statement-breakpoint
CREATE TYPE "public"."biller_category" AS ENUM('Electricity', 'Water', 'Mobile', 'Internet');--> statement-breakpoint
CREATE TYPE "public"."discrepancy_type" AS ENUM('Matched', 'MissingInPayLink', 'MissingInBiller', 'StatusMismatch', 'AmountMismatch');--> statement-breakpoint
CREATE TYPE "public"."ledger_entry_type" AS ENUM('TopUp', 'Hold', 'Release', 'Debit', 'Fee', 'Commission', 'Refund');--> statement-breakpoint
CREATE TYPE "public"."notification_channel" AS ENUM('SMS', 'Email', 'Push');--> statement-breakpoint
CREATE TYPE "public"."notification_status" AS ENUM('Pending', 'Sent', 'Undelivered');--> statement-breakpoint
CREATE TYPE "public"."payment_attempt_outcome" AS ENUM('Accepted', 'Confirmed', 'Refused', 'Timeout');--> statement-breakpoint
CREATE TYPE "public"."payment_status" AS ENUM('Initiated', 'FundsHeld', 'SentToBiller', 'Completed', 'Failed', 'Unknown', 'Refunded', 'Rejected');--> statement-breakpoint
CREATE TYPE "public"."refund_request_status" AS ENUM('Pending', 'Approved', 'Rejected');--> statement-breakpoint
CREATE TYPE "public"."settlement_file_status" AS ENUM('Uploaded', 'Reconciled');--> statement-breakpoint
CREATE TYPE "public"."user_role" AS ENUM('Customer', 'Agent', 'Support', 'Admin');--> statement-breakpoint
CREATE TYPE "public"."verification_level" AS ENUM('Basic', 'Verified');--> statement-breakpoint
CREATE TYPE "public"."wallet_topup_source" AS ENUM('SimulatedCard', 'AgentCash');--> statement-breakpoint
CREATE TYPE "public"."wallet_topup_status" AS ENUM('Completed', 'Failed');--> statement-breakpoint
CREATE TABLE "ledger_entries" (
	"entry_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"wallet_id" uuid NOT NULL,
	"trigger_id" uuid NOT NULL,
	"entry_type" "ledger_entry_type" NOT NULL,
	"amount" numeric(19, 2) NOT NULL,
	"reference_code" varchar(128) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"user_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"full_name" varchar(255) NOT NULL,
	"phone_number" varchar(32) NOT NULL,
	"email" varchar(255) NOT NULL,
	"password_hash" text NOT NULL,
	"role" "user_role" DEFAULT 'Customer' NOT NULL,
	"verification_level" "verification_level" DEFAULT 'Basic' NOT NULL,
	"is_blocked" boolean DEFAULT false NOT NULL,
	"blocked_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_phone_number_unique" UNIQUE("phone_number"),
	CONSTRAINT "users_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "wallet_topups" (
	"topup_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"wallet_id" uuid NOT NULL,
	"source_type" "wallet_topup_source" NOT NULL,
	"amount" numeric(19, 2) NOT NULL,
	"status" "wallet_topup_status" NOT NULL,
	"external_reference" varchar(255),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wallet_topups_amount_positive" CHECK ("wallet_topups"."amount" > 0)
);
--> statement-breakpoint
CREATE TABLE "wallets" (
	"wallet_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"currency" varchar(3) DEFAULT 'EGP' NOT NULL,
	"available_balance" numeric(19, 2) DEFAULT '0.00' NOT NULL,
	"held_balance" numeric(19, 2) DEFAULT '0.00' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wallets_user_id_unique" UNIQUE("user_id"),
	CONSTRAINT "wallets_available_balance_non_negative" CHECK ("wallets"."available_balance" >= 0),
	CONSTRAINT "wallets_held_balance_non_negative" CHECK ("wallets"."held_balance" >= 0)
);
--> statement-breakpoint
CREATE TABLE "biller_services" (
	"service_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"biller_id" uuid NOT NULL,
	"service_name" varchar(128) NOT NULL,
	"required_fields_schema" jsonb NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL
);
--> statement-breakpoint
CREATE TABLE "billers" (
	"biller_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" varchar(128) NOT NULL,
	"category" "biller_category" NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billers_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "biller_adapters" (
	"adapter_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"biller_id" uuid NOT NULL,
	"adapter_type" "biller_adapter_type" NOT NULL,
	"endpoint_url" text NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "biller_adapters_biller_id_unique" UNIQUE("biller_id")
);
--> statement-breakpoint
CREATE TABLE "promotions" (
	"promotion_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"biller_id" uuid NOT NULL,
	"name" varchar(255) NOT NULL,
	"start_at" timestamp with time zone NOT NULL,
	"end_at" timestamp with time zone NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	CONSTRAINT "promotions_end_after_start" CHECK ("promotions"."end_at" > "promotions"."start_at")
);
--> statement-breakpoint
CREATE TABLE "payment_attempts" (
	"attempt_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"payment_id" uuid NOT NULL,
	"attempt_number" integer NOT NULL,
	"request_payload_hash" varchar(128) NOT NULL,
	"biller_transaction_id" varchar(255),
	"outcome" "payment_attempt_outcome" NOT NULL,
	"error_code" varchar(128),
	"attempted_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payments" (
	"payment_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"idempotency_key" varchar(255) NOT NULL,
	"payment_reference" varchar(64) NOT NULL,
	"customer_id" uuid NOT NULL,
	"agent_id" uuid,
	"service_id" uuid NOT NULL,
	"customer_identifier" varchar(255) NOT NULL,
	"bill_amount" numeric(19, 2) NOT NULL,
	"service_fee" numeric(19, 2) DEFAULT '0.00' NOT NULL,
	"total_amount" numeric(19, 2) NOT NULL,
	"agent_commission" numeric(19, 2) DEFAULT '0.00' NOT NULL,
	"status" "payment_status" DEFAULT 'Initiated' NOT NULL,
	"failure_reason" text,
	"retry_count" integer DEFAULT 0 NOT NULL,
	"next_retry_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payments_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "payments_payment_reference_unique" UNIQUE("payment_reference"),
	CONSTRAINT "payments_bill_amount_positive" CHECK ("payments"."bill_amount" > 0),
	CONSTRAINT "payments_service_fee_non_negative" CHECK ("payments"."service_fee" >= 0),
	CONSTRAINT "payments_total_amount_positive" CHECK ("payments"."total_amount" > 0),
	CONSTRAINT "payments_agent_commission_non_negative" CHECK ("payments"."agent_commission" >= 0)
);
--> statement-breakpoint
CREATE TABLE "refund_requests" (
	"refund_request_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"payment_id" uuid NOT NULL,
	"requested_by_user_id" uuid NOT NULL,
	"reviewed_by_support_id" uuid,
	"reason" text NOT NULL,
	"status" "refund_request_status" DEFAULT 'Pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "refund_requests_payment_id_unique" UNIQUE("payment_id")
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"notification_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"payment_id" uuid,
	"channel" "notification_channel" NOT NULL,
	"recipient_address" varchar(255) NOT NULL,
	"message_body" text NOT NULL,
	"status" "notification_status" DEFAULT 'Pending' NOT NULL,
	"retry_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notifications_retry_count_range" CHECK ("notifications"."retry_count" >= 0 AND "notifications"."retry_count" <= 3)
);
--> statement-breakpoint
CREATE TABLE "reconciliation_items" (
	"recon_item_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"file_id" uuid NOT NULL,
	"payment_id" uuid,
	"biller_reference" varchar(255) NOT NULL,
	"biller_amount" numeric(19, 2),
	"paylink_amount" numeric(19, 2),
	"discrepancy_type" "discrepancy_type" NOT NULL,
	"is_resolved" boolean DEFAULT false NOT NULL,
	CONSTRAINT "reconciliation_items_payment_id_unique" UNIQUE("payment_id")
);
--> statement-breakpoint
CREATE TABLE "settlement_files" (
	"file_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"biller_id" uuid NOT NULL,
	"settlement_date" date NOT NULL,
	"file_name" varchar(255) NOT NULL,
	"status" "settlement_file_status" DEFAULT 'Uploaded' NOT NULL,
	"processed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"audit_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor_id" uuid,
	"actor_role" varchar(50) NOT NULL,
	"action_type" varchar(100) NOT NULL,
	"target_entity" varchar(100) NOT NULL,
	"target_id" uuid,
	"reason" text,
	"old_value" jsonb,
	"new_value" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_wallet_id_wallets_wallet_id_fk" FOREIGN KEY ("wallet_id") REFERENCES "public"."wallets"("wallet_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_topups" ADD CONSTRAINT "wallet_topups_wallet_id_wallets_wallet_id_fk" FOREIGN KEY ("wallet_id") REFERENCES "public"."wallets"("wallet_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallets" ADD CONSTRAINT "wallets_user_id_users_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "biller_services" ADD CONSTRAINT "biller_services_biller_id_billers_biller_id_fk" FOREIGN KEY ("biller_id") REFERENCES "public"."billers"("biller_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "biller_adapters" ADD CONSTRAINT "biller_adapters_biller_id_billers_biller_id_fk" FOREIGN KEY ("biller_id") REFERENCES "public"."billers"("biller_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "promotions" ADD CONSTRAINT "promotions_biller_id_billers_biller_id_fk" FOREIGN KEY ("biller_id") REFERENCES "public"."billers"("biller_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_payment_id_payments_payment_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("payment_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_customer_id_users_user_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."users"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_agent_id_users_user_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."users"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_service_id_biller_services_service_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."biller_services"("service_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refund_requests" ADD CONSTRAINT "refund_requests_payment_id_payments_payment_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("payment_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refund_requests" ADD CONSTRAINT "refund_requests_requested_by_user_id_users_user_id_fk" FOREIGN KEY ("requested_by_user_id") REFERENCES "public"."users"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refund_requests" ADD CONSTRAINT "refund_requests_reviewed_by_support_id_users_user_id_fk" FOREIGN KEY ("reviewed_by_support_id") REFERENCES "public"."users"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_users_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_payment_id_payments_payment_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("payment_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reconciliation_items" ADD CONSTRAINT "reconciliation_items_file_id_settlement_files_file_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."settlement_files"("file_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reconciliation_items" ADD CONSTRAINT "reconciliation_items_payment_id_payments_payment_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("payment_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_files" ADD CONSTRAINT "settlement_files_biller_id_billers_biller_id_fk" FOREIGN KEY ("biller_id") REFERENCES "public"."billers"("biller_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_id_users_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("user_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ledger_entries_wallet_created_idx" ON "ledger_entries" USING btree ("wallet_id","created_at");--> statement-breakpoint
CREATE INDEX "ledger_entries_trigger_idx" ON "ledger_entries" USING btree ("trigger_id");--> statement-breakpoint
CREATE INDEX "wallet_topups_wallet_created_idx" ON "wallet_topups" USING btree ("wallet_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "biller_services_biller_name_uidx" ON "biller_services" USING btree ("biller_id","service_name");--> statement-breakpoint
CREATE INDEX "biller_services_biller_idx" ON "biller_services" USING btree ("biller_id");--> statement-breakpoint
CREATE INDEX "promotions_biller_window_idx" ON "promotions" USING btree ("biller_id","is_active","start_at","end_at");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_attempts_payment_num_uidx" ON "payment_attempts" USING btree ("payment_id","attempt_number");--> statement-breakpoint
CREATE INDEX "payments_customer_created_idx" ON "payments" USING btree ("customer_id","created_at");--> statement-breakpoint
CREATE INDEX "payments_status_next_retry_idx" ON "payments" USING btree ("status","next_retry_at");--> statement-breakpoint
CREATE INDEX "payments_service_created_idx" ON "payments" USING btree ("service_id","created_at");--> statement-breakpoint
CREATE INDEX "notifications_status_retry_idx" ON "notifications" USING btree ("status","retry_count");--> statement-breakpoint
CREATE INDEX "reconciliation_items_file_idx" ON "reconciliation_items" USING btree ("file_id");--> statement-breakpoint
CREATE UNIQUE INDEX "settlement_files_biller_date_uidx" ON "settlement_files" USING btree ("biller_id","settlement_date");--> statement-breakpoint
CREATE INDEX "audit_logs_target_created_idx" ON "audit_logs" USING btree ("target_entity","target_id","created_at");--> statement-breakpoint
CREATE INDEX "audit_logs_actor_created_idx" ON "audit_logs" USING btree ("actor_id","created_at");