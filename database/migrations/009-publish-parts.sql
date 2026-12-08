-- ============================================================
-- Migration 009 — one message per library publish
-- ============================================================
-- Run once in the Supabase SQL editor. Safe to re-run (fully idempotent).
-- Expand-only: adds one table and changes nothing that exists.
--
-- Figma can deliver one library publish as several LIBRARY_PUBLISH events:
-- "There will be a separate LIBRARY_PUBLISH event for each type of published
-- library asset (components, styles, and/or variables). Additionally,
-- publications with a large number of assets (typically hundreds) will also be
-- split into multiple separate events."
-- (developers.figma.com/docs/rest-api/webhooks-events/#library-publish-event)
--
-- Each event used to post its own message. With this table, the webhook stores
-- each part, waits for the rest, and the last part's invocation claims the
-- whole group and sends one message (backend/lib/publish-batch.js).
--
-- What a row holds, and for how long:
--   * part_key — a SHA-256 of the part, so a Figma retry of the same part is
--                recognised instead of sent again.
--   * payload  — the part's file name, description, publisher and item names,
--                needed only until the message goes out. The backend sets it to
--                NULL right after sending (and erases any it missed after ten
--                minutes). The Figma passcode is never stored.
--   * rows     — deleted after a day.
--
-- Until this migration runs, the backend sends one message per event, as
-- before; it needs no deploy order.

CREATE TABLE IF NOT EXISTS publish_parts (
  id              BIGSERIAL PRIMARY KEY,
  part_key        TEXT NOT NULL UNIQUE,
  figma_file_key  TEXT NOT NULL,
  webhook_id      TEXT NOT NULL,
  publisher_id    TEXT NOT NULL DEFAULT '',
  payload         JSONB,
  received_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  batch_key       TEXT,
  claimed_at      TIMESTAMPTZ
);

-- The webhook's lookup: unclaimed parts of one (file, webhook, publisher).
CREATE INDEX IF NOT EXISTS idx_publish_parts_group
  ON publish_parts (figma_file_key, webhook_id, publisher_id, received_at)
  WHERE batch_key IS NULL;
-- Housekeeping by age.
CREATE INDEX IF NOT EXISTS idx_publish_parts_received ON publish_parts (received_at);
-- Erasing a sent batch's payloads.
CREATE INDEX IF NOT EXISTS idx_publish_parts_batch ON publish_parts (batch_key);

-- RLS parity with the rest of the schema (service role bypasses; enable anyway).
ALTER TABLE publish_parts ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE tablename = 'publish_parts' AND policyname = 'srv_all'
  ) THEN
    CREATE POLICY srv_all ON publish_parts FOR ALL USING (TRUE) WITH CHECK (TRUE);
  END IF;
END $$;

-- PostgREST (the Supabase Data API) answers from a cached copy of the schema;
-- ask it to reload now rather than whenever it next notices.
-- docs.postgrest.org/en/stable/references/schema_cache.html
NOTIFY pgrst, 'reload schema';

-- Check (should return one row, publish_parts):
--   SELECT table_name FROM information_schema.tables WHERE table_name = 'publish_parts';
