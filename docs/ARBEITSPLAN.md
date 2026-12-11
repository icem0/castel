# castel – Arbeitsplan Verbesserungen (Stand v1.1.69, 2026-12-11; abgeschlossen mit v1.1.82)

Dieser Plan ordnet die 13 Punkte aus der Analyse vom 2026-12-11 in Phasen.
Jede Zeile „PR“ ist ein eigener Branch mit eigenem PR gegen `main`
(Squash-Merge). Matthias hat am 2026-12-11 freigegeben, die Phasen der Reihe nach umzusetzen.

Aufwand: **S** = bis ½ Tag, **M** = 1–2 Tage, **L** = mehrere Tage.

Für jeden PR gelten die Prüfungen aus den Projektanweisungen
(Root: `lint`, `typecheck`, `test:run`, `build`; `server/`: `typecheck`,
`test:run` mit DB). Änderungen an Auth, Routen, DB-Queries oder
Input-Handling folgen dem Security-Abschnitt in `AGENTS.md`.

## Übersicht

| Phase | PR | Punkt | Thema | Aufwand | hängt ab von | erledigt |
|---|---|---|---|---|---|---|
| 0 | A | 11, 12 | Regel- und Plan-Dateien aktualisieren | S | – | #10 |
| 1 | B | 1 | Sync-Lücke beim inkrementellen Pull | M | – | #11 |
| 1 | C | 4 | Dauerhafter Browser-Speicher + Outbox-Warnung | S | – | #12 |
| 2 | D | 8 | Routen lazy laden | S | – | #13 |
| 2 | E | 10 | Abhängigkeiten aktualisieren + Dependabot | M | – | #14 |
| 3 | F | 3 | Update mit Sicherung und Rollback | M | – | #15 |
| 3 | G | 2 | Backups außer Haus + Restore-Probe | M | F (gemeinsamer Backup-Aufruf) | #28 |
| 4 | H | 5 | Sync-Rückmeldung in der Oberfläche | S–M | B | #29 |
| 4 | I | 7 | Bedienung im Lager (Touch, Scanner, A11y) | M | D | #30 |
| 4 | J | 6 | Mindestbestand per Mail (SMTP) | M | – | #31 |
| 5 | K | 9 | Große Dateien aufteilen | L | B, H | #32 |
| 5 | L | 13 | Security-Nachprüfung D/F + Secret-Scan | S–M | A | diese PR |

Reihenfolge-Begründung: Phase 0 zuerst, weil `AGENTS.md` maßgeblich ist und
derzeit der Arbeitsweise (Branch + PR) widerspricht. Phase 1 schützt Daten,
Phase 2 sind schnelle Gewinne, Phase 3 macht den Betrieb ausfallsicher,
Phase 4 verbessert die Bedienung, Phase 5 ist Aufräumen auf stabiler Basis.

---

## Phase 0 – Grundlage

### PR A · Regel- und Plan-Dateien aktualisieren (Punkte 11, 12) · S

Bereiche: `AGENTS.md`, `PLAN.md`, `docs/SECURITY-PLAN.md`.

Schritte:
1. `AGENTS.md`: kaputte Textstellen reparieren (Abschnitt „http → https“,
   u. a. „den … den“-Sätze, ca. 80 Treffer) und auf Deutsch vereinheitlichen.
2. `AGENTS.md`: Arbeitsweise auf Branch + PR + Squash-Merge umstellen; Regeln
   zu direktem Push auf `main`, PowerShell-Delay und „kein `gh` im Container“
   an die heutige Lage anpassen (Build-Verifikation über PR-CI).
3. `PLAN.md` §17: Stand auf Dezember bringen (Schritt 23 inkl. `fixme`,
   Schritt 24, Update per Klick, Design-System, Darstellung); veralteten
   Block „noch nicht committed“ entfernen; Audit-Abschnitt aktualisieren.
4. `docs/SECURITY-PLAN.md`: Bereich I/J an Updater-Sidecar anpassen
   (API ohne Docker-Socket, Webhook entfernt).
5. Auf diesen Arbeitsplan aus `PLAN.md` verlinken.

Abnahme: keine Widersprüche zwischen Projektanweisungen und `AGENTS.md`;
Lint/Build unverändert grün.

---

## Phase 1 – Datenkorrektheit

### PR B · Sync-Lücke beim inkrementellen Pull (Punkt 1) · M

Problem: `GET /api/sync/snapshot` filtert `geaendert_am > since`, der Client
speichert `serverTime` (Zeit am Ende der Antwort) als nächstes `since`.
Zeilen, deren Zeitstempel vor diesem Wert liegt, deren Transaktion aber erst
danach committet (oder während der Abfrage), werden nie gepullt. Der
Self-Healing-Pfad greift nicht, weil er nur Zeilenzahlen vergleicht.

Bereiche: `server/src/sync/routes.ts`, `server/src/domain/bestand.ts`,
`src/services/sync/worker.ts`, `e2e/offline-sync.spec.ts`.

Schritte:
1. Reproduktion als Server-Integrationstest: zwei überlappende
   Push-Transaktionen, Pull dazwischen → zweite Änderung fehlt.
2. Fix (empfohlen, klein): Server liefert als Wasserzeichen nicht „jetzt“,
   sondern `jetzt − Sicherheitsfenster` (z. B. 30 s, konfigurierbar), oder
   der Client zieht das Fenster beim nächsten `since` ab. Doppelte Zeilen sind
   unkritisch, weil `applySnapshot` per LWW/Identität idempotent einspielt.
   Prüfen, dass `serverTime` **vor** den Abfragen ermittelt wird.
3. Alternative (größer, nur falls 2 nicht reicht): monotone Sequenzspalte
   (`bigserial`/`txid`) pro Tabelle als Cursor statt Zeitstempel.
   Braucht Migration `NNNN_sync_seq.sql` (idempotent) + Journal-Eintrag.
4. Gleiche Logik für alle Tabellen im Snapshot, nicht nur `bestand`
   (inkl. `mindestSince`).
5. `test.fixme` → `test` im E2E-Szenario „gleichzeitige Offline-Buchungen“.
6. Self-Healing zusätzlich auf Prüfsumme je Tabelle erweitern (optional).

Abnahme: neuer Integrationstest grün, E2E-Szenario grün und stabil
(3 Läufe), bestehende Worker-Tests grün.

### PR C · Dauerhafter Speicher + Outbox-Warnung (Punkt 4) · S

Bereiche: `src/main.ts` oder Auth/Sync-Start, `src/App.vue` (Banner),
Locales.

Schritte:
1. Nach Login `navigator.storage.persist()` anfordern, Ergebnis
   (`persisted()`) in Einstellungen → Gerät anzeigen.
2. Warnung, wenn die Outbox Einträge hat, die älter als X Stunden sind
   (Schwelle als Einstellung, Standard 24 h).
3. Unit-Tests mit gemocktem `navigator.storage`.

Abnahme: Gerät-Seite zeigt Status; Warnung erscheint bei altem Eintrag.

---

## Phase 2 – Schnelle Gewinne

### PR D · Routen lazy laden (Punkt 8) · S

Bereiche: `src/router/index.ts`, ggf. `vite.config.ts`.

Schritte:
1. Bundle-Größe vorher messen (`npm run build`, Ausgabe notieren).
2. Häufige Startseiten (Dashboard, Login, Scan, Buchung) statisch lassen,
   alle übrigen Views als `() => import(...)`.
3. Workbox-Precache prüfen, damit lazy Chunks offline verfügbar bleiben
   (sie sind Teil des Build-Outputs → werden precacht).
4. E2E-Offline-Suite laufen lassen: Navigation offline in eine noch nie
   geöffnete View muss funktionieren.

Abnahme: Start-Chunk deutlich kleiner, E2E grün.

### PR E · Abhängigkeiten aktualisieren + Dependabot (Punkt 10) · M

Bereiche: `package.json`/`package-lock.json` (Root und `server/`),
`.github/dependabot.yml`, `.github/workflows/build-and-push.yml`.

Schritte:
1. `npm audit --omit=dev` in Root und `server/` auswerten; Laufzeit-
   Abhängigkeiten auf fixe Versionen heben, Major-Sprünge einzeln mit
   Changelog prüfen und Code anpassen.
2. Im CI den Audit für `high`/`critical` in Laufzeit-Abhängigkeiten
   blockierend machen (heute `|| true`).
3. `.github/dependabot.yml`: wöchentliche Updates für `/` und `/server`
   (npm), GitHub Actions und Docker-Basisimages; Minor/Patch gruppiert.
   Hinweis: Der Husky-Versionsbump läuft in Bot-PRs nicht; vor dem Merge
   Version in beiden `package.json` nachziehen – Vorgehen in `AGENTS.md`
   notieren.

Abnahme: `npm audit --omit=dev` ohne `high`/`critical`, alle Tests und E2E
grün, erster Dependabot-Lauf erzeugt gruppierte PRs.

---

## Phase 3 – Betrieb

### PR F · Update mit Sicherung und Rollback (Punkt 3) · M

Bereiche: `scripts/castel-updater.sh`, `server/src/admin/update-runner.ts`,
Update-Panel in der PWA, Tests `castel-updater-script.test.ts`.

Schritte:
1. Vor dem Pull: laufende Image-Digests von `api` und `pwa` in
   `status.json` merken.
2. Vor dem Update ein Backup auslösen. Der Updater hat kein Netzwerk; daher
   schreibt die API das Backup **vor** dem Anlegen von `request.json`
   (gleicher Code wie Cron-Backup) und vermerkt den Dateinamen.
3. Nach `up -d`: schlägt der Health-Check fehl, auf die gemerkten Digests
   zurück (`docker compose up -d` mit Override/`IMAGE_TAG`) und Phase
   `rolled_back` melden. Hinweis: Migrationen sind nur vorwärts; bei
   fehlgeschlagener Migration ist der Rückweg das Backup aus Schritt 2 –
   im Panel klar so benennen.
4. Panel: Anzeige „vorherige Version“, Knopf „auf vorherige Version zurück“
   (nur Admin, Audit-Log).
5. Einmal auf dem echten Server testen (offen seit v1.1.63).

Abnahme: Script-Test für Erfolgs- und Rollback-Pfad; manueller Test auf dem
Server mit absichtlich kaputtem Health-Check.

### PR G · Backups außer Haus + Restore-Probe (Punkt 2) · M

Bereiche: `server/src/admin/backup.ts`, `BackupView.vue`, `.env.example`,
`docker-compose.yml`, `README.de.md`.

Schritte:
1. Optionales Ziel: S3-kompatibel (Endpoint, Bucket, Key aus `.env`, nie in
   der DB). Upload nach jedem Cron-Backup, eigene Aufbewahrung.
2. Ohne Ziel: Hinweis im Admin-Menü „letzter Download vor X Tagen“.
3. Statusanzeige: letztes erfolgreiches Backup lokal/extern, Fehler sichtbar.
4. Restore-Probe: CI- oder Integrationstest, der ein Backup erzeugt und in
   eine frische DB einspielt und Zeilenzahlen vergleicht.
5. README: Restore-Anleitung Schritt für Schritt.

Abnahme: Integrationstest Backup→Restore grün; Upload gegen lokalen
S3-Mock (z. B. MinIO im Test) grün.

---

## Phase 4 – Bedienung

### PR H · Sync-Rückmeldung (Punkt 5) · S–M

Baut auf der vorhandenen Quarantäne (`App.vue`, `maybeQuarantine` im
Worker) auf.

Schritte:
1. Zähler „X Buchungen warten auf Sync“ dauerhaft in der Kopfleiste.
2. Pro abgewiesener Op eine verständliche Meldung je Code
   (`NEGATIVE_BESTAND`, `CONFLICT`, `VALIDATION`), deutsch/englisch.
3. Aktionen: bei `NEGATIVE_BESTAND` „Korrektur-Storno anlegen“, bei
   `CONFLICT` „Server-Version übernehmen“ bzw. „meine Änderung erneut
   senden“.
4. View-Tests für jede Variante.

Abnahme: alle drei Fehlerfälle in Unit- oder E2E-Test sichtbar und lösbar.

### PR I · Bedienung im Lager (Punkt 7) · M

Schritte:
1. Audit mit Playwright + axe auf den Kernseiten (Dashboard, Scan,
   Buchung, Kommission, Inventur).
2. Mindestgröße für Touch-Ziele (48 px) über Design-Tokens.
3. Tastatur-Wedge-Scanner: heute nur in `BarcodeScanView` – global
   (z. B. Dashboard, Kommission, Inventur) Eingaben erkennen und auf den
   Artikel springen.
4. Fokus nach Scan/Buchung sinnvoll setzen, Erfolg zusätzlich per
   Ton/Vibration (abschaltbar).

Abnahme: axe ohne kritische Funde auf den Kernseiten; Wedge-Test (simulierte
Tastatureingabe) grün.

### PR J · Mindestbestand per Mail (Punkt 6) · M

Bereiche: `server/src/services/notification-gateway.ts`, Einstellungen
Benachrichtigungen, `.env.example`.

Schritte:
1. `SmtpNotificationGateway` mit `nodemailer` umsetzen; SMTP-Zugang nur
   aus `.env`.
2. Empfänger und „Sammelmail täglich“ vs. „sofort“ als Admin-Einstellung.
3. Testmail-Knopf im Admin-Menü.
4. Tests mit gemocktem Transport; Fehler beim Versand dürfen die Buchung
   nie blockieren.

Abnahme: Unit-Tests grün; Testmail kommt auf dem echten Server an.

---

## Phase 5 – Wartbarkeit und Nachprüfung

### PR K · Große Dateien aufteilen (Punkt 9) · L, in Teil-PRs

Erst nach B und H, weil beide den Worker ändern.

Schritte:
1. `src/services/sync/worker.ts` → `push.ts`, `pull.ts`, `apply-snapshot.ts`,
   `self-healing.ts`, `reset.ts`; öffentliche API unverändert.
2. `worker.test.ts` entsprechend teilen.
3. `src/App.vue` → Shell-Komponenten (Kopfleiste, Sync-Panel,
   Quarantäne, Glocke).
4. `server/src/sync/resolver.ts` → je Entity eine Datei.

Abnahme: reine Verschiebung, keine Verhaltensänderung; alle Tests grün,
Abdeckung nicht gesunken.

### PR L · Security-Nachprüfung (Punkt 13) · S–M

Schritte:
1. Bereiche D und F nach `docs/SECURITY-PLAN.md` neu prüfen; Funde nur in
   `.security/findings.md`.
2. `gitleaks` als CI-Schritt (Historie einmalig, danach je PR).
3. Abdeckungstabelle mit SHA aktualisieren.

Abnahme: Tabelle aktuell, gitleaks-Job grün.
