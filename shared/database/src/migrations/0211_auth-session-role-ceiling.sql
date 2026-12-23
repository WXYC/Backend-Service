-- BS#3857: auth_session.role_ceiling, the most a session may do. 'dj' on every QR (/device/token) sign-in session, NULL (no ceiling) on all others. Nothing reads it yet.
-- The backfill caps the QR sessions that are live when the column is added; device_flow_expires_at is what marks them. Sessions created between this migration and the code deploy are not covered, so the same UPDATE is run once more by hand after the deploy.
-- Lock: ADD COLUMN with no default does not rewrite the table. auth_session is small.
ALTER TABLE "auth_session" ADD COLUMN "role_ceiling" varchar(32);--> statement-breakpoint
-- @no-analyze-needed: touches only the live QR sessions, a handful of rows of a small table, and no index covers role_ceiling.
UPDATE "auth_session" SET "role_ceiling" = 'dj' WHERE "device_flow_expires_at" IS NOT NULL AND "expires_at" > now() AND "role_ceiling" IS NULL;
