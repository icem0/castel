// SMTP access for outgoing mail, set by an admin in the UI.
//
// * Stored server-wide in the internal setting `mail.smtp` (never synced to
//   clients, see sync/einstellungen-intern.ts).
// * The SMTP password is encrypted with AES-256-GCM. The key is derived from
//   JWT_SECRET via HKDF, so no extra variable is needed. If JWT_SECRET
//   changes, the stored password can no longer be read; the admin sees that
//   and enters it again.
// * The API never returns the password, only whether one is set.
// * As long as nothing is saved in the UI, the old MAIL_* values from .env
//   apply (fallback for existing installations).
// * Method `office365` sends through Microsoft Graph (services/office365.ts)
//   with an Entra ID app (client credentials). Its client secret is encrypted
//   the same way and never returned either. Host/port/login stay stored, so
//   switching back to SMTP keeps them.

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { getDb } from '../db/client.js'
import { einstellungen } from '../db/schema.js'
import { config } from '../config/config.js'

export const SMTP_KEY = 'mail.smtp'

/** smtp = plain SMTP login, office365 = Microsoft Graph with OAuth2. */
export const MAIL_METHODEN = ['smtp', 'office365'] as const
export type MailMethode = (typeof MAIL_METHODEN)[number]

export interface SmtpKonfig {
  /** ui = saved by an admin, env = fallback from .env */
  quelle: 'ui' | 'env'
  aktiv: boolean
  methode: MailMethode
  host: string
  port: number
  benutzer: string
  /** Plain password, server-internal only. Never send it to a client. */
  passwort: string
  absender: string
  sammelStunde: number
  /** A password is stored but cannot be decrypted (JWT_SECRET changed). */
  passwortUnlesbar: boolean
  /** Office 365: directory (tenant) ID or verified domain. */
  tenantId: string
  /** Office 365: application (client) ID of the Entra ID app. */
  clientId: string
  /** Plain client secret, server-internal only. Never send it to a client. */
  clientSecret: string
  /** A client secret is stored but cannot be decrypted (JWT_SECRET changed). */
  clientSecretUnlesbar: boolean
}

// ---------- Validation ----------

const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$|^\[[0-9A-Fa-f:.]+\]$/
const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/
const NAME_ADRESSE_RE = /^([^<>\r\n"]{1,100}) <([^\s@<>]+@[^\s@<>]+\.[^\s@<>]+)>$/
const GUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
// Tenant: GUID or a verified domain such as contoso.onmicrosoft.com.
const DOMAIN_RE = /^(?=.{1,253}$)([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/

export function tenantGueltig(s: string): boolean {
  return GUID_RE.test(s) || DOMAIN_RE.test(s)
}

export function clientIdGueltig(s: string): boolean {
  return GUID_RE.test(s)
}

/** Splits `Name <addr>` or `addr` into display name and address. */
export function zerlegeAbsender(s: string): { name: string | null; adresse: string } {
  const m = NAME_ADRESSE_RE.exec(s.trim())
  if (m) return { name: (m[1] ?? '').trim() || null, adresse: m[2] ?? '' }
  return { name: null, adresse: s.trim() }
}

export function absenderGueltig(s: string): boolean {
  if (s.length > 254 || /[\r\n]/.test(s)) return false
  return EMAIL_RE.test(s) || NAME_ADRESSE_RE.test(s)
}

export const smtpEingabeSchema = z
  .object({
    aktiv: z.boolean(),
    /** Optional for older clients; missing = smtp. */
    methode: z.enum(MAIL_METHODEN).default('smtp'),
    host: z.string().trim().max(253),
    port: z.number().int().min(1).max(65535),
    benutzer: z
      .string()
      .trim()
      .max(254)
      .regex(/^[^\r\n]*$/),
    /** undefined = keep the stored password, '' = remove it. */
    passwort: z
      .string()
      .max(512)
      .regex(/^[^\r\n]*$/)
      .optional(),
    absender: z.string().trim().max(254),
    sammelStunde: z.number().int().min(0).max(23),
    tenantId: z.string().trim().max(253).default(''),
    clientId: z.string().trim().max(36).default(''),
    /** undefined = keep the stored secret, '' = remove it. */
    clientSecret: z
      .string()
      .max(512)
      .regex(/^[^\r\n]*$/)
      .optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.host !== '' && !HOST_RE.test(v.host)) {
      ctx.addIssue({ code: 'custom', path: ['host'], message: 'Ungültiger Hostname' })
    }
    if (v.aktiv && v.methode === 'smtp' && v.host === '') {
      ctx.addIssue({ code: 'custom', path: ['host'], message: 'Host fehlt' })
    }
    if (v.tenantId !== '' && !tenantGueltig(v.tenantId)) {
      ctx.addIssue({ code: 'custom', path: ['tenantId'], message: 'Ungültige Tenant-ID' })
    }
    if (v.clientId !== '' && !clientIdGueltig(v.clientId)) {
      ctx.addIssue({ code: 'custom', path: ['clientId'], message: 'Ungültige Client-ID' })
    }
    if (v.aktiv && v.methode === 'office365') {
      if (v.tenantId === '') {
        ctx.addIssue({ code: 'custom', path: ['tenantId'], message: 'Tenant-ID fehlt' })
      }
      if (v.clientId === '') {
        ctx.addIssue({ code: 'custom', path: ['clientId'], message: 'Client-ID fehlt' })
      }
    }
    if (!absenderGueltig(v.absender)) {
      ctx.addIssue({ code: 'custom', path: ['absender'], message: 'Ungültiger Absender' })
    }
  })
export type SmtpEingabe = z.infer<typeof smtpEingabeSchema>

const gespeichertSchema = z.object({
  aktiv: z.boolean(),
  host: z.string(),
  port: z.number().int(),
  benutzer: z.string(),
  passwort: z.string().nullable(),
  absender: z.string(),
  sammelStunde: z.number().int().min(0).max(23),
  // Added with Office 365; rows saved before default to SMTP.
  methode: z.enum(MAIL_METHODEN).default('smtp'),
  tenantId: z.string().default(''),
  clientId: z.string().default(''),
  clientSecret: z.string().nullable().default(null),
})
type Gespeichert = z.infer<typeof gespeichertSchema>

// ---------- Encryption ----------

function schluessel(secret: string): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, 'castel', 'smtp-passwort', 32))
}

/** Encrypts to `v1.<iv>.<tag>.<ciphertext>` (base64url). */
export function verschluessele(klartext: string, secret: string = config.JWT_SECRET): string {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', schluessel(secret), iv)
  const ct = Buffer.concat([c.update(klartext, 'utf8'), c.final()])
  const tag = c.getAuthTag()
  return ['v1', iv, tag, ct]
    .map((x) => (typeof x === 'string' ? x : x.toString('base64url')))
    .join('.')
}

/** Returns null if the value cannot be decrypted (wrong key, tampered). */
export function entschluessele(wert: string, secret: string = config.JWT_SECRET): string | null {
  const teile = wert.split('.')
  if (teile.length !== 4 || teile[0] !== 'v1') return null
  try {
    const [, iv, tag, ct] = teile.map((t) => Buffer.from(t, 'base64url'))
    const d = createDecipheriv('aes-256-gcm', schluessel(secret), iv as Buffer)
    d.setAuthTag(tag as Buffer)
    return Buffer.concat([d.update(ct as Buffer), d.final()]).toString('utf8')
  } catch {
    return null
  }
}

// ---------- Load and save ----------

export function ausEnv(c: typeof config = config): SmtpKonfig {
  return {
    quelle: 'env',
    aktiv: c.MAIL_ENABLED,
    methode: 'smtp',
    host: c.MAIL_SMTP_HOST,
    port: c.MAIL_SMTP_PORT,
    benutzer: c.MAIL_SMTP_USER,
    passwort: c.MAIL_SMTP_PASS,
    absender: c.MAIL_FROM,
    sammelStunde: c.MAIL_DAILY_DIGEST_HOUR,
    passwortUnlesbar: false,
    tenantId: '',
    clientId: '',
    clientSecret: '',
    clientSecretUnlesbar: false,
  }
}

export function ausGespeichert(
  g: z.input<typeof gespeichertSchema>,
  secret: string = config.JWT_SECRET,
): SmtpKonfig {
  const v = gespeichertSchema.parse(g)
  const passwort = v.passwort === null ? '' : entschluessele(v.passwort, secret)
  const clientSecret = v.clientSecret === null ? '' : entschluessele(v.clientSecret, secret)
  return {
    quelle: 'ui',
    aktiv: v.aktiv,
    methode: v.methode,
    host: v.host,
    port: v.port,
    benutzer: v.benutzer,
    passwort: passwort ?? '',
    absender: v.absender,
    sammelStunde: v.sammelStunde,
    passwortUnlesbar: passwort === null,
    tenantId: v.tenantId,
    clientId: v.clientId,
    clientSecret: clientSecret ?? '',
    clientSecretUnlesbar: clientSecret === null,
  }
}

const CACHE_MS = 30_000
let _cache: { wert: SmtpKonfig; bis: number } | null = null
const _beobachter = new Set<() => void>()

/** Called after every save, e.g. to rebuild the SMTP transport. */
export function beiSmtpAenderung(fn: () => void): void {
  _beobachter.add(fn)
}

export function vergissSmtpCache(): void {
  _cache = null
  for (const fn of _beobachter) fn()
}

async function leseRoh(): Promise<string | null> {
  const rows = await getDb()
    .select({ value: einstellungen.value })
    .from(einstellungen)
    .where(and(eq(einstellungen.key, SMTP_KEY), isNull(einstellungen.userId)))
    .limit(1)
  return rows[0]?.value ?? null
}

/** Effective SMTP settings: UI if saved, otherwise .env. */
export async function ladeSmtpKonfig(): Promise<SmtpKonfig> {
  if (_cache && _cache.bis > Date.now()) return _cache.wert
  let wert = ausEnv()
  const raw = await leseRoh()
  if (raw) {
    try {
      const p = gespeichertSchema.safeParse(JSON.parse(raw))
      if (p.success) wert = ausGespeichert(p.data)
    } catch {
      // Broken row: keep the .env fallback.
    }
  }
  _cache = { wert, bis: Date.now() + CACHE_MS }
  return wert
}

/** True if everything the chosen method needs is present. */
export function smtpBereit(k: SmtpKonfig): boolean {
  if (!k.aktiv) return false
  if (k.methode === 'office365') {
    return k.tenantId !== '' && k.clientId !== '' && k.clientSecret !== '' && k.absender !== ''
  }
  return k.host !== ''
}

/**
 * Saves the admin's input. Without a new password the currently effective
 * one is kept (also the one from .env on the first save), so switching
 * from .env to the UI does not lose it.
 */
export async function speichereSmtp(
  e: z.input<typeof smtpEingabeSchema>,
): Promise<{ passwortGeaendert: boolean; clientSecretGeaendert: boolean }> {
  const v = smtpEingabeSchema.parse(e)
  const alt = await ladeSmtpKonfig()
  const geheim = (neu: string | undefined, bisher: string): string | null => {
    if (neu === undefined) return bisher !== '' ? verschluessele(bisher) : null
    return neu === '' ? null : verschluessele(neu)
  }
  const g: Gespeichert = {
    aktiv: v.aktiv,
    methode: v.methode,
    host: v.host,
    port: v.port,
    benutzer: v.benutzer,
    passwort: geheim(v.passwort, alt.passwort),
    absender: v.absender,
    sammelStunde: v.sammelStunde,
    tenantId: v.tenantId,
    clientId: v.clientId,
    clientSecret: geheim(v.clientSecret, alt.clientSecret),
  }
  await getDb().execute(sql`
    INSERT INTO einstellungen (key, user_id, value, geaendert_am)
    VALUES (${SMTP_KEY}, NULL, ${JSON.stringify(g)}, NOW())
    ON CONFLICT (key) WHERE (user_id IS NULL) DO UPDATE
      SET value = EXCLUDED.value, geaendert_am = EXCLUDED.geaendert_am
  `)
  vergissSmtpCache()
  return {
    passwortGeaendert: v.passwort !== undefined,
    clientSecretGeaendert: v.clientSecret !== undefined,
  }
}

/** Public view for the admin UI: everything except password and secret. */
export function oeffentlich(k: SmtpKonfig) {
  return {
    quelle: k.quelle,
    aktiv: k.aktiv,
    methode: k.methode,
    konfiguriert: smtpBereit(k),
    host: k.host || null,
    port: k.port,
    benutzer: k.benutzer,
    absender: k.absender,
    sammelStunde: k.sammelStunde,
    passwortGesetzt: k.passwort !== '',
    passwortUnlesbar: k.passwortUnlesbar,
    tenantId: k.tenantId,
    clientId: k.clientId,
    clientSecretGesetzt: k.clientSecret !== '',
    clientSecretUnlesbar: k.clientSecretUnlesbar,
  }
}
