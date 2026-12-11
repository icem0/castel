-- castel: server-side sync cursor `sync_am` (Migration 0036).
--
-- The incremental snapshot (`GET /api/sync/snapshot?since=`) used to filter
-- on `geaendert_am` / `erstellt_am`. Those columns are LWW timestamps that
-- partly come from the client (an offline edit keeps the time it was made),
-- and the server-set ones are taken before the push transaction commits.
-- Both let a row slip behind a client's `since` marker, so it was never
-- pulled again.
--
-- `sync_am` is set by the database itself on every INSERT/UPDATE with
-- `clock_timestamp()` (the moment of the write, not the transaction start).
-- The snapshot filters on it with an overlap window, so a row whose
-- transaction commits a little later is still delivered on the next pull.
-- `geaendert_am` stays the LWW value and is not touched here.
--
-- Existing rows get the migration time: every client re-pulls everything
-- once after the update, which also heals gaps from before this fix.
--
-- Idempotency: ADD COLUMN IF NOT EXISTS, CREATE OR REPLACE FUNCTION,
-- DROP TRIGGER IF EXISTS, CREATE INDEX IF NOT EXISTS.

CREATE OR REPLACE FUNCTION castel_setze_sync_am() RETURNS trigger AS $$
BEGIN
  NEW.sync_am := clock_timestamp();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'artikel',
    'standorte',
    'commission',
    'buchungen',
    'bestand',
    'einstellungen',
    'hersteller',
    'artikel_standort_mindestbestaende',
    'akku_netzteile',
    'akku_projekte',
    'akku_bestellungen',
    'etiketten_bogen_layout'
  ]
  LOOP
    EXECUTE format(
      'ALTER TABLE %I ADD COLUMN IF NOT EXISTS sync_am TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()',
      t
    );
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_sync_am', t);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION castel_setze_sync_am()',
      t || '_sync_am',
      t
    );
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON %I (sync_am)', t || '_sync_am_idx', t);
  END LOOP;
END;
$$;
