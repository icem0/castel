-- castel: Branding-Bilder der Darstellung (Migration 0035).
--
-- Banner-Logo, PDF-Logo und App-Icon (192/512 px) werden server-weit vom
-- Admin gepflegt (Einstellungen → Administration → Darstellung). Die Bilder
-- liegen bewusst in der DB statt im Dateisystem: sie sind klein (≤ 512 kB),
-- und `pg_dump` sichert sie ohne Zusatzschritt im Backup mit.
--
-- `art` ist der feste Slot, `sha256` die Version (Cache-Busting in den
-- öffentlichen URLs `/api/branding/bild/<art>?v=<sha256>`).
--
-- Idempotenz: CREATE TABLE IF NOT EXISTS, Constraint wird vorher entfernt.

CREATE TABLE IF NOT EXISTS branding_bilder (
  art TEXT PRIMARY KEY,
  content_type TEXT NOT NULL,
  daten BYTEA NOT NULL,
  sha256 TEXT NOT NULL,
  groesse INTEGER NOT NULL,
  geaendert_am TIMESTAMPTZ NOT NULL DEFAULT now(),
  geaendert_von TEXT NOT NULL
);

ALTER TABLE branding_bilder DROP CONSTRAINT IF EXISTS branding_bilder_art_check;
ALTER TABLE branding_bilder
  ADD CONSTRAINT branding_bilder_art_check
  CHECK (art IN ('logoBanner', 'logoPdf', 'icon192', 'icon512'));

ALTER TABLE branding_bilder DROP CONSTRAINT IF EXISTS branding_bilder_content_type_check;
ALTER TABLE branding_bilder
  ADD CONSTRAINT branding_bilder_content_type_check
  CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp'));
