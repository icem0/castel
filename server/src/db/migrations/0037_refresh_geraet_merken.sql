-- castel: "remember device" flag for refresh tokens (Migration 0037).
--
-- Refresh tokens now live much longer (REFRESH_TOKEN_TAGE, default 180 days,
-- renewed on every refresh). A user can opt out at login ("Angemeldet
-- bleiben" unchecked); such a session gets a browser-session cookie and a
-- short TTL. The flag is carried over on every token rotation.
--
-- Existing tokens count as remembered (they were persistent cookies before).
--
-- Idempotent: ADD COLUMN IF NOT EXISTS (both columns), CREATE INDEX IF NOT EXISTS.

ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS geraet_merken BOOLEAN NOT NULL DEFAULT true;

-- On rotation the old token points to its successor. If the refresh response
-- never reached the device (mobile network drop), the old cookie may be used
-- once more within a short grace period while the successor is still valid.
ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS ersetzt_durch TEXT;

-- Housekeeping of expired / revoked rows filters on ablauf_am.
CREATE INDEX IF NOT EXISTS refresh_tokens_ablauf_idx ON refresh_tokens (ablauf_am);
