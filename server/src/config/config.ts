// Zentrale, getypte Konfiguration aus Umgebungsvariablen.
// Wird einmal beim Modul-Import geladen und gegen die .env-Datei geprüft.

import 'dotenv/config'
import { z } from 'zod'
import { isLanOrigin, normaliseOrigin } from './origin.js'

const schema = z.object({
  // Postgres
  DATABASE_URL: z.string().url(),
  /** Abort a single SQL statement instead of blocking a sync request forever. */
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
  /** Abort connections that leave a transaction idle (prevents lock pile-ups). */
  DB_IDLE_TX_TIMEOUT_MS: z.coerce.number().int().positive().default(60000),

  // HTTP
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  /** Hard limit for slow/half-open client connections (sync uploads included). */
  HTTP_CONNECTION_TIMEOUT_MS: z.coerce.number().int().positive().default(65000),

  // Auth
  JWT_SECRET: z.string().min(32, 'JWT_SECRET muss mindestens 32 Zeichen haben'),
  JWT_EXPIRES_IN: z.string().default('12h'),
  // How long a device stays signed in without use ("remember device").
  // Every refresh renews the window, so a device in regular use never has to
  // sign in again; only after this many days of inactivity.
  REFRESH_TOKEN_TAGE: z.coerce.number().int().min(1).max(400).default(180),

  // Version / Update
  GIT_COMMIT: z.string().default('unknown'),
  // Repo für den Versions-Check. Default = das eigene Repo, damit der
  // Update-Endpunkt ohne Zusatzkonfiguration funktioniert.
  GITHUB_REPO: z.string().default('icem0/castel'),
  GITHUB_BRANCH: z.string().default('main'),
  GITHUB_TOKEN: z.string().default(''),
  // Shared volume with the updater service (scripts/castel-updater.sh).
  UPDATE_SIGNAL_DIR: z.string().default('/var/lib/castel/update'),
  COOKIE_SECURE: z
    .union([z.literal('true'), z.literal('false')])
    .transform((v) => v === 'true')
    // zod 4: `.default()` takes the output type; `.prefault()` keeps the
    // old meaning (default input, then parsed and transformed).
    .prefault('false'),
  COOKIE_DOMAIN: z.string().default('localhost'),

  // CORS
  // A bare domain ("castel.example.com") is accepted and normalised to
  // https:// - see normaliseOrigin - so a typo in the .env never turns into
  // a hard config error the operator cannot read.
  CORS_ORIGIN: z
    .string()
    .default('http://localhost:5173')
    .transform((v) => normaliseOrigin(v) || 'http://localhost:5173'),

  // Fotos
  FOTOS_DIR: z.string().default('/var/lib/castel/fotos'),
  FOTOS_MAX_BYTES: z.coerce.number().int().positive().default(524288),
  FOTOS_MAX_PER_ARTIKEL: z.coerce.number().int().positive().default(5),

  // Backups
  BACKUP_DIR: z.string().default('/var/lib/castel/backups'),
  BACKUP_SYNC_QUIET_MS: z.coerce.number().int().positive().default(8000),
  BACKUP_SYNC_TIMEOUT_MS: z.coerce.number().int().positive().default(120000),
  // Hartes Limit fuer ein hochgeladenes Backup-ZIP (Restore aus einer
  // heruntergeladenen Datei). Das Limit muss KLEINER oder GLEICH dem
  // nginx-Limit sein (client_max_body_size 512m in nginx-pwa.conf) —
  // sonst blockt nginx mit 413, bevor die API die Datei sieht.
  BACKUP_MAX_FILE_BYTES: z.coerce.number().int().positive().default(524288000),

  // Optional offsite copy to an S3-compatible bucket (backup-extern.ts).
  // All four of endpoint, bucket and key pair must be set, otherwise the
  // offsite copy stays off. Only from .env, never from the database.
  BACKUP_S3_ENDPOINT: z.string().url().optional().or(z.literal('').transform(() => undefined)),
  BACKUP_S3_BUCKET: z.string().optional(),
  BACKUP_S3_REGION: z.string().default('us-east-1'),
  BACKUP_S3_ACCESS_KEY_ID: z.string().optional(),
  BACKUP_S3_SECRET_ACCESS_KEY: z.string().optional(),
  BACKUP_S3_PREFIX: z.string().default('castel/'),
  BACKUP_S3_KEEP: z.coerce.number().int().min(1).max(365).default(14),

  // Rate-Limit
  //
  // Login ist der nur der anonymous Entry-Point, deshalb zwei independent
  // Buckets: ein `RATE_LIMIT_LOGIN_MAX` pro Client-IP
  // (stops a mass-lockout against the whole installation) AND a
  // `RATE_LIMIT_LOGIN_ACCOUNT_MAX` pro Email/Account (stops a targeted
  // brute force without ever locking the other users out). The old single
  // global counter keyed on `req.ip` shared one bucket between every user of
  // the installation, so 5 requests/minute locked out everyone.
  RATE_LIMIT_LOGIN_MAX: z.coerce.number().int().positive().default(5),
  RATE_LIMIT_LOGIN_WINDOW: z.string().default('1 minute'),
  RATE_LIMIT_LOGIN_ACCOUNT_MAX: z.coerce.number().int().positive().default(5),
  RATE_LIMIT_LOGIN_ACCOUNT_WINDOW: z.string().default('15 minutes'),
  // Sync-Routes sind authenticated, but a valid JWT must not allow unbounded
  // device rows or snapshot pulling. One worker tick costs
  // about 6 requests, so 120/min per signed-in user leaves real use untouched.
  RATE_LIMIT_SYNC_MAX: z.coerce.number().int().positive().default(120),
  RATE_LIMIT_SYNC_WINDOW: z.string().default('1 minute'),

  // Agenten-Zugriff (API-Keys + MCP).
  // API_KEYS_ENABLED=false deaktiviert sowohl die Key-Verwaltung als auch
  // die API-Key-Authentifizierung; die PWA/JWT-Nutzung bleibt unberuehrt.
  API_KEYS_ENABLED: z
    .string()
    .default('true')
    .transform((v) => v.toLowerCase() === 'true' || v === '1'),
  API_KEY_MAX_PER_USER: z.coerce.number().int().positive().default(10),
  RATE_LIMIT_API_MAX: z.coerce.number().int().positive().default(120),
  RATE_LIMIT_API_WINDOW: z.string().default('1 minute'),

  // MCP-Server (in-process im API-Container).
  // Der Pfad liegt bewusst unter /api/*, damit der bestehende nginx-Proxy
  // im PWA-Container ihn ohne zusaetzliche location-Regel erreicht.
  MCP_ENABLED: z
    .string()
    .default('true')
    .transform((v) => v.toLowerCase() === 'true' || v === '1'),
  MCP_PATH: z.string().default('/api/mcp'),

  // OpenAPI/Swagger-UI unter /api/docs. Oeffentlich lesbar (keine Daten),
  // kann bei Bedarf abgeschaltet werden.
  //
  // the default is flipped to OFF. A public spec is the road
  // map for every later attack (routes, schemas, rate-limit headers, error
  // codes) and this is an internal warehouse app. Set
  // API_DOCS_ENABLED=true in the .env when the agent API has to stay
  // self-describing for external agents.
  API_DOCS_ENABLED: z
    .string()
    .default('false')
    .transform((v) => v.toLowerCase() === 'true' || v === '1'),

  // DATANORM-Import (Lieferantenkataloge).
  // Die Dateien werden serverseitig aufbewahrt und geparst; die PWA fragt
  // den Katalog anschliessend on-demand per /api/datanorm/artikel ab.
  // Hinweis: DATANORM-Dateien sind kein offener Standard und koennen
  // sehr gross sein (real 1 MB bis mehrere GB). Deshalb streamen wir,
  // puffern nicht komplett im RAM und haben ein hartes Size-Limit.
  DATANORM_DIR: z.string().default('/var/lib/castel/datanorm'),
  // Temporaerer Arbeitsbereich fuer Pass-1-Zwischenspeicher (Disk-Spill
  // bei sehr grossen Dateien). Default: Betriebssystem-Temp (os.tmpdir()).
  DATANORM_TMP_DIR: z.string().default(''),
  // Hartes Limit fuer eine einzelne hochgeladene Datei (Default 500 MB).
  DATANORM_MAX_FILE_BYTES: z.coerce.number().int().positive().default(524288000),
  // Ab dieser Record-Zahl wird statt Batch-Upsert der COPY-Pfad
  // (Staging-Tabelle + INSERT ... SELECT ... ON CONFLICT) genutzt.
  DATANORM_COPY_THRESHOLD: z.coerce.number().int().positive().default(30000),
  // In-Memory-Budget fuer Pass 1. Darueber hinaus werden die
  // Zwischen-Records als JSONL-Chunks auf Platte geschrieben.
  DATANORM_DISK_SPILL_BYTES: z.coerce.number().int().positive().default(209715200),
  // True = Parser bricht bei der ersten strukturellen Auffaelligkeit ab.
  // Default false (tolerant): nur harte Strukturfehler (kein Encoding,
  // keine A-Saetze) brechen ab, alles andere landet im Import-Report.
  DATANORM_STRICT_MODE: z
    .string()
    .default('false')
    .transform((v) => {
      const n = v.toLowerCase()
      return n === 'true' || n === '1' || n === 'yes' || n === 'on'
    }),
  // Obergrenzen fuer gemeldete Parserfehler: Anteil bzw. absolute Zahl
  // fehlerhafter Zeilen, ab der ein Import als "degraded" markiert wird.
  DATANORM_MAX_FEHLER_PROZENT: z.coerce.number().min(0).max(100).default(25),
  DATANORM_MAX_FEHLER_ABSOLUT: z.coerce.number().int().positive().default(100000),
  // Aufbewahrung der hochgeladenen Originaldateien: Der jeweils JUENGSTE
  // Eintrag pro Lieferant bleibt immer erhalten, aeltere werden nach
  // diesem Wert in Tagen geloescht. Die Import-Reports selbst werden
  // nicht aufgeraeumt (Audit-Spur bleibt vollstaendig).
  DATANORM_CLEANUP_TAGE: z.coerce.number().int().positive().default(730),

  // Legacy fallback for SMTP access. Since v1.1.83 admins set it in the UI
  // (services/smtp-einstellung.ts); these values apply only while nothing is
  // saved there.
  MAIL_ENABLED: z
    .string()
    .default('false')
    .transform((v) => v.toLowerCase() === 'true' || v === '1' || v.toLowerCase() === 'yes'),
  MAIL_SMTP_HOST: z.string().default(''),
  MAIL_SMTP_PORT: z.coerce.number().int().positive().default(587),
  MAIL_SMTP_USER: z.string().default(''),
  MAIL_SMTP_PASS: z.string().default(''),
  MAIL_FROM: z.string().default('castel@example.com'),
  MAIL_DAILY_DIGEST_HOUR: z.coerce.number().int().min(0).max(23).default(7),
})

const parsed = schema.safeParse(process.env)

if (!parsed.success) {
  // eslint-disable-next-line no-console
  console.error('Ungültige Umgebungsvariablen:')
  for (const issue of parsed.error.issues) {
    // eslint-disable-next-line no-console
    console.error(`  ${issue.path.join('.')}: ${issue.message}`)
  }
  process.exit(1)
}

export const config = { ...parsed.data }
export type AppConfig = typeof config

// Contradicting .env combinations are warned about but never fatal: a running
// stack must not be shut down because of a config typo.
const rawOrigin = String(process.env['CORS_ORIGIN'] ?? '').trim()
if (rawOrigin !== '' && !/^https?:\/\//i.test(rawOrigin)) {
  // eslint-disable-next-line no-console
  console.warn(
    `castel-config: CORS_ORIGIN "${rawOrigin}" has no scheme -> normalised to ` +
      `${config.CORS_ORIGIN}. Set the full origin in the .env.`,
  )
}
if (config.COOKIE_SECURE && String(config.CORS_ORIGIN).startsWith('http://') && !isLanOrigin(config.CORS_ORIGIN)) {
  // A Secure-Cookie over a plain http origin is dropped by every browser, so
  // the login silently breaks on the next visit.
  // eslint-disable-next-line no-console
  console.warn(
    `castel-config: COOKIE_SECURE=true but CORS_ORIGIN=${config.CORS_ORIGIN} is plain http - ` +
      'the browser will not send the cookie. Either use https:// or COOKIE_SECURE=false.',
  )
}
