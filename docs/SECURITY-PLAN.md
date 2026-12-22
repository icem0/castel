# castel — Security-Audit-Plan und -Stand

**Dieses Dokument enthält Methodik und Prüfstand, keine Fundstellen offener
Lücken.** Einzelne Findings (mit Fundstelle, Angriffspfad, Empfehlung) liegen
ausschließlich in der nicht getrackten Datei `.security/findings.md` (siehe
`.gitignore`). Offene Findings dürfen nicht in Commit-Messages, Branch-Namen,
PR-Titeln oder Work-Package-Titeln erscheinen.

## Verfahren (Methodik)

1. **Vorbereitung:** Vollständige Lektüre der relevanten Dateien (kein bloßes
   Greppen). Für Bereich B wird jede Route einzeln erfasst.
2. **Werkzeuge:** `npm audit --omit=dev` in jedem `package.json`-Ordner (Root +
   `server/`). Secret-Scanner: `gitleaks` läuft seit v1.1.82 in der CI (Job
   `secret-scan`, ganze Git-Historie, Platzhalter in `.gitleaks.toml`); damit
   ist Hinweis H-13 erledigt.
3. **Finding-Kriterien:** Ein Finding benötigt eine Fundstelle (Datei:Zeile)
   und einen konkreten Angriffspfad (wer kann was Schädliches tun). Ohne
   Beleg wird der Punkt als "Hinweis" (H-xx) markiert, nicht als Finding.
4. **Severity:** hoch / mittel / niedrig. Status: open / fixed / accepted /
   false-positive.
5. **Dokumentation:** Jeder Lauf schreibt/aktualisiert `.security/findings.md`
   (nicht getrackt) und den Stand in diesem Dokument (getrackt).

## Bereiche und Checkliste

| Bereich | Inhalt |
|---------|--------|
| **A** | Authentifizierung / Sessions / Tokens: JWT-Secret (≥32 Zeichen erzwungen), Ablauf (JWT_EXPIRES_IN), Passwort-Hashing (argon2id), Refresh-Token (Hash-Speicherung, Rotation), Rate Limit Login, Setup-Erstinstallation. |
| **B** | Autorisierung: JEDE Route/Handler einzeln (Tabelle weiter unten): Route | Auth nötig | Rollenprüfung | Objektbezug/IDOR. Berechtigungsmatrix (Sync-Resolver) pro Entity/Op. |
| **C** | Input-Validierung und Injection: SQL (drizzle parameterisiert, keine String-Konkatenation mit User-Input), Command (pg_dump/pg_restore/unzip/docker argv-Arrays), Path Traversal (Fotos, DATANORM, Backup-ZIP), Deserialisierung (keine), Zukunftszeitstempel (LWW), LIKE-Wildcards. |
| **D** | Frontend: XSS/Output-Encoding (innerHTML-Sinks, DOMPurify), CSP, lokale Speicherung von Tokens (JWT im localStorage, PBKDF2-Cache, Session-PII), Service Worker. |
| **E** | HTTP-Hardening: CORS (fester Origin, nicht wildcard), CSRF/Cookies (Refresh-Cookie httpOnly/sameSite, COOKIE_SECURE), Security-Header (CSP, X-Frame-Options, X-Content-Type-Options, Referrer-Policy), Rate Limits, Fehlermeldungen (kein Leak interner Details). |
| **F** | Secrets/Config: `.env` nicht getrackt, `.env.example` ohne echte Secrets, Default-Werte (COOKIE_SECURE, GITHUB_TOKEN), Secrets in Logs oder Git-Historie (kein Scanner installiert → Hinweis). |
| **G** | Dateien: Upload/Download (Fotos: servergenerierter Dateiname, MIME-Allowliste; DATANORM: sichererDateiname), Pfade, Typprüfung, Zip-Slip (Restore nutzt system-unzip), `@fastify/static` (fotoStaticRoutes). |
| **H** | Abhängigkeiten: `npm audit --omit=dev` Ergebnisse (Root, Server), transitive Schwachstellen, CI ohne `npm audit`. |
| **I** | Docker/Compose: User (api läuft als Non-Root-User `castel` ohne Docker-Socket; nur der Dienst `updater` mountet den Socket, mit `network_mode: none`, ohne Port, liest aus `request.json` nur eine bereinigte ID), Ports (API nicht standardmäßig exponiert), Volumes, Secrets-Übergabe (ENV), pg_dump/Major-Kopplung zu Postgres. |
| **J** | CI/CD: Workflow-Rechte (contents: read, packages: write), Action-Pins, Script-Injection (keine rohen `${{ }}` in `run:` Blocks, Secrets via ENV), Update-Signal API → `updater` (nur Admin-JWT, Cooldown, Audit-Log; kein eingehender Webhook mehr seit v1.1.57), `Link: next`-Token-Forwarding beim Update-Check. |
| **K** | Logging und personenbezogene Daten: pino-Logs (keine Secrets, Fehlerobjekte ggf. mit Details), PostgreSQL-Log auf Debug-Level (SQL mit Parametern), Audit-Log. |

## Abdeckungstabelle

Erster vollständiger Lauf: geprüft wurde der Stand `42b01858` (2026-11-06).
Der anschließende Fix-Lauf (`326cd4d`, 2026-11-06) hat die als `fixed`
markierten Findings umgesetzt; die Tabelle führt daher beide SHAs.
"offen" zählt Findings mit Status `open`, "angenommen" mit Status `accepted`
(bewusste Design-Entscheidung — braucht ggf. ein Work Package),
"Fehlbefund" mit Status `false-positive`, "behoben" mit Status `fixed`.
Die Details (Fundstelle, Angriffspfad, Empfehlung) stehen ausschließlich in
`.security/findings.md`.

| Bereich | zuletzt geprüft (Commit-SHA) | Datum | offen | behoben | angenommen | Fehlbefund |
|---------|------------------------------|-------|-------|---------|------------|------------|
| A Authentifizierung / Sessions / Tokens | 42b01858 → 326cd4d → 9052d14 → v1.1.93 → v1.1.94 | 2026-12-22 | 0 | 5 | 0 | 0 |
| B Autorisierung (Routen einzeln) | 42b01858 → 326cd4d → 8d77c82 → 9052d14 → v1.1.69 → v1.1.82 → v1.1.83 → v1.1.85 → v1.1.94 → v1.1.95 | 2026-12-22 | 0 | 16 | 4 | 2 |
| C Input-Validierung / Injection | 42b01858 → 326cd4d → v1.1.69 → v1.1.83 → v1.1.84 → v1.1.85 | 2026-12-14 | 0 | 2 | 0 | 0 |
| D Frontend (XSS, CSP, lokale Speicherung) | 42b01858 → 326cd4d → v1.1.82 | 2026-12-11 | 0 | 2 | 3 | 0 |
| E HTTP-Hardening | 42b01858 → 326cd4d → 9052d14 | 2026-12-11 | 0 | 5 | 0 | 0 |
| F Secrets / Config | 42b01858 → 326cd4d → v1.1.82 → v1.1.83 → v1.1.85 | 2026-12-14 | 0 | 0 | 0 | 0 |
| G Dateien (Upload / Download / Pfade) | 42b01858 → 326cd4d → 9052d14 → v1.1.69 → v1.1.82 → v1.1.84 | 2026-12-14 | 0 | 1 | 1 | 0 |
| H Abhängigkeiten | 42b01858 → 326cd4d → 9052d14 → v1.1.82 | 2026-12-11 | 0 | 1 | 1 | 0 |
| I Docker / Compose | 42b01858 → 326cd4d → v1.1.82 | 2026-12-11 | 0 | 0 | 1 | 0 |
| J CI / CD | 42b01858 → 326cd4d → 9052d14 → v1.1.82 | 2026-12-11 | 0 | 3 | 0 | 0 |
| K Logging / personenbezogene Daten | 42b01858 → 326cd4d → v1.1.82 → v1.1.83 → v1.1.85 | 2026-12-14 | 0 | 0 | 1 | 0 |
| **Gesamt** | 42b01858 → 326cd4d → 9052d14 → v1.1.82 | 2026-12-11 | **0** | **35** | **11** | **2** |

Route-recheck 2026-11-26 (`8d77c82`): The settings menu was redesigned — new
routes `/einstungen/account` and `/einstungen/benachrichtigengs` (open to every
signed-in role by design, only per-user settings) and `/einstungen/general`
(gated with `globalEinstung`). The client-side visibility in the menu mirrors
the router gates. No new findings.

Route-recheck 2026-11-27 (v1.1.61, base `6a7583e`): the update module was
reduced to `GET /api/update/check` (admin-only, read-only, GitHub token stays
server-side). `POST /api/update/start`, `POST /api/admin/update/request`,
`POST /api/admin/update/webhook` (token-only, no JWT) and
`GET /api/admin/update/status` are no longer registered; the self-update code
with Docker-socket access is gone. A route test covers 401/403/200 and the
absence of the removed routes. No new findings.

Route-recheck 2026-12-11 (v1.1.63): one-click update. New admin-only routes
`GET /api/admin/update/status` and `POST /api/admin/update/start` (one run at a
time, 2 min cooldown, `audit_log` entry before the request is written). The
API still has no Docker socket: it only writes `request.json` (id + time) into
the `update-signal` volume. The new `updater` service (`docker:29-cli`) is the
only container with the socket; `network_mode: none`, no port, project folder
mounted read-only, reads only a sanitised id from the request and runs a fixed
`pull`/`up -d --no-deps` for api and pwa (db untouched), guarded by a config
check against the running containers. Route tests cover 401/403, offline
updater, lock, cooldown and the request content; a script test covers the
sequence, the config guard and id sanitising. Areas B and I re-checked. No new
findings.

Black-box re-test 2026-12-11 (`9052d14`): second, independent run against the live
deployment with `curl` only — no attacker network inside, no account, no agent key.
Method: fingerprint the chain (edge, TLS, framework), probe every unauthenticated
entrypoint, check header ownership across the three layers, and measure the
availability limits that an anonymous visitor can reach. The stand was then
compared against the sources in the working tree and against
`.security/findings.md` (Lauf 1) so that already known and accepted behaviour is
linked, not recounted. Details (Fundstelle, Angriffspfad, Empfehlung) stehen
exclusively in `.security/findings-pentest-2026-12-11.md`. All findings of this
run were fixed in the same commit (released as v1.1.68); one entry had already been removed upstream by the
one-click-update refactor (the token-only inbound route it refers to is no longer
registered), the rest are operator settings in front of the origin (Cloudflare WAF,
Access, edge-cache rule) and are listed as such.

Route-recheck 2026-12-11 (v1.1.69): server-wide appearance ("Darstellung").
The global setting `erscheinung` is admin-only in the sync resolver
(`ADMIN_ONLY_KEYS`, global slot only) and validated with a strict zod schema
(`#rrggbb` colours, bounded numbers, max. 1000 chars) before the LWW upsert.
New routes: `PUT`/`DELETE /api/branding/bild/:art` (JWT +
`globalEinstellung`, fixed slot allowlist, 512 KB limit checked while
streaming, type taken from magic bytes — PNG/JPEG/WebP only, no SVG — icons
must be PNG with exact edge length, `audit_log` entry) and the public
`GET /api/branding/bild/:art` / `GET /api/branding/manifest.webmanifest`
(no auth on purpose: logos/icons are needed before login; served from the
`branding_bilder` table with the stored content type,
`X-Content-Type-Options: nosniff` and `CSP: default-src 'none'; sandbox`).
The version marker `branding.bilder` is written by the server only and is not
in the push whitelist. Integration tests cover 403, 404, 415 (SVG), icon size
and delete. Areas B, C and G re-checked. No new findings.

Recheck 2026-12-11 (v1.1.82, work plan PRs F, G, J and L): areas B, D, F, G,
H, I, J and K re-checked against the changes since v1.1.69; A unchanged since
the v1.1.68 fixes.
* B: new admin-only routes `POST /api/admin/update/rollback`,
  `GET /api/admin/backup/zustand`, `GET /api/admin/mail`,
  `PUT /api/admin/mail/einstellung` (zod, max. 20 addresses, `audit_log`) and
  `POST /api/admin/mail/test` (30 s cooldown). `POST /api/admin/update/start`
  now takes a backup before it writes the request; start and rollback share
  the guards (updater online, one run at a time, cooldown, audit first). The
  updater reads only a sanitised id, the action and a backup name matching
  `castel-backup-[A-Za-z0-9._-]{1,80}.zip` from `request.json`.
* D: the only `v-html` renders the static icon map (`AppIcon`), the planning
  view still sanitises with DOMPurify. New UI (scanner, sync panel, mail card)
  uses text interpolation only. Token storage unchanged (accepted).
* F/K: S3 and SMTP credentials come only from `.env` (SMTP: changed in v1.1.83, see below); the status routes return
  host, bucket and prefix but never keys or passwords. The server-internal
  keys `backup.extern.letzter`, `backup.letzterDownload`, `mail.*` are excluded
  from snapshot and push like the other internal markers. Mails are plain
  text, the subject is stripped of CR/LF. gitleaks over the full history finds
  only documented placeholders.
* G: the offsite copy signs requests itself (SigV4, endpoint from `.env`
  only, no user input reaches the URL). The restore probe uses temp dirs.
* H: `npm audit --omit=dev` root: 0. Server: moderate advisories in `glob` /
  `minimatch`, pulled in by `archiver` and `@fastify/swagger-ui`; only
  server-defined patterns reach them, so accepted until the next `archiver`
  major. Dependabot no longer proposes npm majors (manual migration).
* I/J: the updater keeps the previous images for a rollback; no new socket,
  port or network. CI got the `secret-scan` job (pinned, checksum verified)
  and the publish jobs wait for it.
No new open findings.

Recheck 2026-12-14 (v1.1.83, SMTP access in the admin UI): areas B, C, F
and K re-checked for the changed files.
* B: new admin-only route `PUT /api/admin/mail/smtp` (`requireAdmin`, zod
  `.strict()`, `audit_log` `mail.smtp` with host, port and whether the
  password changed, never the password). `GET /api/admin/mail` returns the
  SMTP view without the password (`passwortGesetzt` only). Integration test
  covers 403, 400 without echo, and that neither response nor audit entry
  carries the password.
* C: host (hostname/IP literal), port, user, password and sender are checked
  on server and client; CR/LF is rejected in every field, the sender must be
  an address or `Name <address>`. The SMTP host is admin input by design
  (admins are trusted to choose the mail server).
* F: S3 credentials still come only from `.env`. SMTP access now lives in the
  server-internal key `mail.smtp` (in `INTERN_EINSTELLUNGS_KEYS`, never
  synced); the password is encrypted with AES-256-GCM, key derived from
  `JWT_SECRET` via HKDF. A DB dump or backup therefore holds only the
  ciphertext. `.env` `MAIL_*` stays as fallback until the first save.
* K: no new log output with credentials; SMTP errors keep the short
  `fehlerText` form.
No new open findings.

Recheck 2026-12-14 (v1.1.84, resilient restore): area C and G re-checked for
the restore path. The restore now converts the dump to SQL and runs it with
`psql --single-transaction` (argv array, no shell; the schema-emptying prelude
is a constant). Because psql understands meta-commands, the generated script
must start with pg_restore's `\restrict` key (CVE-2025-8714, client >= 16.10);
without it the restore aborts before the database is touched. The safety copy
lives in the per-run temp dir and is only kept in `BACKUP_DIR` if even the
rollback fails. Route, auth and the admin-only gate are unchanged. No new
findings.

Recheck 2026-12-14 (v1.1.85, Office 365 sign-in for mail): areas B, C, F
and K re-checked for the changed files.
* B: no new route. `PUT /api/admin/mail/smtp` (admin, zod `.strict()`)
  accepts `methode`, `tenantId`, `clientId`, `clientSecret`; the audit entry
  `mail.smtp` records method, tenant, client ID and whether the secret
  changed, never the secret. Integration test checks response, stored row
  and audit for the secret.
* C: tenant is a GUID or domain, client ID a GUID, secret without CR/LF
  (max. 512). Both are URL-encoded before use; the token and Graph hosts are
  fixed (`login.microsoftonline.com`, `graph.microsoft.com`), only the
  tenant path segment and the sender mailbox come from admin input.
* F: the client secret is encrypted like the SMTP password (AES-256-GCM,
  HKDF from `JWT_SECRET`) and never returned. The access token lives only in
  process memory and is dropped when the settings change.
* K: Office 365 errors are mapped to fixed German texts with the AADSTS or
  Graph error code; Microsoft's raw response body is not logged or stored.
No new open findings.

Recheck 2026-12-17 (v1.1.93, remember device / silent session renewal):
area A re-checked completely, B for the changed routes.
* A: the refresh token stays a random 32-byte value stored only as SHA-256.
  Lifetime is now `REFRESH_TOKEN_TAGE` (default 180 days, sliding: renewed
  on each refresh); unticking "Angemeldet bleiben" gives a browser-session
  cookie with a 1-day server TTL. Rotation is atomic (conditional UPDATE).
  A rotated token may be replayed once within 2 minutes only while its
  successor is unrevoked, and that successor is revoked in the same step,
  so at most one token of a chain is live. Logout, own password change
  (other devices), admin password reset and deactivation revoke the tokens.
  Expired and long-revoked rows are deleted at login. The cookie stays
  httpOnly, SameSite=Lax, path `/api/auth`; Domain is only set when
  `COOKIE_DOMAIN` matches the request host (otherwise host-only).
* B: `POST /api/auth/refresh` unchanged in reach (cookie only, no JWT);
  `PATCH /api/users/:id` still admin-only. The client retries a request
  once after a successful renewal and never for `/api/auth/login|refresh|logout`.
No new open findings.

## Regeln für Wiederholungsläufe

1. Pro Bereich `git diff --name-only <SHA letzter Lauf>..HEAD` ermitteln; nur
   geänderte Dateien und deren Aufrufer werden neu geprüft. Bereiche ohne Änderung
   werden übersprungen und das vermerkt.
2. Bereiche **A und B werden bei jedem Lauf vollständig geprüft**.
3. Findings mit Status `fixed` werden nur erneut geprüft, wenn sich die Fundstelle
   geändert hat.
4. Jeder Lauf dokumentiert den Stand in dieser Abdeckungstabelle neu (neuer SHA,
   neues Datum, neue offenen/behobenen Zahlen) und aktualisiert
   `.security/findings.md`.
