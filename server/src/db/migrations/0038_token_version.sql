-- castel: session version per user (Migration 0038).
--
-- The value is copied into every JWT. A password change or reset increases
-- it, so JWTs issued before that moment stop working immediately instead of
-- living on until they expire. JWTs issued before this migration carry no
-- version and count as 0 — nobody is signed out by the update itself.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS.

ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;
