CREATE TABLE "biller_codes" (
	"biller_id" uuid PRIMARY KEY NOT NULL,
	"code" varchar(32) NOT NULL,
	CONSTRAINT "biller_codes_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "biller_service_limits" (
	"service_id" uuid PRIMARY KEY NOT NULL,
	"min_amount" numeric(12, 2) NOT NULL,
	"max_amount" numeric(12, 2) NOT NULL,
	"supports_live_inquiry" boolean DEFAULT false NOT NULL,
	CONSTRAINT "biller_service_limits_bounds" CHECK ("biller_service_limits"."min_amount" >= 5.00 AND "biller_service_limits"."max_amount" <= 10000.00 AND "biller_service_limits"."min_amount" <= "biller_service_limits"."max_amount")
);
--> statement-breakpoint
ALTER TABLE "biller_codes" ADD CONSTRAINT "biller_codes_biller_id_billers_biller_id_fk" FOREIGN KEY ("biller_id") REFERENCES "public"."billers"("biller_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "biller_service_limits" ADD CONSTRAINT "biller_service_limits_service_id_biller_services_service_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."biller_services"("service_id") ON DELETE restrict ON UPDATE no action;