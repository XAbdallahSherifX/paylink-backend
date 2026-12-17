CREATE TABLE "biller_fee_rules" (
	"rule_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"biller_id" uuid NOT NULL,
	"strategy_type" varchar(16) NOT NULL,
	"config" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "biller_fee_rules_biller_id_unique" UNIQUE("biller_id")
);
--> statement-breakpoint
ALTER TABLE "biller_fee_rules" ADD CONSTRAINT "biller_fee_rules_biller_id_billers_biller_id_fk" FOREIGN KEY ("biller_id") REFERENCES "public"."billers"("biller_id") ON DELETE restrict ON UPDATE no action;