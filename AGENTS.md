# AGENTS

Regeln für alle Coding-Agents und Entwickler, die an diesem Projekt arbeiten.

## Architektur

- **Web-App / PWA** – läuft im Browser, installierbar, offline-fähig.
- **Offline-first** – die App funktioniert ohne Netzverbindung. Änderungen werden lokal in der Outbox gepuffert und bei vorhandener Verbindung mit der API synchronisiert.
- **Lokale Datenbank im Browser (Cache)** – die PWA persistiert eine vollständige Arbeitskopie lokal (IndexedDB via Dexie). Source of Truth ist die API (Fastify + PostgreSQL); der Client gilt als flüchtig und wird beim Sync überschrieben.

## Datenmodell

- **Bestand ist die Summe von Buchungen.** Es gibt keine überschreibenden Mengenupdates.
- Jede Buchung hat eine **UUID** (kein auto-increment, keine laufende Nummer) und einen Zeitstempel.
- Buchungen sind unveränderlich. Korrekturen erfolgen durch Storno- oder Gegenbuchungen.
- **Barcodes sind je Artikel eindeutig** (Migration `0031`, partieller UNIQUE-Index auf `artikel.barcode`, `NULL`/leere Werte ausgenommen). Der Server erzwingt das über `BARCODE_DUPLIKAT`, und die PWA prüft lokal vor dem Speichern, damit die Outbox keinen unbrauchbaren Op erhält.
- **Mindestbestand gilt je (Artikel, Standort)** — nicht mehr global pro Artikel. Die Konfiguration liegt in `artikel_standort_mindestbestaende` (PK = `(artikel_id, standort_id)`, LWW auf `geaendert_am`, Migration `0020`).
  - **Sparse**: eine Zeile existiert nur für einen *positiven* Wert. `0` bzw. ein leeres Feld = „kein Mindestbestand" (kein Alarm) und löscht die Zeile (Outbox-`delete`).
  - **Kein globaler Fallback**: `artikel.mindestbestand` ist deprecated und wird **nicht** ausgewertet. Der Server-Backfill (Migration 0020) und der lokale Dexie-Upgrade (v15) wandern bestehende globale Werte ins Hauptlager (aktiver Standard-Standort).
  - **Identität ist das Paar** (`artikelId#standortId`), keine eigene UUID — analog `einstellung` (`key#userId`). `entitaetIdFor` (Server) und `payloadIdFor` (PWA) bilden denselben String.
  - **Der Standard-Standort (Hauptlager) ist geschützt**: weder löschbar noch archivierbar (`PROTECTED_STANDORT`, DB-seitig geprüft).
  - Ein gelöschter Artikel/Standort nimmt seine Konfigurationen per `ON DELETE CASCADE` mit — das Löschen wird dadurch nicht blockiert (Buchungen und Mindestbestand-Ereignisse tun das weiterhin).

### Standort: Löschen vs. Umbenennen/Archivieren

- **Löschen** ist nur möglich, solange keine Zeile auf den Standort verweist. Der Server prüft `buchungen.standort_id`, `buchungen.standort_ziel_id` und `mindestbestand_ereignisse.standort_id` und wirft sonst `HAS_DEPENDENCIES` (HTTP 409). Der Client legt ein solches `delete` in die Quarantäne (`HARD_QUARANTINE_CODES`) — der User sieht erst beim Sync, dass es nicht geklappt hat.
- **Umbenennen und Archivieren laufen über `op: 'update'`** und sind daher **immer** erlaubt — der Resolver prüft beim Update keine Abhängigkeiten. Der Server wertet `update` per LWW auf `geaendert_am` aus.
- **Der Client prüft das Löschen vorab** (`referenzierteBuchungen` im Store, `StandortHatBuchungenError`): Sind lokal Buchungen vorhanden, die auf den Standort zeigen, wird gar kein `delete` in die Outbox geschrieben, sondern eine klare Meldung mit Verweis auf Umbenennen/Archivieren angezeigt. Grund: Buchungen sind append-only — eine lokal vorhandene Buchung existiert auch auf dem Server, der lokale Zähler ist also eine verlässliche Untergrenze für die Server-Prüfung.
- **Konsequenz für Server-Tools:** Wer Buchungen direkt in der DB löscht, erzeugt auf den Clients **Geister-Buchungen**. `reconcileBookings` markiert fehlende Buchungen nur als `nichtGespeichert` / `SERVER_MISSING` und löscht sie **nie**; der lokale Bestand (Summe der Buchungen) weicht dann dauerhaft vom Server ab. Buchungen dürfen deshalb nur per Storno-/Gegenbuchung korrigiert werden, nie per Direkt-DELETE.
  - **Ausnahme Entwicklerwerkzeug:** `POST /api/admin/buchungen/bulk-delete` (`server/src/admin/bulk-booking-routes.ts`) ist bewusst ein harter DELETE (Testdaten aufräumen) und setzt deshalb nach erfolgreichem Löschen **die Restore-Epoche** (`schreibeRestoreEpoch()`). Jeder Client verwirft beim nächsten Sync-Tick seine IndexedDB inkl. Outbox und zieht den vollen Snapshot — ohne Login, ohne Hand des Users. Ohne etwas Gelöschtem wird die Epoche **nicht** gesetzt (kein Grund, allen Geräten die DB wegzuwerfen). Wer trotzdem per Hand in der DB löscht (`psql`), umgeht den Mechanismus und bekommt die Geister wie oben beschrieben.
  - **`POST /api/admin/db/clear` setzt die Epoche bewusst NICHT**: nach dem Leeren ist `server = 0`, die Geister-Bereinigung (`divergent()`) greift nicht, und der Reseed-Weg („Server aus lokalen Daten aufbauen") braucht genau diese lokalen Daten noch. Ein Epoche-Bump würde die Clients auslöschen und den Reseed unmöglich machen.
- **Der User kann seine lokale DB immer selbst neu aufbauen** — *Einstellungen → Daten → Lokaler Speicher (Gerät)* (`src/views/GeraetView.vue`, Route `einstellungen-geraet`, **ohne** `requiresAdmin`). Die IndexedDB ist laut Architektur flüchtig, deshalb darf der Reset nicht Admin-only sein (er lag vorher nur im Entwickler-/Backup-View). Die Ansicht zeigt Zähler lokal vs. Server, warnt explizit, wenn noch Outbox-Änderungen offen sind (die beim Reset verloren gehen), und nutzt dasselbe `resetLocalDbAndPull()` wie der Admin-Button.

### Geräte-Reset (serverseitig ausgelöster lokaler DB-Reset)

- Ein PWA-Endgerät meldet sich mit einer selbst erzeugten UUID (im `localStorage` gespeichert, überlebt also ein IndexedDB-Wisch) per Heartbeat `POST /api/sync/device-heartbeat` (`src/services/sync/geraet-reset.ts`) beim Server. Der Server ordnet das Gerät dem angemeldeten User zu (`geraete`-Tabelle, Migration `0027`, PK = Geräte-UUID, FK `user_id` → `users` mit `ON DELETE CASCADE`) und speichert einen Fingerprint (User-Agent, App-Version, IP).
- Der Admin kann das Reset-Flag pro Endgerät (`POST /api/admin/geraete/:deviceId/reset`) oder für alle Endgeräte eines Users auf einmal (`POST /api/admin/geraete/user/:userId/reset`) setzen — Entwicklermenü → Geräte (`src/views/DevelopmentView.vue`). `reset_am = now()` setzt den Flag; `reset_am = null` hebt ihn wieder auf.
- Der Sync-Worker fragt bei jedem Lauf (und direkt nach erfolgreichem Online-Login in `src/stores/auth.ts`) den Heartbeat ab. Ist `reset_am` neuer als der zuletzt lokal angewendete Resetzeitstempel (`castel.device.lastAppliedResetAt` im `localStorage`, ausserhalb der IndexedDB), löscht das Gerät seine komplette lokale IndexedDB inkl. Outbox, zieht einen vollen Server-Snapshot, merkt sich den Zeitstempel und lädt neu. Der Flag gilt nur für dieses eine Endgerät; ein neuer Flag führt zu einem weiteren Reset, derselbe wird nicht zweimal angewendet.
- Datenverlust: nicht übertragene Outbox-Änderungen gehen verloren — gleiches Prinzip wie bei Restore-Epoche / `pg_restore` (Server ist Source of Truth, Client ist flüchtig).

### Akkutausch: Planung und Bestell-Snapshots

- **Projektakkus: Hinzufügen ist rollenoffen.** Jede Rolle mit Buchungsrecht darf einen neuen Projektakku anlegen (`akku_projekt`, `op: 'create'`). Bearbeiten und Löschen (beides als `op: 'update'`/Soft-Delete gepusht) bleiben Admin-only — der Resolver wirft sonst `VALIDATION`, der Store (`projektSpeichern`/`projektLoeschen`) schreibt solche Ops gar nicht erst in die Outbox.

- **Der Bedarf kommt aus der Netzteilliste** — Geräte, deren Fälligkeit (`einbaudatum` + `intervall_jahre`) ins gewählte Quartal fällt (× `anzahl`), gruppiert über die Kapazitätsbänder der `akkuTypen` — **plus** die Projektakkus des Quartals. Nichts anderes speist den Bedarf an.
- **Die „zur freie Verfügung" (Puffer) ist eine reine Konfiguration**: der Mindestbestand des Akku-Artikels am **Hauptlager** (`artikel_standort_mindestbestaende`). Sie wird von allen mit `mindestbestand.schreiben` gepflegt (Lagerist + Admin; Plantabelle, Einstellungen → Akku-Größen) und dient **ausschließlich** der Bestellmenge:
  `bestellmenge = max(0, bedarf − max(0, bestand) + puffer)`.
  Der Puffer wird **nie** aus dem Bestand oder dem Bedarf umgerechnet — kein `verfuegbar`-Zwischenwert, keine automatische Nachführung.
- **„Bestellt" archiviert einen Snapshot** in `akku_bestellungen` (Migration `0024`): eingefrorene Plantabelle (`zeilen` als JSONB), Inventur-Stichtag und Kürzel der auslösenden Person. `bestellt_am` setzt der Server (Source of Truth), `create` ist per UUID idempotent.
- **Ein bestelltes Quartal ist gedeckt**: `berechnePlanung` bekommt `bereitsBestellt` und liefert dann Bestellmenge 0 (leere Bestellliste). Der Bedarf bleibt sichtbar, die bestellte Menge steht im Archiv.
- **Nur die letzte Bestellung ist rückgängig zu machen.** Ein `update`-Op (`op: 'update'`, Entity `akku_bestellung`) setzt `storno = true` + `storno_am` (Server-Zeit). Der Server prüft, dass die Zielzeile die **neueste** ist (`ORDER BY bestellt_am DESC LIMIT 1`) — sonst `NICHT_LETZTE_BESTELLUNG` (Client legt das Outbox-Item sofort still, `HARD_QUARANTINE_CODES`).
- **Der Snapshot bleibt Historie.** Die Zeile wird nicht gelöscht; `storno`-Bestellungen zählen nicht mehr als „bestellt" für ihr Quartal (`bestellungFuerQuartal` filtert sie), das Quartal kann also erneut bestellt werden.
- **Nebenwirkung wird zurückgenommen.** „Bestellt" setzt den Mindestbestand der Akku-Artikel mit Bedarf am Hauptlager auf **den Bedarf** (nicht auf `Bedarf − Bestand` — sonst zählt der Puffer in der Bestellmenge doppelt). Größen **ohne** Bedarf bleiben unangetastet — ihr Admin-Puffer wird nicht überschrieben. Der Snapshot merkt sich den alten Puffer in `zeilen[].reserve` (sowie `artikelId` und `standort_id`), das Rückgängig-Machen schreibt ihn zurück (0 entfernt die sparse Zeile).
- **Der Snapshot-Filter zieht Stornos nach**: `bestellt_am > since OR storno_am > since` — sonst käme das Rückgängig-Machen auf anderen Geräten nie an.

### Benutzerrechte: Rollen & Berechtigungen

Die Rechte sind **stapelbar**: ein User kann mehrere Rollen haben, die Berechtigungen werden vereinigt. `admin` ist die Obergrenze (hat alles) und exklusiv.

- **Rollen sind DB-basiert** (Migration `0030`): Tabelle `rollen` (`id` = interner Schlüssel/Slug, `name` = Anzeigename, `beschreibung`, `aktiv`, `erstellt_am`) und `rollen_berechtigungen` (`rolle_id` → `rollen.id`, `berechtigung` = Permission-String).
- **Mitgelieferte Rollen**: `user`, `lagerist`, `nur-lesen`, `buchhaltung`, `lagerleitung`, `admin` (Migrationen `0030`, `0039`). `admin` ist geschützt: nicht löschbar, nicht umbenennbar, hat immer alle Berechtigungen. Die Standardmatrix steht doppelt (`server/src/domain/rollen.ts`, `src/domain/rollen.ts`), `rollen-drift.test.ts` hält beide gleich.
- **Neue Rollen** legt der Admin unter `/einstellungen/rollen` an (Schlüssel wird aus dem Namen gebildet) und vergibt sie unter `/einstellungen/user` wie jede andere. `users/routes.ts` prüft, dass eine Rolle existiert und aktiv ist (`ROLLE_UNGUELTIG`). Eine zugewiesene Rolle ist nicht löschbar (`ROLLE_IN_USE`).
- **`user` wird nicht mehr automatisch ergänzt** (seit v1.1.95), nur ein leerer Stapel wird zu `user`. Sonst könnte „Nur lesen“ nie weniger dürfen. `lagerist` hat deshalb die Basisrechte selbst.
- **Immer erlaubt** (`IMMER_BERECHTIGUNGEN`): Artikel, Standorte und Mindestbestand lesen. Die App arbeitet auf einer lokalen Kopie, ohne Lesen gibt es keine App. **Nur Admin** (`NUR_ADMIN_BERECHTIGUNGEN`): Benutzer, Backup, Entwicklung. Jedes davon führt zu vollem Zugriff, die API lehnt sie für andere Rollen ab und die Oberfläche bietet sie nicht an.
- **Verwaltung wird protokolliert** (`domain/audit.ts` → `audit_log`): Benutzer, Rollen, API-Keys, Geräte-Reset und Leeren der Datenbank. Nie Passwörter, Hashes oder Keys in `daten` schreiben. Neue Werte für `entitaet` brauchen zusätzlich eine Migration (CHECK `audit_log_entitaet_check`).
- **`user` ist die Rückfallrolle** und kann weder deaktiviert noch gelöscht werden. Deaktivierte Rollen liefert `GET /api/rollen` mit `aktiv: false` mit (Verwaltung), für die Rechteprüfung zählen sie nicht.
- **Es bleibt immer ein aktiver Admin**: Herabstufen, Deaktivieren und Löschen des letzten Admins antworten mit `LAST_ADMIN`.
- **Sync-`create` ist kein Umweg um ein Recht**: Trifft es auf eine vorhandene ID, gelten die Regeln für `update`. Ohne Änderungsrecht (Kommission, Projektakku) wird es angenommen, ändert aber nichts, damit ein wiederholter Push die Outbox leert. Vertrauliche Felder (`einkaufspreis`, `rabattsatz`) und `standort.standard` (`globalEinstellung`) bleiben ohne Recht auf dem Server-Wert.
- **Storno**: Menge, Artikel und Standort leitet der Server aus dem Original ab, `storno` ist bei diesem Typ immer `true`. Fremde Buchungen stornieren und Inventur buchen darf bewusst jeder mit Buchungsrecht (Entscheidung Matthias, 2026-12-22).
- **Berechtigungen** werden pro Rolle per Checkbox zugewiesen. Bekannte Berechtigungen stehen in `server/src/domain/rollen.ts` (`KNOWN_PERMISSIONS`).
- **Datenmodell User**: `users.rollen TEXT[]` (Migration `0029`) — z.B. `{user}`, `{user,lagerist}`, `{admin}`. Die alte Spalte `users.rolle` (`'admin'|'user'`) **bleibt** und wird **dual geschrieben** (`legacyRolle()`), damit ältere Server-Container während eines Rollouts die Admin-Rolle erkennen.
- **Rollenänderung wirkt sofort**: `authenticate()` (Server) liest die Rollen bei **jedem** Request frisch aus der DB — der JWT ist nicht mehr die Wahrheit über die Rolle. Die PWA holt ihre Rechte aus der Login-Antwort bzw. `/api/auth/me` (`session.berechtigungen`) und aktualisiert die Session beim Start (`auth.aktualisiereSession()`).
- **Server ist die Autoritaet**: der Sync-Resolver prüft **jede** Entity gegen die Matrix (`pruefeBerechtigung()` in den Resolvern unter `server/src/sync/resolver/`, je Entity-Gruppe eine Datei; `resolver.ts` hält `resolvePush` und `pushSchema`. Matrix wird pro Request aus der DB geladen).
  - Ein Berechtigungsfehler ist ein `ValidationError` (`VALIDATION`) **pro Op** — der Batch läuft weiter, der Client legt das Outbox-Item nach `QUARANTINE_THRESHOLD` still.
- **Client-Gates**: `auth.hat('…')` (Auth-Store) statt `auth.istAdmin`. Der Router nutzt `meta.requiresPermission: Permission[]` (Route-Meta ist in `src/router/index.ts` typisiert).
- **Rollen-Verwaltung UI** unter `/einstellungen/rollen` (nur Admin): eine Karte je Rolle, ein Formular für Anlegen und Bearbeiten.
- **`standardStandortId` bleibt Admin-only** (`globalEinstellung`). `resolveEinstellung` (Server) lehnt jeden Push des Keys von Nicht-Admins ab — auch für die eigene User-ID (`ADMIN_ONLY_PER_USER_KEYS`). Bestehende Outbox-Einträge von Nicht-Admins laufen in die Quarantäne (`VALIDATION` pro Op, kein Batch-Abbruch).
- **Bewusst unverändert**: das **Storno-Verhalten** (heute darf jeder jeden Storno stoßen — serverseitig nicht eingeschränkt). Eine Permission `buchung.stornoFremd` ist in der Matrix vorbereitet, aber **nicht aktiviert**, damit kein Workflow bricht.

### Benutzerrechte: Admin-only-Bereiche

- **Durch Berechtigungen geschützt (Routing via `meta.requiresPermission` + `auth.hat(...)`, standardmäßig Admin, einzelne Rechte sind vergebbar)**: Benutzerverwaltung, Rollen-Verwaltung, Artikel-/Akku-Typen, Kommissionen (Verwaltung), Lieferanten, Backup, Entwicklung, CSV-Import, **API-Keys**. **Mindestbestand-Panel** und **Mindestbestand-Alarm** sind für jede Rolle lesbar (Route `/einstellungen/mindestbestand` ohne Gate); der Bestell-Link, „als bestellt markieren" und die Mindestbestand-Konfiguration (Artikel-Detail-View) sind `akkutausch.verwalten` bzw. `mindestbestand.schreiben` vorbehalten.
- **Standorte** sind jetzt `standort.schreiben` — das darf auch der **Lagerist**; nur das Löschen (`standort.loeschen`) bleibt Admin-Sache. Das **Anlegen eines Artikels** ist `artikel.schreiben` (Lagerist + Admin) — ein normaler User darf Artikel nur lesen.
- **Einstellungen-Menü (`SettingsView.vue`)**: die Links *CSV-Import*, *Backup* und *API-Keys* sowie der **gesamte Stammdaten-Block** (Standorte, Artikel-/Akku-Typen, Kommissionen, Lieferanten) richten sich nach der jeweiligen Berechtigung. Bewusst offen für alle Rollen: *Lokaler Speicher (Gerät)*, *Artikel-Kataloge*, *Etiketten*, **Mindestbestand-Panel**, **Mindestbestand-Alarm** und der Akkutausch-Zugriff (Toggle `globalEinstellung`). Der **Inventur**-Link im Stammdaten-Block führt nach `/einstellungen/inventur` (`inventur.lesen`); dort liegen auch die Inventur-*Einstellungen* (Stichtag, Vorlauf-Tage) — in den Haupteinstellungen steht dazu **kein** Feld mehr.

### Preise, Rabatt und Lagerwert

- **Geld ist immer eine Ganzzahl in Cent** — `artikel.listenpreis`, `artikel.einkaufspreis`, `hersteller_artikel.preis_*_cent`. Auch die PWA speichert beide Preise in Cent (Dexie v17 hat den früheren Euro-Wert des Artikelformulars umgestellt). Die UI rechnet in Euro und wandelt an der Formulargrenze um (`src/domain/geld.ts`).
- **Der Ø-Rabatt liegt am Lieferanten** (`hersteller.rabattsatz`, NUMERIC(5,2) in Prozent, Migration `0022`). `hersteller` ist die Lieferanten-Stammdaten-Entität, an der die Artikel hängen (`artikel.hersteller_id`); der Freitext `artikel.lieferant` ist nur der Spiegel für DATANORM/CSV. **In der Oberfläche heißt `hersteller` immer „Lieferant“** (Texte, Doku); Identifier, Tabellen, Sync-Entity und Route bleiben aus Kompatibilitätsgründen `hersteller`. Der Freitext heißt im UI „Lieferantenbezeichnung (Import)“. Das Wort „Hersteller“ nicht wieder in UI-Texte einführen.
  - **Vertraulich** wie der Einkaufspreis: nur Admins sehen und schreiben ihn. Der Snapshot strippt ihn für andere Rollen (`server/src/sync/preise.ts`), der Push-Resolver ignoriert ihn für Nicht-Admins.
- **EK-Erzeugung**: `EK = Listenpreis × (1 − rabattsatz / 100)` (reine Logik in `src/domain/rabatt.ts`). Beim Ändern des Listenpreises (Artikelformular/-detail, Katalogübernahme) wird der EK automatisch erzeugt; beim Ändern des Rabattsatzes werden die EKs aller Artikel des Lieferanten neu berechnet (`artikelStore.berechneEinkaufspreise`).
- **Lagerwert** = Σ (Bestand je Artikel/Standort ÷ VE × EK) — nur positive Bestände, Artikel ohne EK werden gezählt und ausgelassen (`lagerwertAuswertung` in `src/domain/statistik.ts`, Admin-only im Dashboard).

### Konfiguration vs. Einstellungen

Klar trennen — beides kommt **nicht** zusammen in der DB ab:

- **Konfiguration** (App-weit, ENV, beim Container-Start): `JWT_SECRET`, `CORS_ORIGIN`, `FOTOS_MAX_BYTES`, `RATE_LIMIT_*`, `LOG_LEVEL`, `COOKIE_*`, `DB_*`. Wird vom API-Container aus der `.env` gelesen, lebt nicht in PostgreSQL.
- **Postgres-Loglevel**: `PG_LOG_LEVEL` in der `.env` (Postgres-GUC `log_min_messages`, Werte `debug5`..`panic`). Wenn leer, wird aus `LOG_LEVEL` gemappt (`trace→debug2`, `debug→debug1`, `info→info`, `warn→warning`, `error→error`); Default ohne beide: `warning`. Bei `debug*/info/notice` aktiviert der `db.command:` in `docker-compose.yml` zusätzlich `log_statement=all` + `log_duration=on` → **jedes** SQL-Statement landet im Log. Nur zum Debuggen setzen, danach wieder auf `warning`/`error` (Log-Flut!).
- **Einstellungen** (User-/Fach-Präferenzen, änderbar zur Laufzeit, Cross-Device-synchronisiert): `artikelTypen` (global, Admin-only), `sprache` und `standardStandortId` (per-User). Liegen in der `einstellungen`-Tabelle (PK = `(key, user_id)`), LWW auf `geaendert_am`. Die PWA spiegelt sie zusätzlich in IndexedDB (Dexie, Compound-Key `[key+userId]` seit Dexie-Schema v5/v6, aktueller Schema-Stand v17 in `src/db/database.ts`; `userId = ''` als globaler Marker — Domäne arbeitet mit `null`).
- **`kommissionen` ist add-only für Nicht-Admins.** Die globale Kommissionen-/Projektliste wird im Buchungsformular als Auswahl angeboten; jeder User darf dort eine neue Kommission anlegen. Der Server merged solche Beiträge mit dem gespeicherten Stand (Union, `server/src/domain/kommissionen.ts` + `ADD_ONLY_KEYS` in `server/src/sync/resolver/einstellung.ts`) und speichert das Ergebnis mit einem Zeitstempel, der neuer als beide Stände ist — so holt der Client die gemergte Liste per Pull nach. Entfernen und Sortieren bleiben exklusiv beim Admin (`/einstellungen/kommissionen`); ein Admin-Schreibvorgang ersetzt die Liste (LWW) und kann dabei einen zwischenzeitlich ergänzten Eintrag eines Users verwerfen.
- **`kommissionenAngepinnt` (global, `stammdaten.verwalten`):** JSON-Liste angepinnter Kommissionsnamen, gepflegt auf `/einstellungen/kommissionen` (Anpinnen/Abpinnen). Die Auswahl im Buchungsformular zeigt angepinnte Kommissionen zuerst, danach alle übrigen — beide Gruppen alphabetisch (`sortiereKommissionen` in `src/composables/useKommissionen.ts`); die frühere manuelle Reihenfolge (hoch/runter) entfällt. Validierung wie `kommissionen` (`parseKommissionenWert`), User-Slot wird abgelehnt. Key steht in `EINSTELLUNG_KEYS`, `GLOBAL_KEYS` und `GLOBAL_SETTING_KEYS`. Entfernt der Admin eine Kommission, fällt ihr Pin mit weg.
- **Persistenz**: `einstellungen` läuft über das `pgdata`-Volume des API-Containers, nicht über ein eigenes Volume. Backups via `pg_dump`.

### Kommission: Kamera-Scan (OCR) und Merk-Fenster

- **Der Kommission-Scan läuft komplett offline im Browser.** tesseract.js (`src/composables/useKommissionOcr.ts`) läuft als WebAssembly im Client — kein Server-Roundtrip, kein Datenschutzproblem. Die Textextraktion (Keyword-Praefixe `Projektnummer:`, `AA:`, `SA:`, `Servicenummer`, … plus der bestehende Label-Block-Parser) liegt pure in `src/domain/kommission-ocr.ts`.
- **Die OCR-Assets liegen lokal, nicht beim CDN.** `scripts/fetch-ocr-assets.mjs` (npm-Skript `ocr:assets`, angehängt an `predev`/`prebuild`) legt `public/tesseract/` (Worker + WASM-Cores) und `public/tessdata/` (`eng.traineddata.gz`) an. Beide Verzeichnisse sind gitignored — die Assets entstehen erst beim Build. Schlägt der Download fehl, warnt das Skript nur; der Build darf daran **nicht** scheitern, die OCR meldet dann zur Laufzeit einen klaren Fehler.
- **Die Assets werden NICHT precached** (`globIgnores` in `vite.config.ts`) — die ~12 MB WASM-Cores kommen erst beim ersten Kamera-Scan dran und werden dann per `runtimeCaching` (`castel-ocr`, CacheFirst) offline gehalten.
- **Der Ablauf ist bewusst zweistufig:** „Bild aufnehmen" fixiert den markierten Streifen als Bild (das User sieht, was ausgewertet wird), „Auswerten" startet erst die OCR. Ein versteckter Button ist hier keine Option — die Aktionsleiste liegt ausserhalb des Kamera-Fensters (`overflow: hidden` dort würde sie abschneiden).
- **Das Scan-Feld ist ein breiter Streifen** (92 % breit × 14 % hoch, ca. 11:1), nicht quadratisch — quadratische Ausschnitte liefern deutlich schlechtere OCR-Treffer. Der Streifen ist verschiebbar; die Hoehe per Griff aenderbar.
- **Crop-Geometrie:** `object-fit` verschiebt das Bild im Container. `berechneVideoAusschnitt()` (`src/domain/kommission-ocr.ts`) rechnet den Streifen deshalb in die Video-Pixel um — ohne diese Umrechnung laeuft die OCR ins Leere. Ebenso muss auf ein echtes Videobild gewartet werden (`videoWidth > 0`), sonst ist der Canvas 1×1 Pixel.
- **Treffer-Logik:** nach der OCR wird gegen die bestehenden Kommissionen gematcht (`matcheKommission`). Ein Treffer wird uebernommen, **ohne** neu anzulegen; ohne Treffer wird der User **gefragt**, ob eine neue Kommission angelegt werden soll (die Kommission wird nie ungefragt erzeugt). Die Nummer ist vor dem Uebernehmen korrigierbar.
- **Die zuletzt gebuchte Kommission bleibt 2 Stunden vorausgewaehlt** (`src/services/kommission/merken.ts`, `MERKDAUER_MS`, Sliding Window pro User im localStorage). Nach 2 Stunden ohne Buchung mit Kommission ist das Feld wieder leer. Eine Buchung **ohne** Kommission loescht die Merkung — sonst taucht eine alte Kommission ungefragt wieder auf.

### Outbox-Ops: Identität und Push-Vertrag

- **`op` ist pro Entity ein eigener Vertrag, nicht global.** Erlaubte Ops stehen an **zwei** Stellen und müssen deckungsgleich sein: `pushPayloadSchema` in `server/src/domain/validierung.ts` (HTTP-Validierung) und `pushSchema` in `server/src/sync/resolver.ts` (Typen). Die PWA schreibt die Ops in den Stores (`queueOp(entity, op, payload)`).
- **Ein Schema-Mismatch ist kein Einzelfehler, sondern ein Batch-Abbruch.** `POST /api/sync/push` validiert den Request-body komplett und antwortet mit **HTTP 400** — der Worker markiert daraufhin **alle** Ops im Batch als fehlgeschlagen und retryt sie für immer (bei Batch-Fehlern greift **keine** Quarantäne, `QUARANTINE_THRESHOLD` wirkt nur pro Op im `result.errors`-Pfad). Ein einziges unpassendes Op legt damit die **gesamte** Outbox still (buchungen inklusive).
- **`etiketten_bogen_layout`** ist deshalb explizit dokumentiert: Identität ist der **User** (`unique Index auf user_id`, eine Zeile pro User), nicht die UUID. Die PWA kennt den Server-Stand nicht und queued immer **`upsert`** (analog `einstellung`); `delete` (Reset auf Defaults) trägt **den vollständigen Datensatz** — das Payload-Schema akzeptiert für `delete` zusätzlich nur (`id`, `userId`), damit ältere Clients nicht den ganzen Push brechen. LWW läuft auf `geaendert_am`.
- **Abgelehnte Ops in der Oberfläche** (`src/components/SyncQuarantaene.vue`, Logik pure in `src/domain/sync-ablehnung.ts`): Der Code wird aus `lastError` (`CODE: message`) bzw. dem Quarantäne-Grund gelesen und je Code als verständlicher Satz gezeigt (de/en unter `app.sync.ablehnung`), der Servertext steht nur unter *Details*. Aktionen: *erneut senden* (`releaseQuarantine`) und *verwerfen* (`discardQuarantine`; bei `CONFLICT` heißt das „Server-Fassung übernehmen“). Ein neuer Server-Code bekommt dort einen Text, sonst fällt er auf „UNBEKANNT“ zurück.
- **Verwerfen einer abgelehnten Buchung löscht sie lokal** (`discardQuarantine`, nur `buchung/create` mit `pendingSync`): Sie hat den Server nie erreicht und würde den lokalen Bestand sonst dauerhaft verfälschen. Bei einer Umlagerung gehen die zweite Hälfte (`paarId`) und deren Op mit. Bereits synchronisierte Buchungen bleiben unangetastet (Korrektur nur per Storno).
- **Regel für neue Entities**: Schema (Server) + Store-`queueOp` (PWA) + Test, der das exakte vom Client gesendete Op durch `pushPayloadSchema` jagt, immer zusammen ändern.

### Sync-Cursor `sync_am` (inkrementeller Pull)

- **Der Pull filtert auf `sync_am`, nie auf `geaendert_am`/`erstellt_am`.** Jede inkrementell synchronisierte Tabelle hat seit Migration `0036` die Spalte `sync_am`, die ein DB-Trigger bei jedem INSERT/UPDATE mit `clock_timestamp()` setzt. `geaendert_am` bleibt der LWW-Wert und kann vom Client stammen (Offline-Änderung) — als Cursor taugt er nicht.
- **Überlappungsfenster**: `GET /api/sync/snapshot` liest ab `since − SYNC_OVERLAP_MS` (120 s, `server/src/sync/cursor.ts`), weil eine Zeile erst beim Commit sichtbar wird. Doppelte Zeilen sind harmlos, der Client spielt idempotent ein. `serverTime` kommt aus der DB-Uhr und wird **vor** den Abfragen gelesen.
- **Neue synchronisierte Tabelle**: Spalte + Trigger + Index wie in `0036_sync_am.sql` anlegen und im Snapshot auf `sync_am` filtern. Die Spalte steht bewusst nicht im Drizzle-Schema (wird nicht an Clients ausgeliefert).
- **`bestand` je Paar serialisieren**: Vor `berechneBestand` im Push `sperreBestandPaar()` aufrufen (Advisory-Lock bis Transaktionsende), sonst überschreiben parallele Pushes den Bestand mit einem Wert ohne die jeweils andere Buchung. `upsertBestandRow` setzt `geaendert_am` mit der DB-Uhr nach dem Lock.
- **Client**: `patchBestandNachPush` behält den Server-Zeitstempel der lokalen `bestand`-Zeile; ein lokaler Zeitstempel würde spätere Server-Zeilen im LWW-Vergleich verlieren lassen.

### Inventur

- **Berechtigungen (granular, stapelbar):** `inventur.lesen` (Bestand/Inventur-Stand, Liste „Artikel ohne Inventur", Archiv einsehen), `inventur.erstellen` (Inventur-Buchung anlegen, Bulk-Button „Inventurwert setzen"), `inventur.stichtag` (Stichtag + Vorlauf-Tage auf der Inventur-Seite setzen), `inventur.abschliessen` (Stichtag abschließen / Snapshot einfrieren), `inventur.export` (PDF/CSV für die Buchhaltung). Die Preisspalten im PDF benötigen zusätzlich `einkaufspreis` (nur Admin). `admin` hat alle automatisch. `lagerist` bekommt `inventur.lesen`, `inventur.erstellen`, `inventur.stichtag`, `inventur.export`, `inventur.abschliessen` im Seed.
- **Einstellungen (global, Admin/Lagerist):** `inventur.stichtag` (`MM-TT`, jährlich wiederkehrend, ohne Jahr; leer = nicht gesetzt) und `inventur.vorlaufTage` (Integer 0–365). Werden **auf der Inventur-Seite** gepflegt — `src/views/InventurView.vue`, Route `/einstellungen/inventur`, Card „Einstellungen", gegatet mit `auth.hat('inventur.stichtag')`. Die Haupteinstellungen (`SettingsView.vue`) enthalten **nur noch den Link** dorthin, kein Eingabefeld. Werte landen in der `einstellungen`-Tabelle (userId null/global), LWW auf `geaendert_am`, Cross-Device-synchronisiert. Beide Keys stehen in `EINSTELLUNG_KEYS` (Server-Whitelist) und in `GLOBAL_KEYS` / `GLOBAL_SETTING_KEYS` (Client/Reseed) — Fehlen in einer Liste führt zu HTTP 400 beim Push (ganzer Batch abbricht).
- **Validierung ist doppelt gemauert — der Client schickt nie ein Datum, das der Server ablehnt:** die reinen Regeln liegen in `server/src/domain/inventur.ts` (`pruefeInventurStichtag`, `pruefeInventurVorlaufTage`) und spiegelbildlich in `src/domain/inventur-stichtag.ts` (`stichtagAusTeilen`, `parseInventurStichtag`, `inventurStichtagTeile/Anzeige`). **Leer = nicht gesetzt** ist auf beiden Seiten gültig — es ist der einzige Weg, den Stichtag zu löschen. Ein halb ausgefülltes Feld (Monat ohne Tag) ist **kein** Wert: das Formular meldet es und schreibt nichts in die Outbox. Lernfehler: das alte Formular verkettete Monats- und Tagesfeld blind, ein leer gelassener Tag ergab `11-00`, der Server antwortete `VALIDATION: Tag muss zwischen 1 und 31 liegen` bei **jedem** Push — die Outbox blieb dauerhaft rot (`PARTIAL_REJECTED`, am Ende Quarantäne).
- **Self-Healing der Outbox für Einstellungen:** `verdraengeAeltereEinstellungsOps()` (`src/services/sync/worker.ts`, aufgerufen aus `setKey` in `src/stores/settings.ts`) wirft beim Schreiben alle offenen — **auch quarantinierten** — `einstellung`-Ops mit identischer `key#userId`-Identität weg, die nicht neuer sind als der aktuelle Schreibvorgang. Grund: Einstellung-Ops sind LWW-Upserts auf dieselbe Identität, ein älterer Op kann also nie gewinnen; ein vom Server abgelehnter Wert würde aber bis in alle Ewigkeit retryn und den Sync fehlerhaft anzeigen. Nur `einstellung` ist betroffen — Buchungen, Artikel usw. bleiben unangetastet.
- **Abschluss („Snapshot einfrieren"):** `POST /api/inventur/abschliessen` (Permission `inventur.abschliessen`, idempotent pro Stichtag-Datum). Materialisiert den Bestand je (Artikel, Standort) zum Stichtag (UTC-Tagesende, `erstellt_am <= Stichtag 23:59:59.999Z`) in den Tabellen `inventur_stichtage` (Header: Datum, Status, festgehalten_von) und `inventur_positionen` (Positionen: Titel-Snapshot, Typ, VE, Menge, EK/Listenpreis in Cent, Wert = round(menge/VE*EK), `inventur_geprueft`, `negativer_bestand`). Das Buchungsjournal bleibt unangetastet (append-only). Ein späterer Abgleich gleicht nicht nach — der eingefrorene Wert ist für die Buchhaltung maßgeblich.
- **PDF + CSV:** Werden client-seitig mit jsPDF erzeugt (`src/services/inventur/pdf.ts`, lazy import), Daten kommen aus dem Sync-Snapshot (`inventurStichtage` + `inventurPositionen`, `einkaufspreisCent` wird für Nicht-`einkaufspreis`-Nutzer auf `null` gestrippt). PDF: A4, gruppiert nach Standort mit Zwischensummen, Gesamtsumme Menge + Wert. CSV: `csvDatei()` (Semikolon + BOM), Excel-kompatibel. Export braucht `inventur.export`; Preisspalten brauchen zusätzlich `einkaufspreis`.
- **Erinnerung im Mindestbestand-Alert:** Werden rein client-seitig aus den gesyncten globalen Settings + dem lokalen Freeze-Status berechnet (`src/domain/inventur/erinnerung.ts`): aktiv wenn Stichtag gesetzt, nicht abgeschlossen und `tageBisStichtag <= vorlaufTage`; überfällig wenn der Stichtag vorbei ist. Erscheint als eigener Block in der Glocke (`src/views/components/MindestbestandGlocke.vue`, nach der Ereignisliste) und als Banner im Mindestbestand-Panel (`/einstellungen/mindestbestand`). Sichtbar für `inventur.lesen`; kein eigener Badge-Zähler (zustandslos, kein „gesehen"-Marker).
- **Archiv (Server behält alles):** Alte Buchungen werden **niemals** gelöscht oder aus dem Journal entfernt. Der Server ist Source of Truth und liefert die Historie über `POST /api/inventur/archiv` (Permission `inventur.lesen`, Filter + Paging, extrahiert aus der Logik von `server/src/admin/bulk-booking-routes.ts`). Die PWA zeigt das Archiv als Tab in der Inventur-View.
- **Phase 2 (umgesetzt):** Sync-Fenster + materialisierter Bestand. Der Button „Bestand übernehmen" (`POST /api/inventur/rebase`, Berechtigung `inventur.abschliessen`) friert den aktuellen Bestand je (Artikel, Standort) ein: Er legt für Paare ohne nicht-stornierte Inventur-Buchung der letzten 10 Tage eine Inventur-Marker-Buchung (Menge 0, dokumentiert die Basislinie, verändert den Bestand nicht) an, schreibt die aktuellen Bestandswerte in die neue Tabelle `bestand` (Migration 0034, PK = `(artikel_id, standort_id)`, seedet aus dem Journal) und setzt den server-internen Key `inventur.sichtbarAb` auf den Zeitpunkt des Aufrufs. Die Sync-Route liefert an Clients nur noch Buchungen mit `erstellt_am >= inventur.sichtbarAb` — ältere Buchungen bleiben serverseitig im Journal (abfragbar über `POST /api/inventur/archiv`), werden aber nicht mehr in die IndexedDB der Clients ausgeliefert, sodass der lokale Datensatz nicht aufgebläht wird. Der Sync-Resolver pflegt die `bestand`-Zeile bei jeder gepushten Buchung mit; der Bulk-Delete-Entwicklertool recomputiert betroffene Zeilen. Die PWA bezieht den Bestand aus der syncten `bestand`-Tabelle (Korrektur um lokal noch nicht gepushte Buchungen) statt über Buchungssummen.
- **Bugfix:** `POST /api/inventur/abschliessen` lieferte `500 {"code":"22007",...,"message":"invalid input syntax for type date: \"01-01\""}`, weil der rohe `MM-TT`-Wert in die `DATE`-Spalte `inventur_stichtage.stichtag` geschrieben/verglichen wurde. Der Stichtag wird nun als aufgelöstes Voll-Datum (`YYYY-MM-DD`, laufendes Jahr) gespeichert und verglichen; das Client- und Wire-Kontrakt bleibt `MM-TT` (der Snapshot liefert das Suffix zurück, `istAbgeschlossen` vergleicht sufixweise).

### Migrationen

- **Der Runner entscheidet über den Hash, nicht über Zeitstempel.** `server/src/db/migrator.ts` (CLI: `migrate.ts`; der Restore nutzt denselben Runner) liest `meta/_journal.json`, bildet den SHA-256 über jede `.sql`-Datei und vergleicht ihn mit `drizzle.__drizzle_migrations`. Angewandt wird alles **nach** der zuletzt angewandten Migration (Index im Journal).
  - Grund: Drizzle-orms `migrate()` vergleicht nur `created_at` gegen den `when`-Wert des Journals. Die historischen Pseudo-Zeitstempel (`1700000000000 + Index * 1000`) liegen alle vor jedem echten Zeitstempel — bei einer Installation, deren Buchführung echte Zeitstempel trägt, würden die fehlenden Migrationen **nie** angewandt.
  - Der `when`-Wert im Journal ist rein informativ. Neue Migrationen: Datei unter `server/src/db/migrations/NNNN_name.sql` anlegen, Eintrag in `meta/_journal.json` ergänzen (Index + `tag`; `when` = aktueller Epoch-ms).
  - **Idempotenz bleibt Pflicht**: jede `.sql`-Datei muss mehrfach ausführbar sein (`IF NOT EXISTS`, `ON CONFLICT DO NOTHING`, `DROP CONSTRAINT IF EXISTS`), weil der Runner bei einem Teilfehler die Transaktion zurückrollt und der Container-Start sie beim nächsten Mal erneut versucht.
  - Lokal: `npm run db:migrate` aus `server/` (liest `src/db/migrations/`), im Container `node dist/db/migrate.js` (liest `dist/migrations/`).

## Einstellungs-Menü (Menü-Struktur)

- **Der Einstellungs-Hub (`/einstellungen`, `src/views/SettingsView.vue`) ist ein reines Verzeichnis**: Jeder Menüpunkt führt auf eine eigene Seite, es gibt keine Formulare mehr direkt im Hub. Ausgelagert sind: Account (Anzeigename, Sprache, Hell/Dunkel, Abmelden → `AccountView`, Route `/einstellungen/account`), Benachrichtigungen (`BenachrichtigengView`, Route `/einstellungen/benachrichtigengs` — der Pfad heißt historisch so; für jede Rolle lesbar), das globale Formular (Standard-Standort, Firmenzeichen, Barcode-Format, Akkutausch-Schalter → `GeneralView`, `/einstellungen/general`, Gate `globalEinstellung`) und die serverweite Darstellung (`DarstellungView`, `/einstellungen/darstellung`, Gate `globalEinstellung`).
- **Live-Filter ganz oben**: Ein Suchfeld grenzt die Menüpunkte beim Tippen ein (Treffer auf Label, Info-Text und Kategorietitel; Kategorien ohne Treffer werden ausgeblendet). Die Menüdaten stehen im Array `menus` (`to`, `icon`, `labelKey`, `infoKey` = `view.settings.menu.info.*`, optional `darf()` als Berechtigungsprüfung).
- **Ein zentrales Hilfesystem statt Info-Punkten auf den Seiten** (seit v1.1.86, Wunsch Matthias): Der Hilfe-Button (Fragezeichen + „Hilfe“) sitzt in der Kopfleiste (`src/components/HilfeButton.vue`) und öffnet ein Seitenpanel mit dem Text der aktuellen Route. Zuordnung Routenname → i18n-Key in `src/domain/hilfe.ts` (`HILFE_TEXTE`; vorhandene `view.<ns>.be`/`hint`/`intro` werden wiederverwendet). Eine Seite kann per `useSeitenHilfe(() => [...])` zusätzliche Abschnitte einhängen — der Einstellungs-Hub listet so alle sichtbaren Menüpunkte mit `view.settings.menu.info.*`. Neue Seite = Eintrag in `HILFE_TEXTE` (Test prüft Route + de/en-Text); keine Hilfe-Badges mehr in einzelne Views bauen. Routen ohne Eintrag zeigen einen allgemeinen Hinweis und den Link „Erste Schritte“.

## Design-System (Tokens, Icons, Erscheinungsbild)

- **Nur Tokens, keine Hartwerte.** Farben, Abstände, Radien, Schriftgrößen und Icon-Maße kommen aus den CSS-Variablen in `src/style.css` (`--bg-*`, `--text-*`, `--accent*`, `--on-accent`, `--space-*`, `--radius-*`, `--fs-*`, `--icon-*`). Text in Akzentfarbe nutzt `--accent-text`, Schrift auf Akzent-Flächen `--on-accent` (nie `white`).
- **Ein Icon-Set.** Alle Symbole kommen aus `src/domain/icons.ts` und werden über `AppIcon` gerendert — keine Emojis, keine Unicode-Pfeile, keine Inline-SVGs. Zeichenregeln stehen im Kopf der Datei; `src/domain/__tests__/icons.test.ts` prüft, dass jeder benutzte Name existiert. Das Wiedererkennungs-Element ist die `.icon-tile` (getönte Kachel mit Icon in Akzentfarbe).
- **Darstellung** (`/einstellungen/darstellung`, `DarstellungView.vue`, nur mit `globalEinstellung`): Akzentfarbe, Hintergrundfarbe und Farbverlauf sind **serverweit** — globale Einstellung `erscheinung` (JSON, admin-only in `ADMIN_ONLY_KEYS`, serverseitig per zod geprüft in `server/src/domain/erscheinung.ts`). Hell/Dunkel (`theme`) und Sprache bleiben **persönlich** im Account. Die Tokens leitet `berechneTokens()` (`src/domain/erscheinung.ts`) ab, inklusive WCAG-Kontrastprüfung und automatischer Akzent-Korrektur; `applyErscheinung()` (`src/theme.ts`) setzt sie inline auf `<html>`. Gespeicherte Werte laufen durch `parseErscheinung()` (nur `#rrggbb` und begrenzte Zahlen), damit nie beliebiges CSS ins Dokument gelangt.
- **Logos & App-Icon** (gleiche Seite): Banner-Logo, PDF-Logo und App-Icon liegen in der Tabelle `branding_bilder` (Slots `logoBanner`, `logoPdf`, `icon192`, `icon512`). Hochladen/Löschen nur online über `PUT`/`DELETE /api/branding/bild/:art` (admin); der Client rechnet vorher auf PNG um. Ausgeliefert öffentlich über `GET /api/branding/bild/:art?v=<hash>` (immutable, SW-Cache `castel-branding`, damit das PDF-Logo offline geht). Der Server schreibt die Hashes in die globale Einstellung `branding.bilder` (nur Server, nicht in der Push-Whitelist); Clients bekommen sie per Sync. `applyBrandingIcons()` tauscht Favicon, Touch-Icon und Manifest (`/api/branding/manifest.webmanifest`) aus. Bildprüfung: Magic Bytes, nur PNG/JPEG/WebP, kein SVG, max. 512 KB.

## Bedienung im Lager (Scanner, Touch, Barrierefreiheit)

- **Handscanner (Tastatur-Wedge) auf jeder Seite**: `useScannerWedge` (in `App.vue`) erkennt schnelle Tastenfolgen mit Enter außerhalb von Eingabefeldern (Logik pure in `src/domain/scanner-wedge.ts`: ≤ 50 ms je Taste, 4–64 Zeichen). Bekannter Code (Barcode, Bestellnummer oder ID) → Buchungsmaske des Artikels, unbekannter → `/scan?code=…` mit dem „Code nicht gefunden“-Dialog. In Eingabefeldern landet der Code wie bisher im Feld. Abschaltbar pro Gerät unter *Lokaler Speicher (Gerät)* (`castel.scanner.wedge`), ebenso Ton/Vibration (`castel.scanner.feedback`, `src/services/scanner/`).
- **Touch-Ziele 48 px** über `--touch-min` (mobile Ansicht und jedes Gerät mit `pointer: coarse`). Neue Bedienelemente nicht kleiner bauen.
- **axe-Prüfung im E2E** (`e2e/bedienung.spec.ts`): Kernseiten dürfen keine kritischen oder ernsten Funde haben. Neue Formularelemente brauchen ein Label (`<label>` oder `aria-label`); die Standard-Akzentfarbe ist so gewählt, dass weiße Schrift 4,5:1 erreicht.

## Sync-Worker (Aufbau)

`src/services/sync/worker.ts` hält den Zustand und den Ablauf (`runSync`, Start/Stopp, `queueOp`) und exportiert die öffentliche API. Die Teile liegen daneben: `http.ts` (Konfiguration, Backoff, Fehlerklassen), `typen.ts`, `api.ts` (Snapshot, Push, Status), `apply-snapshot.ts`, `outbox.ts`, `self-healing.ts` (Abgleich mit dem Server), `diagnose.ts`, `geraet-reset.ts` (Restore-Epoche, Heartbeat, Fehlerbericht, Geräte-Reset). Von außen weiter nur aus `worker.ts` importieren. Tests: `__tests__/worker-{push,pull,diagnose}.test.ts` mit gemeinsamem `worker-setup.ts`. In der Oberfläche leitet `useSyncAnzeige` (Composable) den Anzeige-Zustand aus dem Sync-Store ab; Kopfleiste und Banner in `App.vue` sowie `SyncPanel.vue` nutzen es.

## Mindestbestand per E-Mail

- **SMTP-Zugang ist eine Admin-Einstellung** (seit v1.1.83, Entscheidung Matthias): Host, Port, Benutzer, Passwort, Absender und Stunde der Sammel-Mail stehen im server-internen Key `mail.smtp` (`server/src/services/smtp-einstellung.ts`, in `INTERN_EINSTELLUNGS_KEYS`, nie gesynct). Das Passwort liegt AES-256-GCM-verschlüsselt in der DB, Schlüssel per HKDF aus `JWT_SECRET`; die API gibt es **nie** zurück (nur `passwortGesetzt`), das Audit (`mail.smtp`) nennt es nicht. Wird `JWT_SECRET` gewechselt, ist das Passwort unlesbar (`passwortUnlesbar`) und muss neu eingegeben werden. Formular `SmtpZugang.vue` auf der Mail-Karte, Route `PUT /api/admin/mail/smtp`. Ohne gespeicherte Einstellung gelten die alten `.env`-Werte `MAIL_*` als Fallback; beim ersten Speichern wird ein Passwort aus der `.env` übernommen. Der Gateway (`MailOderLogGateway`) und der Tagesjob lesen die Einstellung bei jedem Ereignis bzw. Tick (Cache 30 s), ein API-Neustart ist nicht nötig.
- **Office 365 / Microsoft 365** (seit v1.1.85): Im selben Formular wählt der Admin die Anmeldung `methode` = `smtp` (Standard) oder `office365`. Office 365 sendet **über Microsoft Graph** (`POST /users/{absender}/sendMail`, `server/src/services/office365.ts`), nicht über SMTP AUTH: Microsoft schaltet Basic Auth für SMTP AUTH ab, und SMTP mit OAuth-App-Token bräuchte SMTP AUTH je Postfach plus eine Service-Principal-Registrierung per Exchange-PowerShell. Graph braucht nur eine Entra-ID-App mit Anwendungsberechtigung `Mail.Send` + Administratorzustimmung, läuft über HTTPS 443 und ohne neue Abhängigkeit (`fetch`). Felder: `tenantId` (GUID oder Domain), `clientId` (GUID), `clientSecret` (verschlüsselt wie das Passwort, API liefert nur `clientSecretGesetzt`/`clientSecretUnlesbar`); der Absender muss ein Exchange-Online-Postfach sein. Token per Client-Credentials, im Transport gecacht (wird nach jedem Speichern neu gebaut). Fehler (AADSTS-Codes, Graph-Codes) werden in `Office365Fehler` mit verständlichem deutschem Text übersetzt, ohne Secret. Alte Zeilen ohne `methode` gelten als `smtp`. Host/Port/Passwort bleiben beim Umschalten gespeichert. Anleitung für Entra ID steht ausklappbar im Formular.
- Versandart (`aus`/`sofort`/`taeglich`) und Empfänger sind die Admin-Einstellung `mail.mindestbestand` (Karte in *Benachrichtigungen*, Routen in `server/src/admin/mail-routes.ts`, nur Admin, Audit `mail.einstellung`). Leere Empfängerliste = alle aktiven Admins.
- Versand in `server/src/services/mail.ts`: `sendeSofort`/`sendeSammelmail` werfen nie (ein Mail-Fehler darf keine Buchung scheitern lassen). Die tägliche Sammel-Mail belegt ihren Slot (`mail.digestSlot`) atomar, damit mehrere Instanzen nicht doppelt senden; versandte Ereignisse werden als von der Mail konsumiert markiert.

## Build-Metadaten in der PWA

`scripts/write-version.mjs` läuft vor jedem Build und schreibt `src/version.ts`
(Version aus `package.json`, Commit/Branch/Build-Datum). Im PWA-Buildx gibt es
kein `.git/`, also fallen Commit/Branch sonst auf `unbekannt` zurück. Das CI
reicht deshalb `GIT_COMMIT` (`github.sha`) und `GIT_BRANCH` (`github.ref_name`)
als Build-Args an `Dockerfile.pwa` **und** an `server/Dockerfile` (API) durch —
`write-version.mjs` liest sie aus der ENV und nutzt sie mit Fallback auf
`git rev-parse` (lokal). Ohne den API-Build-Arg bleibt `config.GIT_COMMIT`
auf `unknown` und der Update-Endpunkt zeigt "Installiert: unbekannt".

## Code-Qualität

- **TypeScript** – kein ungetypter Code in neu geschriebenen Dateien.
- **Code-Kommentare auf Englisch.** Inline-Kommentare, JSDoc/TSDoc und sonstige Quelltext-Kommentare sind in englischer Sprache zu verfassen. Identifiers, Strings, UI-Labels und Commit-Messages bleiben projektspezifisch (Deutsch ist okay, sofern bestehend).
- **Nach Änderungen** sind Lint und Tests auszuführen:
  - `npm run lint`
  - `npm run test:run` (einmalig; `npm test` startet Vitest im Watch-Mode und blockiert)
  - API-Seitig: `npm run test:run` und `npm run typecheck` in `server/`
  - Bei Änderungen an Sync, Outbox, Auth oder den betroffenen Views zusätzlich die E2E-Suite: `npm run test:e2e` (Playwright, braucht ein lokales Postgres mit einer Datenbank, deren Name auf `_e2e` endet; Default `postgres://castel:castel@127.0.0.1:5432/castel_e2e`, Override `E2E_DATABASE_URL`). Die Datenbank wird bei jedem Lauf geleert. Läuft im CI als Job `e2e`.
- Build muss sauber durchlaufen: `npm run build`.

## Todo-Liste (Pflicht, keine Ausnahme)

Die Todo-Liste ist **kein Nice-to-have**, sondern das Protokoll des Laufs.
Ein Lauf ohne gepflegte Liste ist ein **Regelverstoß** — genau wie ein Lauf
ohne Lint/Tests. Wiederholtes Vergessen ist ein gemeldeter, gravierender
Fehler; die folgenden Regeln sind hart:

- **Anlegen bei ≥ 3 Teilschritten** (und immer, wenn der User eine Liste
  verlangt): sofort zu Beginn via `todowrite`, alle Schritte als `pending`.
- **Genau ein `in_progress` zur Zeit.** Vor dem ersten Tool-Aufruf eines
  Schritts wird dieser auf `in_progress` gesetzt — nie mehrere gleichzeitig.
- **`completed` sofort nach Abschluss des Schritts**, im selben Tool-Batch
  wie der nächste Schritt. **Niemals sammeln, nachtragen oder am Ende
  pauschal abhaken.** Wer drei Schritte erledigt und die Liste erst danach
  aktualisiert, hat die Regel bereits verletzt.
- **`completed` erst nach tatsächlicher Verifikation** (z. B. Lint/Test/Build
  wirklich gelaufen, Datei wirklich geschrieben) — nicht nach Absicht.
- **Blockiert** → Schritt bleibt `in_progress`, zusätzlicher `pending`-
  Folgeschritt benennt den Blocker. Kein stilles Überspringen.
- **Abgebrochene/unnötige Schritte** werden `cancelled`, nicht gelöscht.
- **Vor der Abschluss-Antwort** ist die Liste vollständig aktuell: keine
  `pending`/`in_progress`-Reste, die nicht ausdrücklich als offen gemeldet
  werden.

Der Statusbericht am Ende (Commit-/Push-/Build-Status) beschreibt den
tatsächlichen Zustand der Liste, nicht die Erinnerung daran.

## Commits & Versionierung

- **Conventional Commits sind Pflicht.** Commit-Messages folgen dem Format
  `v<MAJOR.MINOR.PATCH> — <type>(<scope>)?: <subject>` (siehe
  `commitlint.config.mjs`). Den Versions-Prefix setzt der Husky-`commit-msg`-Hook
  automatisch über `scripts/prefix-version.mjs`; er ist Pflicht, weil GitHub
  ihn als Workflow-Run-Namen anzeigt. Husky blockiert nicht-konforme Messages
  lokal (`commit-msg`-Hook).
- **Erlaubte Typen**: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`,
  `test`, `build`, `ci`, `chore`, `revert`. `feat!`/`BREAKING CHANGE:` für
  Major-Bumps.
- **Version läuft mit jedem Commit hoch.** Ein Husky-`pre-commit`-Hook ruft
  `scripts/bump-version.mjs` auf, das die Patch-Nummer (semver `MAJOR.MINOR.PATCH`)
  in `package.json` (Root) und `server/package.json` um 1 erhöht und beide
  Dateien mit `git add` zum laufenden Commit staget. Pre-Release-Tags
  (z. B. `0.2.0-beta.1`) bleiben erhalten, Build-Metadaten werden verworfen.
  Manuelle Minor-/Major-Bumps: einfach den gewünschten Wert in beide
  `package.json` schreiben — der nächste Commit landet auf `<neu>.+1`.
  - `npm run version:bump` macht dasselbe ohne Hook (z. B. für CI-Tricks).
  - Im Repo liegt **kein** `CHANGELOG.md` und **kein** `v*` Tagging. Wer
    release-notes braucht, schaut in `git log` (Conventional Commits
    reichen für die Gruppierung).
- **`build-and-push.yml`** baut das PWA- und API-Image bei Push auf `main`
  und pusht sie mit Tag `:latest`, `:pre-release` **und** mit dem SHA-Tag
  **und** mit dem Versions-Tag `:v<MAJOR.MINOR.PATCH>` (aus `package.json`,
  ermittelt im Job `version` und an `api` bzw. `pwa` via `needs: version`
  weitergereicht). Frische Images kommen also mit jedem Merge auf `main`
  — kein zusätzlicher Tag-Trigger mehr nötig. Die Versionsnummer steht zudem
  als `::notice` im Build-Log ("Build version: PWA v1.0.66 / API v1.0.66").
  `:pre-release` ist ein beweglicher Alias auf den jeweils letzten `main`-Build
  (derselbe Digest wie `:latest`), gedacht für Stacks, die einen expliziten
  Pre-Production-Tag referenzieren (z. B. Coolify-/Arcane-Deploys vor dem
  finalen `latest`-Rollout). Wer ein wirklich eingefrorenes Pre-Release will,
  pinnt den Commit-SHA. Nach dem Deploy ist die laufende Version auf dem
  Server mit `docker compose exec api node -e "console.log(require('./package.json').version)"`
  (API) bzw. in der PWA unter *Einstellungen → Informationen* einsehbar.
- **Pre-Release-Build auslösen**: Jeder Merge eines PRs nach `main` löst den
  Build aus. Der Husky-`pre-commit`-Hook hat die Patch-Version beim Commit
  bereits in beiden `package.json` erhöht (0.4.13 → 0.4.14).

## Sicherheit

- **Keine Secrets im Code.** API-Keys, Tokens, Passwörter und private Konfiguration gehören in `.env` (nicht eingecheckt) oder werden zur Laufzeit vom Benutzer eingegeben.
- Vor jedem Commit ist zu prüfen, dass keine Credentials versehentlich committet wurden.

## Anmeldung: Gerät merken (Sitzung)

- **Das JWT lebt 12 h (`JWT_EXPIRES_IN`), das Refresh-Cookie `castel_refresh` lebt `REFRESH_TOKEN_TAGE` (Standard 180) Tage ab der letzten Nutzung.** Jeder `POST /api/auth/refresh` rotiert das Token und stellt die volle Laufzeit neu aus (Sliding Window). Ein Gerät im Einsatz muss sich also nie neu anmelden (Wunsch Matthias, v1.1.93). Vorher hat die PWA den Refresh-Endpunkt nie aufgerufen, nach 12 h warf der Sync-401 den User zur Anmeldung.
- **Login-Häkchen „Angemeldet bleiben (Gerät merken)“** (Standard an, Wahl pro Gerät in `castel.auth.geraetMerken`): aus = Sitzungs-Cookie ohne `maxAge`, Server-TTL 1 Tag. Das Flag steht in `refresh_tokens.geraet_merken` (Migration `0037`) und wird bei jeder Rotation übernommen.
- **PWA** (`src/auth/refresh.ts`): `erneuereToken()` tauscht das Cookie gegen ein neues JWT — eine gemeinsame Promise pro Tab, Web Locks über Tabs hinweg (sonst würden sich parallele Rotationen gegenseitig ungültig machen). Aufrufer: `apiFetch` (401 → erneuern → Anfrage einmal wiederholen; nie für `/api/auth/login|refresh|logout`), der Sync-Worker (401 → erneuern → sofort neuer Lauf, höchstens einmal pro Minute) und `auth.halteSitzungFrisch()` (Start, alle 10 min, `online`, Tab sichtbar; erneuert bei < 2 h Restlaufzeit). Abgemeldet wird nur, wenn der Server die Erneuerung **ablehnt** (401) **und** das JWT schon abgelaufen ist; ein Netzwerkfehler meldet nie ab.
- **Kulanz für verlorene Antworten**: `refresh_tokens.ersetzt_durch` zeigt auf den Nachfolger. Ein rotiertes Token gilt 2 min (`ROTATION_KULANZ_MS`) noch einmal, solange der Nachfolger lebt; der Nachfolger wird dabei widerrufen. Logout, Passwortwechsel und Admin-Aktionen widerrufen den Nachfolger und beenden damit auch die Kulanz.
- **Sitzungen enden** bei Logout, bei Passwortänderung (alle **anderen** Geräte des Users), bei Admin-Passwort-Reset und Deaktivierung (alle Geräte) sowie per CLI-Notfall-Reset.
- **JWT-Version** (`users.token_version`, Migration `0038`, Claim `tv`): Passwortänderung, Admin-Reset und CLI-Reset erhöhen sie, `authenticate()` lehnt JWTs mit anderer Version mit 401 `TOKEN_VERALTET` ab (fehlender Claim = 0). `POST /api/auth/change-password` antwortet deshalb mit `{ token }`, damit das ändernde Gerät angemeldet bleibt. Admin- und CLI-Reset widerrufen zusätzlich die API-Keys des Users, die eigene Passwortänderung nicht.
- **Einmalpasswort**: Solange `must_change_password` gesetzt ist, erlaubt der Server nur `/api/auth/me` und `/api/auth/change-password`, alles andere ist 403 `PASSWORT_AENDERN`. Der Router lässt dann nur `/passwort-aendern` zu, und der Sync startet erst danach.
- **Cookie-Domain**: `COOKIE_DOMAIN` wird nur gesetzt, wenn es zum Host der Anfrage passt (`cookieDomainFuer`), sonst host-only. Ein falscher Wert (z. B. `localhost` aus der Vorlage) ließ den Browser das Cookie früher still verwerfen.
- Tests: `server/src/auth/__tests__/refresh.integration.test.ts`, `cookie-domain.test.ts`, `src/auth/__tests__/refresh.test.ts`, `worker-push.test.ts` (401 → still erneuern), E2E `e2e/sitzung.spec.ts`.

## Rate-Limit & Passwort-Policy

- **Der Login nutzt zwei unabhängige Zähler** (`server/src/auth/rate-limit.ts` → `loginRateLimit`, liefert ein Array von Prehandlern): einen pro **Client-IP** (`RATE_LIMIT_LOGIN_MAX`/`WINDOW`) und einen pro **Konto** (`RATE_LIMIT_LOGIN_ACCOUNT_MAX`/`WINDOW`, Standard 5 pro 15 Minuten). Ein einziger globaler Zähler taugt nicht: Hinter dem Reverse-Proxy ist `req.ip` nicht der Besucher, ein erschöpfter Zähler würde die ganze Installation und damit auch die echten Nutzer aussperren.
- **`trustProxy` bleibt aus (bewusst).** nginx setzt `X-Forwarded-For: $proxy_add_x_forwarded_for`, dessen erster Eintrag die Cloudflare-Edge-IP ist. Mit `trustProxy` hinge der Zähler an der Edge-IP, also ein Zähler pro Cloudflare-Knoten. Die echte Client-Adresse kommt aus `cf-connecting-ip`; Cloudflare entfernt diesen Header aus Client-Anfragen (wer ihn selbst mitschickt, bekommt am Edge Error 1000). `clientKeyFor` nimmt bevorzugt diesen Header, sonst den ersten `x-forwarded-for`-Eintrag, zuletzt `req.ip`; Freitext fällt auf `ip:unknown` zusammen, damit der In-Memory-Speicher des Plugins nicht wachsen kann.
- **Auch angemeldete Routen sind begrenzt** (`syncRateLimit`, Schlüssel = angemeldeter User, Standard 120/min; ein Worker-Tick kostet etwa sechs Requests). Die Update-Endpunkte (`/api/admin/update/start`, `/api/admin/update/status`) sind nur mit Admin-JWT erreichbar und haben ihren eigenen Cooldown in `update-runner.ts`; die API hat weder Docker-Socket noch einen eingehenden Token-Webhook.
- **Der 429-Body muss den globalen Error-Handler überstehen**: `@fastify/rate-limit` *wirft*, was `errorResponseBuilder` zurückgibt. Er liefert deshalb einen `RateLimitError` mit `code: 'RATE_LIMITED'` (passt zu `^[A-Z][A-Z0-9_]*$`) und einer lesbaren Meldung.
- **Die Passwort-Policy liegt in EINEM Modul**: `server/src/domain/passwort.ts` (`MIN_PASSWORT_LAENGE = 12`, `MAX_PASSWORT_LAENGE = 128`, `pruefPasswortSteaengkeit`). Die zod-Schemas tragen nur das Längenfenster (`passwortLengthSchema`); die Handler in `setup-routes.ts`, `users/routes.ts` und der Passwort-ändern-Route rufen `pruefPasswortSteaengkeit` auf und antworten mit `PASSWORTPOLICY`. Die PWA spiegelt die einfachen Regeln in `src/auth/policy.ts` (gleiche Konstanten und Meldungen), damit ein Formular nie einen Wert schickt, den der Server ablehnt — dieselbe doppelte Absicherung wie beim Inventur-Stichtag. NIST 800-63B: Die Länge trägt die Entropie, Komplexitätsregeln treiben Nutzer nur zu `Passwort123!`.
- **Geräte-IDs sind auf der Leitung UUIDs** (`z.string().uuid()` beim Heartbeat, beim Fehlerbericht und beim DELETE-Query-Parameter). Der Heartbeat **legt** die `geraete`-Zeile an; Freitext ergäbe eine Zeile pro Request. Auch UUIDs allein begrenzen die Anzahl nicht, daher antwortet `MAX_GERAETE_PER_USER = 25` für ein neues Gerät mit `DEVICE_LIMIT`.
- **`GET /api/healthz` verrät nichts über den Stack** (nur `status` + `time`); der Compose-Healthcheck wertet nur HTTP 200 aus.
- **`API_DOCS_ENABLED` ist standardmäßig `false`** (die Swagger-UI unter `/api/docs` würde einem anonymen Besucher die komplette Routenliste zeigen). Nur dort in der `.env` auf `true` setzen, wo die Agent-API dokumentiert sein soll.

## Backup & Restore

- **Server ist Source of Truth, Client ist flüchtig.** Die PWA-IndexedDB wird beim nächsten Online-Sync ohnehin überschrieben. Es gibt **kein** clientseitiges Backup-Feature — die ganze Backup-/Restore-Logik liegt in der API und im PWA-Admin-UI unter *Einstellungen → Daten → Backup & Restore*.
- **Alles läuft in-process im API-Service** (kein Host-Skript, kein Cron, kein SSH). Das API-Image bringt `postgresql-client-16` (für `pg_dump`/`pg_restore`) und `archiver` (npm) mit. Die Volumes `pgdata`, `fotos-data` und `backups-data` sind named Volumes aus `docker-compose.yml`; sie sind vom externen Snapshot/Borg des Deployers unabhängig.
- **Client-Version MUSS zur Server-Version passen (Pflicht).** Das API-Image installiert den Postgres-Client aus dem PGDG-Repo in der Major-Version `ARG PG_MAJOR=16` (`server/Dockerfile`). Der `db`-Service fährt `postgres:16-alpine` — **die beiden Major-Versionen müssen synchron bleiben**. Ein älterer `pg_dump` verweigert einen neueren Server (`aborting because of server version mismatch`), liefert einen **0-Byte-Dump** und das Backup ist wertlos (Restore: `pg_restore: error: input file is too short`). Bei einem Major-Bump der DB: `ARG PG_MAJOR` im Dockerfile anheben. Der Server prüft beim Start `pg_dump --version` gegen `SHOW server_version_num` und loggt einen Error, wenn der Client älter ist.
- **Drei Wege zum Backup** (alle admin-only):
  1. **Datei im Server speichern** — `POST /api/admin/backup/run`. Schreibt nach `BACKUP_DIR` (`/var/lib/castel/backups`, Volume `backups-data`).
  2. **Herunterladen** — `GET /api/admin/backup/file/:name` streamt das ZIP aus `BACKUP_DIR` (es gibt **kein** `POST /api/admin/backup/download`).
  3. **Cronjob** — `GET/PUT /api/admin/backup/settings` (Schedule = HH:MM, Keep-Copies = 1–365). Der Server-Cron (`server/src/admin/backup-cron.ts`) tickt jede Minute und feuert genau einmal pro Tag zur eingestellten Zeit, rotiert nach `keepCopies`.
- **Der Cron-Schutz liegt in der DB, nicht im Prozess.** Der Tages-Slot wird **atomar** in `einstellungen` unter `backup.lastSlot` beansprucht (`beansprucheTagesSlot`, bedingtes `UPDATE … RETURNING`). Ein reiner In-Memory-Marker (`_letzterLauf`) überlebt keinen API-Neustart — nach einem Crash (pg_dump-OOM) oder Re-Deploy wäre der Cron sofort wieder „fällig“ (Catch-up, weil `now` den Slot schon überschritten hat) und es entstünden **Backups im Minuten-Takt**. Der Claim schützt gleichzeitig gegen Mehrinstanzenbetrieb. Slot-Logik (pure, testbar): `server/src/admin/backup-cron-slot.ts` → `tagesSlotFuer(now, schedule)`.
- **Ablauf pro Backup** (sync-first):
  1. `POST /api/admin/sync/all` setzt `sync.forceAt`-Marker in `einstellungen`.
  2. Polling auf `GET /api/sync/status`, bis `buchungen`-Count stabil ist. **Zwei Zeitfenster**: Die HTTP-Endpoints `run` warten kurz (2 s Ruhe / 15 s Cap — nginx im PWA-Container killt Proxy-Requests nach 60 s, und der Sync-Worker pusht ohnehin alle 30 s). Der Cron nutzt die vollen Config-Defaults `BACKUP_SYNC_QUIET_MS` (8 s) / `BACKUP_SYNC_TIMEOUT_MS` (120 s).
  3. `pg_dump -Fc` → Custom-Format-Dump. **Exit-Code und Byte-Count werden geprüft**: ein fehlgeschlagener oder leerer Dump macht das Backup zum Fehler (die ZIP wird verworfen) — ein Backup mit 0-Byte-Dump darf nie als „erfolgreich“ durchgehen.
  4. `FOTOS_DIR` → `fotos/` (Artikel-IDs als Unterordner) **und** `DATANORM_DIR` → `datanorm/` (Rohkataloge der Lieferanten). Beides liegt außerhalb von Postgres — ohne `datanorm/` zeigten die restaurierten `datanorm_dateien`-Zeilen ins Leere (kein Re-Import, kein Original-Download).
  5. `manifest.json` (`schema: 'castel-backup-1'`) + ZIP via `archiver`.
- **Restore**: `POST /api/admin/backup/restore` mit `{ name, confirm: 'yes' }` — der Server entpackt das ZIP in tmpdir, ersetzt die Datenbank atomar (siehe unten) und **ersetzt** danach `FOTOS_DIR` und `DATANORM_DIR` (Ziel wird geleert, dann der Backup-Stand kopiert). **Ersetzen statt Mergen**: der Restore-Stand ist Source of Truth — Dateien, die im Backup nicht existieren, dürfen nicht erhalten bleiben (sie passten sonst nicht mehr zu den restaurierten Tabellenzeilen). Enthält ein uraltes Backup **kein** `fotos/`/`datanorm/`, bleibt das jeweilige Ziel unangetastet. Der Restore läuft im API-Prozess (der Endpoint wird von der API bedient) — die DB wird also unter laufender API ersetzt; die Clients räumen sich über die Restore-Epoche selbst auf.
  - **Vor `pg_restore` wird der Dump validiert**: Datei vorhanden, > 0 Bytes, Header `PGDMP`. Sonst Abbruch mit klarer Meldung.
  - **Austausch der DB (`ersetzeDatenbank` in `server/src/admin/backup.ts`), kein `pg_restore --clean`**: `--clean` löscht nur Objekte, die **im Dump** stehen. Ein Backup einer älteren Version kennt neuere Tabellen nicht, deren Fremdschlüssel aber z. B. an `standorte_pkey` hängen — der Restore brach mit „cannot drop constraint … other objects depend on it“ ab (v1.0.61-Backup in v1.1.82). Ablauf jetzt:
    1. `pg_restore -f restore.sql` wandelt den Dump in SQL um (ein kaputter Dump scheitert hier, die DB ist unberührt). Das SQL muss mit `\restrict <key>` beginnen (pg_restore ≥ 16.10, CVE-2025-8714) — sonst wird es nicht ausgeführt, weil psql sonst eingeschleuste Meta-Befehle (`\!`) eines präparierten Dumps ausführen würde.
    2. `pg_dump` legt eine Sicherungskopie des aktuellen Stands in tmpdir an. Scheitert sie, startet der Restore nicht.
    3. `psql --single-transaction -v ON_ERROR_STOP=1`: `DROP SCHEMA drizzle/public CASCADE`, `CREATE SCHEMA public`, dann das Dump-SQL — **eine** Transaktion, jeder Fehler rollt alles zurück (`lock_timeout` 30 s, damit der Restore nicht hinter einer laufenden Abfrage hängt). Die Meldung zeigt die erste `ERROR`-Zeile (`psqlFehler`).
    4. **Migrationen** (`migriereDatenbank`) heben ein älteres Backup auf das aktuelle Schema; die Liste steht im Ergebnis (`migrationenNachgezogen`, die PWA zeigt die Anzahl). Scheitern sie, wird die Sicherungskopie auf demselben atomaren Weg zurückgespielt („vorheriger Stand wiederhergestellt“). Scheitert auch das, bleibt die Kopie als `castel-vor-restore-<stamp>.pgdump` in `BACKUP_DIR` liegen und die Meldung nennt den Pfad.
    - Restore-Epoche und Admin-Wiederherstellung laufen erst **nach** den Migrationen (vorher fehlen einem alten Dump ggf. Spalten wie `users.rollen`).
  - **Jeder Exit-Code != 0 (`pg_restore`, `pg_dump`, `psql`) ist ein Fehler** (kein „toleranter“ Exit 1). Ein Restore, der Erfolg meldet, obwohl nichts eingespielt wurde, ist schlimmer als ein klarer Fehler.
  - **Die Postgres-Version wird vor dem Restore geprüft** (`pruefeDumpVersion`): ein mit PG 17 erzeugtes Backup lässt sich in einen PG-16-Server nicht einspielen („unsupported version“). `manifest.pgDumpMajor` > Server-Major ⇒ Abbruch mit klarer Meldung. Ein **älteres** Backup (PG 15 → PG 16) ist vorwärts kompatibel und wird eingespielt.
  - **Der Restore läuft asynchron.** Der Endpoint antwortet sofort mit `{ jobId }`, der Fortschritt kommt aus `GET /api/admin/backup/status/:jobId` (`kind: 'restore'`, `result`). Grund: der Restore dauert Minuten; ein offener HTTP-Request würde vom nginx im PWA-Container nach 60 s gekillt, während der Server weiter restauriert — der Admin sähe einen Timeout und wüsste nicht, was passiert.
  - **Während des Restores sind die Sync-Endpunkte gesperrt** (`server/src/admin/restore-lock.ts`): `/api/sync/push` und `/api/sync/snapshot` antworten mit HTTP 503 `RESTORE_IN_PROGRESS`. Grund: die DB wird unter laufender API ersetzt — ein gleichzeitiger Push schriebe den Vor-Restore-Stand in die frischen Tabellen zurück, ein Snapshot lieferte einen Mischzustand aus alt und neu. Die Clients warten und pushern nach dem Restore erneut (der Worker backofft, die Outbox-Einträge bleiben erhalten).
  - **Die Restore-Epoche wird geschrieben, sobald Dump und Migrationen erfolgreich waren** (`onDumpEingespielt`-Callback) — **nicht** erst nach dem Kopieren der Fotos. Bricht der Dateikopier-Schritt ab, ist die DB trotzdem ersetzt; ohne Epoche würden die Clients die Ersetzung nie bemerken (Geister-Buchungen, dauerhafte Divergenz).
  - **Das Admin-Konto wird vor dem Restore gesichert und danach wiederhergestellt** (`leseUserZeile` / `stelleUserWiederHer`). Die `users`-Tabelle liegt im Dump — ist das Backup älter als die Anlage des handelnden Admins, fehlt er danach in der DB. `authenticate()` prüft den User bei *jedem* Request, der Admin wäre also **ausgesperrt** (auch der Login scheitert, weil der Account fehlt). Deshalb wird seine Zeile nach dem Restore wieder eingefügt — direkt nach dem `pg_restore`, also noch vor dem Kopieren der Fotos (bricht der Dateikopier-Schritt ab, bleibt der Admin trotzdem angemeldet). Ausnahme: die Mail-Adresse ist im Backup schon belegt (Konto nach dem Backup gelöscht und neu angelegt) — dann werden Passwort-Hash, Rolle und Aktiv-Flag der bestehenden Zeile übernommen (die ID weicht ab ⇒ eine Neuanmeldung ist nötig).
    - **Existiert die ID im Backup, gilt trotzdem der aktuelle Stand** (seit v1.1.86): Passwort-Hash, Rollen, Aktiv-Flag, `mustChangePassword` und `token_version` werden auf den Stand von vor dem Restore gesetzt. Vorher blieb die Zeile aus dem Dump unverändert, der Admin konnte sich danach nur noch mit dem Passwort aus der Zeit des Backups anmelden (v1.0.61-Backup in v1.1.85: „E-Mail oder Passwort ist falsch“). Alle anderen Benutzer haben nach dem Restore den Stand des Backups. Test: `restore-user.integration.test.ts`.
- **Passwort-Reset auf dem Server (Notfall, seit v1.1.86)**: `docker compose exec api node dist/cli/passwort-reset.js <E-Mail>` (`server/src/cli/passwort-reset.ts`, mit `--admin` bekommt das Konto zusätzlich die Admin-Rolle). Setzt ein zufälliges Einmalpasswort (nur auf stdout, nie gespeichert), aktiviert das Konto, erzwingt die Passwortänderung beim nächsten Login, beendet alle Sitzungen und API-Keys des Users und schreibt `audit_log` `user.passwort_reset_cli`. Unbekannte Mail ⇒ Exit 1 und Liste der vorhandenen Konten. Braucht Shell-Zugang zum Host, keine API-Route.
- **Restore aus einem heruntergeladenen ZIP (Notfall-Weg)**: `POST /api/admin/backup/restore/upload?confirm=yes` (multipart, Feld `file`). Der Admin lädt ein zuvor heruntergeladenes Backup hoch, wenn der Server neu aufgesetzt wurde und das Volume `backups-data` leer ist. Die Datei wird **gestreamt** in eine tmp-Datei geschrieben (nie komplett im RAM), per ZIP-Magic (`PK\x03\x04`) geprüft und anschließend unter `castel-backup-<stamp>.zip` in `BACKUP_DIR` **abgelegt** — sie steht damit in der Liste, ist erneut einspielbar und wird von der Rotation wie jedes andere Backup behandelt. Der Zeitstempel im Dateinamen kommt aus `manifest.createdAt`, damit ein altes Backup in der Liste auch als alt erscheint. Limit: `BACKUP_MAX_FILE_BYTES` (Default 500 MB) — darf **nicht größer** sein als `client_max_body_size 512m` im nginx, sonst blockt nginx mit 413, bevor die API die Datei sieht. Die Multipart-Limits gelten pro Fastify-Kontext: die Backup-Routen liegen deshalb in einem **eigenen** Block in `server/src/index.ts` (sonst würde das 500-MB-Limit das 512-kB-Limit der Foto-Routen überschreiben).
- **Was das Backup *nicht* enthält**: die Deployment-Konfiguration (`.env`, `JWT_SECRET`, `CORS_ORIGIN`). Der SMTP-Zugang aus der Oberfläche liegt dagegen in der DB und ist im Backup, das Passwort nur verschlüsselt (lesbar nur mit demselben `JWT_SECRET`). Sie liegt in keinem Volume. Nach einem Restore auf einen frischen Server müssen diese Werte **identisch** gesetzt sein — sonst sind alle Sessions ungültig (JWT-Signatur) und die API-Keys aus der DB funktionieren mit einem anderen Secret nicht mehr.
- **Restore-Epoche — alle Clients resetten sich automatisch.** Nach erfolgreichem Restore schreibt der Server `server.restoreEpoch` (ISO-Zeit) in `einstellungen`; der Wert wird **nach** dem `pg_restore` geschrieben (der Marker liegt selbst in der restaurierten DB). Der Sync-Worker fragt die Epoche **vor dem Push** per `GET /api/sync/restore-epoch` ab und vergleicht sie mit seinem lokalen Marker (`server.restoreEpoch` in der IndexedDB, `userId: ''`). Bei Abweichung: Worker stilllegen → IndexedDB **hart löschen** (inkl. Outbox!) → vollen Snapshot ziehen → Epoche lokal merken → Seite neu laden. Warum zwingend: nach `pg_restore` tragen die Zeilen alte `geaendert_am` (vor `lastPullAt` → nie wieder ausgeliefert), gelöschte Zeilen blieben lokal als Geister stehen, und die Outbox der Vor-Restore-Welt würde alten Stand in die restaurierte Server-DB zurückschreiben. Der auslösende Client setzt seine DB in `BackupView.vue` direkt nach dem Restore (`resetLocalDbAndPull` + Reload).
- **Die Epoche ist der allgemeine „Clients müssen neu aufbauen"-Marker**, nicht nur ein Restore-Protokoll: jede Server-Aktion, die Daten hart löscht und damit den inkrementellen Sync unkonzervierbar macht, muss `schreibeRestoreEpoch()` aufrufen (aktuell: Restore und das Buchungen-Bulk-Delete im Entwicklermenü). Manuell denselben Weg — ohne Server, ohne Admin — kann jeder User über *Einstellungen → Daten → Lokaler Speicher (Gerät)*.
- **Server-interne Settings-Keys** (`sync.forceAt`, `backup.lastSlot`, `backup.extern.letzter`, `backup.letzterDownload`, `server.restoreEpoch`) sind **server-only**: sie werden aus dem Sync-Snapshot gefiltert und in Pushes ignoriert (`server/src/sync/einstellungen-intern.ts`). Sonst könnte ein veralteter Client (oder der Reseed) einen alten Wert zurückschreiben — z. B. einen bereits verbrauchten Backup-Tages-Slot.
- **Kopie außer Haus (optional, seit v1.1.77)**: `server/src/admin/backup-extern.ts`. Ist `BACKUP_S3_ENDPOINT`, `_BUCKET`, `_ACCESS_KEY_ID` und `_SECRET_ACCESS_KEY` gesetzt, lädt der Server nach jedem Cron- und Run-Backup das ZIP per `PUT` (AWS Signature V4, eigene Implementierung mit `node:crypto`, kein SDK, path-style) hoch und behält im Bucket die neuesten `BACKUP_S3_KEEP` Kopien unter `BACKUP_S3_PREFIX` (gelöscht werden nur `castel-backup-*.zip`). Zugangsdaten **nur aus der `.env`, nie aus der DB** (ein Dump darf den Schlüssel zu seiner eigenen Kopie nicht enthalten, und das Admin-UI darf Backups nicht umleiten können). Ein Upload-Fehler macht das lokale Backup nicht zum Fehler. Ergebnis und letzter Download stehen in den server-internen Keys `backup.extern.letzter` und `backup.letzterDownload`; `GET /api/admin/backup/zustand` liefert sie samt Cron-Status (ohne Schlüssel). Die Signatur ist gegen die Testvektoren aus der AWS-Doku getestet (`backup-extern.test.ts`); diese Tests nie anpassen, damit sie grün werden.
- **Restore-Probe**: `restore-probe.integration.test.ts` erzeugt ein echtes Backup der Test-DB, spielt es per `restoreAusZip` in eine frische Datenbank ein und vergleicht die Zeilenzahl jeder Tabelle. Bricht er, ist das Backup-Format oder der Restore kaputt. Dieselbe Datei prüft, dass ein Backup im Stand einer älteren Version (Migrationen nur bis `0032`) in eine aktuelle DB eingespielt und hochmigriert wird, dass bei scheiternden Migrationen der vorherige Stand zurückkommt und dass ein kaputter Dump die DB nicht anfasst.
- **Backup-Liste**: `GET /api/admin/backup/list` liefert je ZIP `dumpBytes`/`dumpOk` (geprüft via `unzip -l`). Backups mit leerem Dump werden im Admin-UI als unbrauchbar markiert; der Restore-Button ist für sie deaktiviert.
- **Manifest-Schema**: `castel-backup-1`. Unbekannte Schemata werden verweigert. Optionale Felder `pgDumpVersion`/`pgDumpMajor` dokumentieren den benutzten Client, `datanormCount` die Zahl der Katalog-Unterordner.
- **Defaults** (Migration 0012): `backup.schedule = ''` (aus), `backup.keepCopies = '7'` (eine Woche). ON CONFLICT DO NOTHING — Admin-Settings werden nicht überschrieben.

## http → https (Redirect & HSTS)

- **Der Stack lauscht auf reinem HTTP** (Port 3000), TLS endet davor. Tippt jemand nur die Domain in die Adresszeile, fragt der Browser zuerst `http://` an. Die PWA läuft dann in einem unsicheren Browser-Kontext, und der Login verweigert („läuft ohne HTTPS“). Das ist **behebbar** und kein Bug: Der PWA-Container schickt selbst einen 301 `http → https`.
- **Der 301 steckt in `nginx-pwa.conf`**: Die Maps `$castel_host_is_lan`, `$castel_cf_flexible` und `$castel_cf_insecure` berechnen die Flags. Der Entrypoint `scripts/pwa-entrypoint.sh` schreibt das Snippet `/etc/nginx/force-https-on.conf` (`set $castel_redirect 1` plus die Rücksetzungen), das `nginx-pwa.conf` per Glob-Include einbindet. Der eigentliche 301 sitzt im Catch-all `location /` (`return 301 $castel_https_target` + `$request_uri`). Schalter: `FORCE_HTTPS` (`auto` = an, solange `ALLOW_INSECURE_HTTP=false`; `false` = aus).
- **Schutzregeln, die nie verloren gehen dürfen**: localhost- und IP-Hosts (LAN, kein TLS möglich) bekommen **keinen** Redirect. Dasselbe gilt für Cloudflare **Flexible SSL** (`X-Flexible-Proto: http`, `Cf-Use-Secure-Socket: off`), sonst liefe der 301 in eine Endlosschleife. Anfragen, die schon per https kommen (`X-Forwarded-Proto: https` oder eigenes `$scheme = https`), gehen durch.
- **HSTS** ist der einzige Mechanismus, der auch Deep-Links und spätere Besuche abdeckt: Ab dem ersten erfolgreichen https-Besuch schreibt der Browser `http://` selbst auf `https://` um. Der Entrypoint schreibt `/etc/nginx/hsts-*.conf` (`HSTS_MAX_AGE_SECONDS`, `auto` = 31536000; `ALLOW_INSECURE_HTTP=true` → `max-age=0`, die Policy wird aufgehoben). `HSTS_PRELOAD` ist ein einseitiges, global gecachtes Opt-in und wird nur bewusst gesetzt.
- **Nur `nginx -t` schützt**: Die erzeugten Snippets werden beim Container-Start geprüft. Ist die Konfiguration ungültig, schaltet der Entrypoint sie ab (`force-https-off.conf` + `max-age=0`) und loggt das deutlich — die PWA bleibt auch bei einem Tippfehler erreichbar.
- **`CORS_ORIGIN`/`VITE_API_URL` ohne Schema sind kein Fehler mehr**: Die Regeln liegen in `server/src/config/origin.ts` (`normaliseOrigin`, `isLanOrigin`), die PWA spiegelt sie in `scripts/pwa-entrypoint.sh`. Eine nackte Domain wird zu `https://`, localhost/IP zu `http://`, beides mit Warnung im Log. `COOKIE_SECURE=true` zusammen mit `CORS_ORIGIN=http://` (nicht LAN) warnt nur, beendet aber nie den Prozess.
- **Port `3000` wird nie Teil einer URL**: `nginx-pwa.conf` setzt serverweit `port_in_redirect off` und überall, wo ein Redirect gebaut wird, `absolute_redirect off`. `GET /api` **ohne** Schrägstrich traf früher keine `location`, fiel in den Catch-all, `try_files $uri $uri/` fand das Verzeichnis und nginx baute `Location: http://<domain>:3000/api/`. Das waren zwei Fehler in einem Header: Der interne Port wurde sichtbar, und HSTS deckt keine Nicht-Standard-Ports ab — der Browser verließ den geschützten Bereich, fiel auf http zurück und landete in einer Sackgasse. Fix: explizites `location = /api { return 301 /api/; }` (relativ, `absolute_redirect off`).
- **Die API setzt keine Security-Header mehr** (`server/src/index.ts` → helmet: `contentSecurityPolicy`, `strictTransportSecurity`, `xFrameOptions`, `xContentTypeOptions`, `referrerPolicy` alle `false`). nginx im PWA-Container sendet sie bereits (`nginx-security-headers.conf` + HSTS-Snippet). Doppelte Header sind ein **Bug**, nicht Kosmetik: Nach RFC 6797 wertet ein Browser nur den **ersten** `Strict-Transport-Security`-Wert aus; welche Schicht zuerst kam, bestimmte die wirksame Policy, und die Preload-Einreichung scheiterte am Widerspruch. Ein Header, eine Schicht.
- **`/fotos/*` darf am Edge nicht gecacht werden**: `@fastify/static` sendete `Cache-Control: public, max-age=0`, aber die Default Cache Policy von Cloudflare überstimmte das und cachte jede Bild-URL 4 Stunden. Produktfotos wären so ein zweites, nicht authentifiziertes Archiv (nur durch den Dateinamen geschützt, der auf jedem Gerät liegt), und der Unterschied zwischen gecachtem 200 und 404 verrät, ob ein Bild existiert. `nginx-pwa.conf` setzt im `/fotos/`-Block deshalb `proxy_hide_header Cache-Control` + `add_header Cache-Control "private, max-age=120, must-revalidate" always`. **Die Zone braucht zusätzlich eine Cache Rule „Do Not Store“ für `/fotos/*`** — die Default Cache Policy der Cloudflare-Zone überstimmt den Origin-Header und lässt sich nicht aus dem Repository heraus beheben.

## Build & Deployment

- **Build-Run-Namen in GitHub Actions — HARTE REGEL, keine Ausnahme:** Jeder
  Push-Run heisst `v<MAJOR.MINOR.PATCH> — <sehr kurze Beschreibung>`
  (z. B. `v1.0.75 — fix(sync): outbox retry`). Der Versions-Prefix ist die
  `version` aus `package.json` des gepushten Commits; Root und Server müssen
  identisch sein. Ein Run ohne Versions-Prefix ist ein Regelverstoss und wird
  als Fehler behandelt.
  - Umsetzung: `run-name` wird vor den Jobs ausgewertet und kann
    `package.json` nicht lesen; GitHub nimmt bei Pushes die **erste Zeile der
    Commit-Message** als Run-Namen. Der Husky-`commit-msg`-Hook
    (`.husky/commit-msg` → `scripts/prefix-version.mjs`) setzt deshalb
    automatisch `v<version> — ` vor den Commit-Betreff (nach dem
    Versions-Bump durch `pre-commit`). Commit-Messages sind damit
    `v1.0.77 — feat(scope): subject`.
  - `commitlint` akzeptiert den Prefix über `parserPreset` in
    `commitlint.config.mjs`; die Beschreibung bleibt kurz (Header ≤ 120 Zeichen).
  - Manuelle Runs (`workflow_dispatch`) nutzen den eingegebenen Titel, PR-Runs
    den PR-Titel. Der Agent setzt dort ebenfalls den Versions-Prefix, weil
    GitHub sonst keinen hat.
  - Nach jedem Push prüft der Agent den Run-Namen (`gh run list … --json
    displayTitle` bzw. die GitHub-API) und meldet ihn im Abschluss-Status.
- **CI-Build wird automatisch ausgelöst.** Der GitHub-Workflow `.github/workflows/build-and-push.yml` läuft auf jedem PR (nur prüfen und bauen) und auf jedem Push auf `main`, also nach jedem Merge (bauen und nach GHCR pushen). Der Agent startet den CI-Build **nicht manuell**.
- **Arbeitsweise: nie direkt auf `main` pushen.** Jede Änderung entsteht auf einem eigenen Branch und geht als Pull-Request gegen `main`; gemergt wird per **Squash-Merge**. Der PR-Titel trägt den Versions-Prefix des Commits (`v<version> — <type>(<scope>): <subject>`), damit der PR-Run richtig heißt.
- **Versionskonflikt mit `main`**: Ist `main` inzwischen weiter, `main` in den Branch mergen und in beiden `package.json` die Version von `main` + 1 eintragen (Root und Server identisch).
- **Prüfen vor jedem PR** (lokal): Root `npm ci`, `npm run lint`, `npm run typecheck`, `npm run test:run`, `npm run build`; `server/` `npm ci`, `npm run typecheck`, `npm run test:run` (mit DB: `CASTEL_TEST_DB=1`). Bei Sync-, Outbox- oder Auth-Änderungen zusätzlich `npm run test:e2e`.
- **Abhängigkeiten**: Dependabot (`.github/dependabot.yml`) schlägt wöchentlich Updates vor (npm Root und `server/`, GitHub Actions, Docker-Basisimages ohne Major). In Dependabot-PRs läuft Husky nicht: vor dem Merge die Version in beiden `package.json` auf `main` + 1 setzen. Die CI bricht bei `npm audit --omit=dev` mit `high`/`critical` ab.
- **Jeder Push wird verifiziert.** Ein `git push` kann scheinbar durchlaufen und trotzdem still scheitern. Danach prüfen, dass `git rev-parse origin/<branch>` gleich `git rev-parse HEAD` ist.
- **CI auf dem PR abwarten.** Die PR-CI (`build-and-push.yml`) prüft Code und baut die Images ohne Push (`api-image-check`, `pwa-image-check`, `e2e`). Erst wenn alle Checks für den Head-SHA `completed success` sind, ist der PR mergebar. Status per REST-API: `gh api repos/icem0/castel/commits/<sha>/check-runs`. Ein Run, der noch nicht existiert oder noch läuft, ist **kein** Erfolg. Ein roter Check (`failure`, `cancelled`, `timed_out`, `startup_failure`) wird mit Ursache gemeldet und nicht kaschiert.
- **Nach dem Merge** baut der Push-Run auf `main` die Images und pusht sie nach GHCR. Erst wenn dieser Run `completed success` ist, ist das Update installierbar (Update per Klick oder `docker compose pull && docker compose up -d`).
- **Images kommen aus GHCR.** `docker-compose.yml` referenziert `api`, `pwa` und `migrate` als `ghcr.io/icem0/castel-{api,pwa}:${IMAGE_TAG:-latest}`. **Kein** `build:`-Block. `IMAGE_TAG` kann in der `.env` auf einen Versions- oder SHA-Tag gepinnt werden. Deployer ziehen die Images — fertig.
- **`migrate`** ist ein Entry-Point des API-Images (`node dist/db/migrate.js`). Es wird also nicht für jeden Job ein eigenes Image gebaut. Die `api`-Service-Definition startet vor jedem Server-Start automatisch `node dist/db/migrate.js` (idempotent — bereits angewendete Migrationen werden uebersprungen). Den allerersten Admin legt die PWA selbst an, sobald `/api/auth/setup-status` meldet, dass die `users`-Tabelle leer ist. Der `migrate`-Profil-Service bleibt fuer manuelle Aufrufe erhalten (`docker compose --profile migrate run --rm migrate`).
- **CI-Workflow** `.github/workflows/build-and-push.yml` baut bei Push auf `main` die Images und pusht sie mit Tag `:latest`, `:pre-release` **und** mit dem SHA-Tag **und** mit dem Versions-Tag `:v<MAJOR.MINOR.PATCH>`. Der Workflow ist zweistufig: `api-check` und `pwa-check` prüfen den Code (Lint, Typecheck, Tests, Build; `api-check` migriert dabei einen Postgres-16-Service und lässt die DB-Integrationstests mit `CASTEL_TEST_DB=1` laufen), erst wenn **beide** grün sind, bauen und pushen `api-publish`/`pwa-publish` die Images. Bei Pull-Requests wird **nur** gebaut, nicht gepusht (`api-image-check`/`pwa-image-check` mit `push: false`). Pro Ref läuft nur ein Workflow gleichzeitig (`concurrency`), PR-Läufe brechen ältere Läufe ab. Sichtbarkeit wird per `PATCH /user/packages/container/{pkg}` auf `public` gesetzt.
- **Manueller Build mit eigenem Titel** (`workflow_dispatch`): Im GitHub-UI unter *Actions → build-and-push → Run workflow* lässt sich ein Run mit einem **Titel** starten (Input `name`, z. B. „Akkutausch-Verwaltung“). Der Run-Name ist **immer** `v<version> — <Titel>` (Push: erste Commit-Zeile, PR: PR-Titel); bei manuellen Runs gibt der Agent den Titel mit Versions-Prefix ein. Ein manueller Run pusht wie ein Push (`:latest`, `:pre-release`, SHA-Tag) — er ist also **kein** Dry-Run und überschreibt `:latest`. Es gibt bewusst **keinen** Workflow pro Feature: ein Build entsteht pro Push, das Thema steckt im Commit-Titel.
- **GHCR-Token**: Für private Pakete braucht der Deployer einen GitHub-PAT mit Scope `read:packages`. Bare Docker / Coolify: `docker login ghcr.io`. Arcane: einmalig `POST /container-registries` mit dem PAT. Für öffentliche Pakete reicht kein Token.
- **GHCR-Visibility-Automation**: `build-and-push.yml` ruft am Ende jedes Jobs `PATCH /user/packages/container/{pkg}` mit `{"visibility":"public"}`. Der automatische `GITHUB_TOKEN` darf das für User-Repos **nicht** (gibt 404). Lösung: klassischen PAT mit Scopes `repo` + `write:packages` unter dem Secret-Namen **`GHCR_ADMIN_TOKEN`** im Repo hinterlegen (`Settings → Secrets and variables → Actions`). Ohne Secret wird der Flip mit `::warning::` übersprungen — das Image wird trotzdem gepusht, das Paket bleibt aber `private`. Für server-seitige Pulls reicht das (Auth gegen `ghcr.io` via `docker login` bzw. Coolify-/Arcane-Registry-Config). Wer das Paket wirklich öffentlich haben will, legt den Secret an, der Flip läuft dann automatisch.
- **Arcane / Coolify / bare Docker** funktionieren ohne Anpassung — sie alle ziehen `image:`-Referenzen transparent. Der frühere `build:`-Pfad ist absichtlich entfernt.
- **Update-Workflow**: `git pull && docker compose pull && docker compose up -d` (nicht `--build` — es gibt nichts Lokales zu bauen).
- **Update-Check in der PWA.** Im Versions-Panel und unter *Einstellungen → Entwicklung → Update* prüft ein Admin per `GET /api/update/check` (admin JWT) die laufende Version (`GIT_COMMIT`) gegen den neuesten Commit auf GitHub (`GITHUB_REPO`/`GITHUB_BRANCH`, optional `GITHUB_TOKEN` gegen das Rate-Limit). Die Route antwortet immer mit 200; ein fehlgeschlagener Vergleich steht im Feld `error`, die installierte Version bleibt sichtbar. Code: `server/src/admin/update-check.ts`, Test: `server/src/admin/__tests__/update-check.test.ts`.
  - **Update per Klick über den Dienst `updater`** (seit v1.1.63). Ablauf: Admin klickt *Jetzt aktualisieren* → `POST /api/admin/update/start` (admin JWT, ein Lauf zur Zeit, 2 min Cooldown, `audit_log` `update.start`) → die API schreibt **nur** `request.json` (id + Zeit) ins Volume `update-signal` → `scripts/castel-updater.sh` im Container `updater` (`docker:29-cli`) führt eine **feste** Folge aus: Konfig-Abgleich, `docker compose pull api pwa`, `up -d --no-deps api pwa`, Health-Check → schreibt `status.json`. `GET /api/admin/update/status` liest Heartbeat + Status. Code: `server/src/admin/update-runner.ts`, Tests: `update-runner.test.ts`, `castel-updater-script.test.ts`.
  - **Sicherheitsgrenzen (nicht aufweichen):** Die API hat **keinen** Docker-Socket und spricht Docker nie an. Nur `updater` mountet `/var/run/docker.sock`; er hat `network_mode: none`, keinen Port und liest aus `request.json` nur eine bereinigte ID — kein Befehl, kein Image, kein Tag aus der Anforderung. Kein Inbound-Webhook, kein Self-Update im API-Container (beides seit v1.1.57 entfernt, nicht zurückholen). `db` wird vom Updater nie angefasst.
  - **Sicherung und Rückkehr (seit v1.1.76):** Vor jedem Lauf erstellt die API ein Backup-ZIP (`baueBackupZip`, Schritt `backup`) und gibt den Dateinamen in `request.json` mit; scheitert es, startet kein Update (Admin kann bewusst *Ohne Sicherung aktualisieren*, Body `ohneSicherung:true`). Der Updater taggt die laufenden Images vor dem Pull als `castel-vorher` (Liste in `previous.list`, Schritt `sichern`). Scheitern `up` oder Health-Check, startet er automatisch die alten Images (`rolledBack:true` im Status). `POST /api/admin/update/rollback` (admin, Audit `update.rollback`, 409 `KEINE_VORHERIGE_VERSION` ohne `previousAvailable`) schreibt `{aktion:'rollback'}`; der Updater nimmt aus der Anforderung nur `aktion` (`update`/`rollback`) und einen per Regex geprüften Backup-Namen. Die DB wird beim Rollback **nicht** zurückgesetzt: dafür das Backup unter Backup & Restore einspielen. Migrationen müssen daher abwärtskompatibel bleiben (nur additiv), sonst läuft die alte Version nach einem Rollback nicht.
  - **Konfig-Abgleich:** Der Updater sieht den Projektordner read-only unter `/project`. Stimmt der Compose-Config-Hash nicht mit dem laufenden Container überein (z. B. andere Compose-Version), müssen wenigstens `JWT_SECRET` und `DATABASE_URL` identisch sein — sonst Abbruch ohne Änderung (sonst würde die API ohne Secrets neu erstellt).
  - **Ohne `updater`** (Dienst auskommentiert oder offline) zeigt das Panel den Befehl `docker compose pull && docker compose up -d` zum Kopieren. Manuell geht weiterhin `./scripts/update.sh`. Die Hilfe-Seite `/einstellungen/update-hilfe` beschreibt die einmalige Einrichtung.
  - Der Check liefert zusätzlich `imageReady` (Actions-Run `build-and-push` für den neuesten Commit erfolgreich?) und `pendingPrs` (offene PRs gegen `main`: noch kein installierbares Update).
  - `server.updateState` bleibt in `INTERN_EINSTELLUNGS_KEYS`, damit eine Altzeile aus früheren Versionen nicht zu den Clients synchronisiert wird.
- **Deploy-Falle DB-Volume-Reset.** Symptom: nach einem Deploy antwortet die API mit `401 USER_INACTIVE` („User ist deaktiviert"), die PWA springt auf den First-Register-Screen. Bedeutung: die `users`-Tabelle ist **leer** — das DB-Volume wurde zurückgesetzt. Ursachen: Override-File (`docker-compose.override.yml` entfernt `pgdata` per `volumes: !reset`), `docker compose down -v` oder `castel-restart.ps1` im Livebetrieb. Ein automatischer Server-Truncate beim Start existiert nicht mehr (der alte `dev-reset` ist entfernt) — eine leere DB kommt also immer über gelöschte/resetzte Volumes. Fix: Stack mit bestehendem Volume neu starten, Admin über das Setup-Formular neu anlegen (greift, solange `/api/auth/setup-status` die leere `users`-Tabelle meldet). **Das ist KEIN Backup-Bug** — `POST /api/admin/backup/run` ist nur der erste Request, bei dem der 401 sichtbar wird. Diagnose: `GET /api/auth/setup-status` und `docker volume ls` nach `pgdata` durchsuchen.
- **Lockfiles pro Paket**: `package-lock.json` im Root (PWA), `server/package-lock.json` (API). Beide müssen in ihrem jeweiligen Verzeichnis für `npm ci` liegen — beim CI-Build übernimmt das `working-directory` bzw. `cache-dependency-path`.
- **DATANORM-Upload: nginx-Limit + Volume-Rechte.** Zwei Fallen, die den Katalog-Import komplett blockieren:
  1. **`client_max_body_size`**: nginx erlaubt per Default nur **1 MB** Request-Body. Ein DATANORM-Katalog ist grösser → nginx antwortet mit **413**, noch bevor die API den Request sieht. `nginx-pwa.conf` setzt deshalb `client_max_body_size 512m` (passt zu `DATANORM_MAX_FILE_BYTES` = 500 MB) sowie `client_body_timeout`/`proxy_send_timeout`/`proxy_read_timeout 900s` (Defaults 60 s/60 s/300 s sind für grosse Uploads zu knapp). Die Config ist ins PWA-Image gebacken — der Fix greift erst nach einem neuen PWA-Image.
  2. **Volume-Rechte**: `server/Dockerfile` MUSS `/var/lib/castel/datanorm` anlegen und in die `chown castel:castel`-Liste aufnehmen. Fehlt der Pfad im Image, legt Docker das named Volume `datanorm-data` als `root:root 0755` an → der Non-Root-User `castel` kann kein Unterverzeichnis anlegen → **jeder** Upload scheitert mit EACCES (HTTP 500). Bestehende Volumes behalten ihre Eigentümer — einmalig prüfen/korrigieren: `docker compose exec --user root api chown -R castel:castel /var/lib/castel/datanorm`. Die API prüft die Schreibbarkeit beim Start und loggt einen entsprechenden Fehler (`[datanorm] DATANORM_DIR ist nicht anlegbar/schreibbar`).
- **DATANORM-Format: semikolongetrennt, nicht feste Spaltenbreiten.** Die Feldbelegung steht in `server/src/datanorm/layout.ts` (Index des Feldes nach dem Split an `;`):
  - **v4 A**: `A;N;Artikelnummer;Textkennzeichen;Kurztext 1;Kurztext 2;Preiskennzeichen;Preiseinheit;Mengeneinheit;Preis;Rabattgruppe;Hauptwarengruppe;Langtextschlüssel;` — Preis in **Cent** ganzzahlig (`4700` = 47,00 €), Preiseinheit als **Code** (0/1/2/3 = je 1/10/100/1000 Einheiten), EAN steht im **B-Satz** (Feld 10).
  - **v5 A**: A und B sind zusammengelegt, die EAN steht im A-Satz (Feld 19), die Preiseinheit ist die Zahl selbst.
  - **D/T/P**: Blöcke nach dem Kopf (D: 4 Felder, T: 3 Felder, P: 9 Felder je Artikel).
  - Nur der **v4-Vorsatz** ist fest breit (128 Zeichen, Version „04" + Währung am Ende); der v5-Vorsatz ist wieder semikolongetrennt.
  - Die Version wird aus dem Vorsatz erkannt, sonst aus der Feldzahl des ersten A-Satzes (13 = v4, 23 = v5). Der Admin kann sie im Upload überschreiben („Format": auto/v4/v5); die Einstellung wird am Lieferanten gemerkt (`lieferanten.format`).
  - **Kurztext 1 + 2** gehören zusammen (Textkennzeichen-Ziffer 0/4/5/6) und werden ohne Leerzeichen verkettet — der Export schneidet den Text sonst mitten im Wort.
- **DATANORM-Parser-Version.** `PARSER_VERSION` in `server/src/datanorm/import-service.ts` wird mit der Datei gespeichert (`datanorm_dateien.parser_version`). Ein Upload derselben Bytes mit einer älteren Parser-Version ist **kein Duplikat**: der Lieferanten-Spiegel wird gelöscht und die Datei neu eingelesen. Nach einem Parser-Fix also einfach dieselbe Datei erneut hochladen — die kaputten Zeilen verschwinden.

## Lokaler Test-Workflow (Entwickler-PC, optional)

Wer nicht auf dem Live-Server testen will, kann denselben Stack lokal unter
`http://localhost:4280` (PWA) bzw. `http://localhost:4242` (API) fahren.
Stack-Konfiguration steht in `docker-compose.yml` + `docker-compose.override.yml`
(letztere ist in `.gitignore` — lokal, nicht einchecken). Override-Aufgaben:
entfernt das `pgdata`-Volume am `db`-Service per `volumes: !reset` (jeder
`docker compose up` startet mit leerem Postgres-Cluster), bind-mountet das
Foto-Verzeichnis der API nach `./.data/fotos/`, exponiert den API-Port
`4242` direkt am Host. Die Produktion bleibt unberührt und verwendet
`pgdata` weiterhin als named volume.

**Frischer Test pro Lauf** (kein DB-State zwischen Runs):

```
docker compose down -v && docker compose pull && docker compose up -d
```

Oder als Wrapper: `scripts/castel-restart.ps1` — stoppt, räumt Volumes weg,
pullt, startet und gibt Health-/Setup-Status aus. **Im Livebetrieb
darf dieses Skript NICHT laufen** — es löscht das DB-Volume. Für den
Server: `docker compose pull && docker compose up -d` ohne Override
und ohne `-v`.

**Ein bestimmtes Image testen**: Nach dem Merge eines PRs ist das neue Image
erst verfügbar, wenn der Push-Run auf `main` grün ist (siehe *Build &
Deployment*). Wer zu früh `docker compose pull` macht, bekommt das
**vorherige** Image. `castel-restart.ps1 -WaitForSha <sha> [-WaitTimeoutSec 300]`
pollt das GHCR-Registry-API (`https://ghcr.io/v2/icem0/castel-{api,pwa}/manifests/<sha>`),
bis beide Images für den Commit da sind, und startet dann den Stack. Den SHA
liefert `git log -1 --format=%H origin/main`.

Siehe `README.md` → „Installation (nur Docker Compose)" für die Erstinstallation
(inkl. `.env`); `docker-compose.override.yml` ist lokal und nicht eingecheckt.

## Agent-Umgebung (Container)

- **Git und GitHub**: Zugriff über die Sitzung des Agents. Der Agent pusht nur auf
  seinen eigenen Branch und öffnet von dort einen PR. Für GitHub-Abfragen
  (Checks, PRs) die REST-API über `gh api` nutzen. Token-Werte dürfen
  **niemals** in Dateien, Commits oder GitHub-Actions-Secrets landen.
- **GHCR**: Beide Pakete (`castel-api`, `castel-pwa`) sind aktuell `public` —
  Pull ohne Login, `GHCR_ADMIN_TOKEN` ist derzeit nicht gesetzt und nicht
  nötig (der Visibility-Flip im Workflow bleibt optional).
- **Server-Tests** brauchen eine `.env` in `server/` (nur `DATABASE_URL` und
  `JWT_SECRET` ≥ 32 Zeichen sind Pflicht; sonst beendet
  `server/src/config/config.ts` den Prozess mit Exit 1). `.env`-Dateien
  sind gitignored. DB-Integrationstests laufen mit `CASTEL_TEST_DB=1` gegen ein
  migriertes Postgres 16 (`npm run db:migrate` in `server/`).

## Abschluss eines Auftrags

Am Ende jedes Laufs, in dem Code geändert wurde, gilt diese Reihenfolge:

1. **Commit** — nur Dateien, die im aktuellen Auftrag geändert oder angelegt
   wurden (Conventional Commits, Husky-Hooks beachten). Fremde
   Vor-Änderungen und nicht zugehörige untracked Files bleiben draußen und
   werden genannt.
2. **Push** auf den eigenen Branch, Remote-SHA prüfen.
3. **PR** gegen `main` öffnen (bzw. aktualisieren).
4. **PR-CI** auf `completed success` für den Head-SHA verifizieren.
5. **Merge** (Squash) — nur mit Freigabe des Users.
6. **Push-Run auf `main`** verifizieren; erst dann ist das Update installierbar.

Die Abschlussmeldung nennt:

```
PR:           #<nr> (<offen | gemergt>)
CI:           verified success | FAILED (<conclusion>) | pending verification
Version:      v<MAJOR.MINOR.PATCH> (<sha>)
Image (main): verified success | pending verification | n/a (nicht gemergt)
```

- `Version` ist die Version **im Commit** (`git show <sha>:package.json` und
  `git show <sha>:server/package.json`, beide identisch), nicht die des
  Arbeitsbaums vor dem Commit. Es gibt kein `v*`-Git-Tag; die Version steckt
  in `package.json` und als Image-Tag `:v<version>`.
- Ein `push` allein ist **nie** ein Erfolgsbeleg. Ohne verifizierten
  `completed success` heißt der Status `pending verification`.
- Wird ohne Push oder ohne Merge abgeschlossen, sagt der Agent das explizit.

## Security

- Vor Änderungen an Authentifizierung, Routen, DB-Queries oder
  Input-Handling `.security/findings.md` lesen (nicht getrackt, in
  `.gitignore` ausgenommen).
- Nach solchen Änderungen den SHA des betroffenen Bereichs in der
  Abdeckungstabelle von `docs/SECURITY-PLAN.md` aktualisieren.
- Offene Findings nie in Commits, Commit-Messages, Branch-Namen,
  PR-Titeln oder Work-Package-Titeln schreiben.
- Einzelne Findings (Fundstelle, Angriffspfad, Empfehlung) ausschließlich
  in `.security/findings.md`; `docs/SECURITY-PLAN.md` enthält nur
  Methodik und Stand.
- Secrets: CI-Job `secret-scan` prüft die ganze Git-Historie mit gitleaks.
  Schlägt er an, den Schlüssel rotieren und die Historie bereinigen lassen;
  in `.gitleaks.toml` nur dokumentierte Platzhalter freigeben, nie echte Werte.
- Abhängigkeiten: Dependabot schlägt für npm nur Minor/Patch vor. Major-Updates
  bewusst von Hand mit eigener PR (Breaking Changes lesen, Tests, e2e).
