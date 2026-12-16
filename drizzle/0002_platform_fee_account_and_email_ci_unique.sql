CREATE TYPE "public"."platform_account_code" AS ENUM('FEE_INCOME');--> statement-breakpoint
CREATE TYPE "public"."platform_ledger_entry_type" AS ENUM('FeeIncome', 'FeeReversal');--> statement-breakpoint
CREATE TABLE "platform_accounts" (
	"account_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_code" "platform_account_code" NOT NULL,
	"currency" varchar(3) DEFAULT 'EGP' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_accounts_account_code_unique" UNIQUE("account_code")
);
--> statement-breakpoint
CREATE TABLE "platform_ledger_entries" (
	"entry_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"trigger_id" uuid NOT NULL,
	"entry_type" "platform_ledger_entry_type" NOT NULL,
	"amount" numeric(19, 2) NOT NULL,
	"reference_code" varchar(128) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_ledger_entries_amount_sign_check" CHECK (("platform_ledger_entries"."entry_type" = 'FeeIncome' AND "platform_ledger_entries"."amount" > 0) OR ("platform_ledger_entries"."entry_type" = 'FeeReversal' AND "platform_ledger_entries"."amount" < 0))
);
--> statement-breakpoint
ALTER TABLE "platform_ledger_entries" ADD CONSTRAINT "platform_ledger_entries_account_id_platform_accounts_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."platform_accounts"("account_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "platform_ledger_entries_account_trigger_type_uidx" ON "platform_ledger_entries" USING btree ("account_id","trigger_id","entry_type");--> statement-breakpoint
CREATE INDEX "platform_ledger_entries_account_created_idx" ON "platform_ledger_entries" USING btree ("account_id","created_at");--> statement-breakpoint
CREATE INDEX "platform_ledger_entries_trigger_idx" ON "platform_ledger_entries" USING btree ("trigger_id");--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_lower_uidx" ON "users" USING btree (lower("email"));--> statement-breakpoint
CREATE TRIGGER platform_ledger_entries_append_only
  BEFORE UPDATE OR DELETE ON platform_ledger_entries
  FOR EACH ROW EXECUTE FUNCTION prevent_append_only_mutation();--> statement-breakpoint
INSERT INTO "platform_accounts" ("account_code", "currency")
VALUES ('FEE_INCOME', 'EGP')
ON CONFLICT ("account_code") DO NOTHING;