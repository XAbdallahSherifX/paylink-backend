ALTER TYPE "public"."notification_status" RENAME VALUE 'Sent' TO 'Delivered';--> statement-breakpoint
CREATE TYPE "public"."notification_outcome" AS ENUM('Completed', 'Failed');--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "payment_reference" varchar(128);--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "outcome" "notification_outcome";--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "last_error" text;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "next_retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "delivered_at" timestamp with time zone;--> statement-breakpoint
UPDATE "notifications" AS n
SET
  "payment_reference" = COALESCE(
    (
      SELECT p."payment_reference"
      FROM "payments" AS p
      WHERE p."payment_id" = n."payment_id"
    ),
    'LEGACY-' || n."notification_id"::text
  ),
  "outcome" = COALESCE(
    (
      SELECT CASE
        WHEN p."status" IN ('Failed', 'Refunded', 'Rejected') THEN 'Failed'::"notification_outcome"
        ELSE 'Completed'::"notification_outcome"
      END
      FROM "payments" AS p
      WHERE p."payment_id" = n."payment_id"
    ),
    'Completed'::"notification_outcome"
  ),
  "delivered_at" = CASE
    WHEN n."status" = 'Delivered' THEN COALESCE(n."delivered_at", n."created_at")
    ELSE n."delivered_at"
  END
WHERE n."payment_reference" IS NULL OR n."outcome" IS NULL;--> statement-breakpoint
WITH ranked_legacy AS (
  SELECT
    "notification_id",
    "payment_reference",
    ROW_NUMBER() OVER (
      PARTITION BY "payment_reference", "channel", "outcome"
      ORDER BY "created_at" ASC, "notification_id" ASC
    ) AS rn
  FROM "notifications"
)
UPDATE "notifications" AS n
SET "payment_reference" = LEFT(r."payment_reference", 80) || '-LEGACY-' || n."notification_id"::text
FROM ranked_legacy AS r
WHERE n."notification_id" = r."notification_id" AND r.rn > 1;--> statement-breakpoint
ALTER TABLE "notifications" ALTER COLUMN "payment_reference" SET DEFAULT ('LEGACY-' || gen_random_uuid()::text);--> statement-breakpoint
ALTER TABLE "notifications" ALTER COLUMN "payment_reference" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "notifications" ALTER COLUMN "outcome" SET DEFAULT 'Completed';--> statement-breakpoint
ALTER TABLE "notifications" ALTER COLUMN "outcome" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_payment_ref_channel_outcome_uidx" ON "notifications" USING btree ("payment_reference","channel","outcome");--> statement-breakpoint
CREATE INDEX "notifications_pending_retries_idx" ON "notifications" USING btree ("status","retry_count","next_retry_at");--> statement-breakpoint
DROP INDEX IF EXISTS "notifications_status_retry_idx";--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'notifications_retry_count_range'
      AND conrelid = '"public"."notifications"'::regclass
  ) THEN
    ALTER TABLE "notifications" ADD CONSTRAINT "notifications_retry_count_range" CHECK ("retry_count" >= 0 AND "retry_count" <= 3);
  END IF;
END
$$;
