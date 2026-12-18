ALTER TYPE "public"."discrepancy_type" ADD VALUE IF NOT EXISTS 'DuplicateInFile';--> statement-breakpoint
ALTER TYPE "public"."settlement_file_status" ADD VALUE IF NOT EXISTS 'Missing';--> statement-breakpoint
ALTER TYPE "public"."settlement_file_status" ADD VALUE IF NOT EXISTS 'Rejected';--> statement-breakpoint
ALTER TABLE "reconciliation_items" ADD COLUMN IF NOT EXISTS "payment_reference" varchar(64);--> statement-breakpoint
ALTER TABLE "reconciliation_items" ADD COLUMN IF NOT EXISTS "paylink_status" varchar(32);--> statement-breakpoint
ALTER TABLE "reconciliation_items" ADD COLUMN IF NOT EXISTS "biller_status" varchar(32);--> statement-breakpoint
ALTER TABLE "reconciliation_items" ADD COLUMN IF NOT EXISTS "category" varchar(64);--> statement-breakpoint
ALTER TABLE "reconciliation_items" ADD COLUMN IF NOT EXISTS "description" text;--> statement-breakpoint
ALTER TABLE "settlement_files" ADD COLUMN IF NOT EXISTS "error_message" text;
