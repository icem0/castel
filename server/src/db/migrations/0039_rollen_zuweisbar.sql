-- castel: assignable roles (Migration 0039).
--
-- Every role of the table `rollen` can be given to a user now; the API checks
-- the ids. The old CHECK only knew the three seed roles.
--
-- `user` is no longer added to every role stack (otherwise a read-only role
-- would always be able to book). So `lagerist` gets the basic rights itself —
-- existing users hold {user, lagerist} and notice no difference.
--
-- Idempotent: DROP CONSTRAINT IF EXISTS, ON CONFLICT DO NOTHING. The new roles
-- get their rights only when this migration creates them, so a role an admin
-- already made under the same id stays as it is.

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_rollen_check;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_rollen_nicht_leer;
ALTER TABLE users ADD CONSTRAINT users_rollen_nicht_leer CHECK (cardinality(rollen) >= 1);

-- The base role must never be switched off (the API refuses it since 1.1.94).
UPDATE rollen SET aktiv = true WHERE id = 'user' AND NOT aktiv;

INSERT INTO rollen_berechtigungen (rolle_id, berechtigung)
SELECT 'lagerist', recht
FROM unnest(ARRAY[
    'artikel.lesen',
    'standort.lesen',
    'mindestbestand.lesen',
    'katalog.lesen',
    'buchung.erstellen',
    'buchung.storno',
    'kommission.beitragen',
    'etikett.drucken',
    'geraet.lokal'
]) AS recht
WHERE EXISTS (SELECT 1 FROM rollen WHERE id = 'lagerist')
ON CONFLICT DO NOTHING;

WITH neu AS (
  INSERT INTO rollen (id, name, beschreibung, erstellt_am) VALUES
    ('nur-lesen', 'Nur lesen', 'Bestand, Artikel und Buchungen ansehen, nichts ändern.', '2026-12-22T00:00:00Z')
  ON CONFLICT (id) DO NOTHING
  RETURNING id
)
INSERT INTO rollen_berechtigungen (rolle_id, berechtigung)
SELECT neu.id, recht
FROM neu, unnest(ARRAY[
    'artikel.lesen',
    'standort.lesen',
    'mindestbestand.lesen',
    'katalog.lesen',
    'geraet.lokal'
]) AS recht;

WITH neu AS (
  INSERT INTO rollen (id, name, beschreibung, erstellt_am) VALUES
    ('buchhaltung', 'Buchhaltung', 'Lesen, Einkaufspreise sehen, Inventur einsehen und exportieren.', '2026-12-22T00:00:00Z')
  ON CONFLICT (id) DO NOTHING
  RETURNING id
)
INSERT INTO rollen_berechtigungen (rolle_id, berechtigung)
SELECT neu.id, recht
FROM neu, unnest(ARRAY[
    'artikel.lesen',
    'standort.lesen',
    'mindestbestand.lesen',
    'katalog.lesen',
    'geraet.lokal',
    'einkaufspreis',
    'inventur.lesen',
    'inventur.export'
]) AS recht;

WITH neu AS (
  INSERT INTO rollen (id, name, beschreibung, erstellt_am) VALUES
    ('lagerleitung', 'Lagerleitung', 'Alles rund ums Lager inklusive Preise, Stammdaten, Akkutausch und Import, ohne Benutzer und Backup.', '2026-12-22T00:00:00Z')
  ON CONFLICT (id) DO NOTHING
  RETURNING id
)
INSERT INTO rollen_berechtigungen (rolle_id, berechtigung)
SELECT neu.id, recht
FROM neu, unnest(ARRAY[
    'artikel.lesen',
    'standort.lesen',
    'mindestbestand.lesen',
    'katalog.lesen',
    'buchung.erstellen',
    'buchung.storno',
    'kommission.beitragen',
    'etikett.drucken',
    'geraet.lokal',
    'artikel.schreiben',
    'artikel.loeschen',
    'standort.schreiben',
    'mindestbestand.schreiben',
    'inventur.stichtag',
    'inventur.lesen',
    'inventur.erstellen',
    'inventur.abschliessen',
    'inventur.export',
    'standort.loeschen',
    'einkaufspreis',
    'stammdaten.verwalten',
    'akkutausch.verwalten',
    'import.fuehren'
]) AS recht;

-- Rights that only the admin role can have (see NUR_ADMIN_BERECHTIGUNGEN).
DELETE FROM rollen_berechtigungen
WHERE rolle_id <> 'admin'
  AND berechtigung IN ('benutzer.verwalten', 'backup.verwalten', 'entwicklung');

-- User, role, key and device administration is logged from now on.
-- `etiketten_bogen_layout` was missing in the list as well.
ALTER TABLE audit_log DROP CONSTRAINT IF EXISTS audit_log_entitaet_check;
ALTER TABLE audit_log ADD CONSTRAINT audit_log_entitaet_check
  CHECK (entitaet IN (
    'artikel',
    'standort',
    'buchung',
    'kommission',
    'foto',
    'user',
    'rolle',
    'api_key',
    'geraet',
    'datenbank',
    'einstellung',
    'lieferant',
    'hersteller',
    'hersteller_artikel',
    'datanorm_import',
    'artikel_standort_mindestbestand',
    'akku_netzteil',
    'akku_projekt',
    'akku_bestellung',
    'etiketten_bogen_layout',
    'inventur_stichtag',
    'inventur_position',
    'bestand'
  ));
