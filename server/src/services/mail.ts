// Minimum-stock mails over SMTP.
//
// * SMTP access is an admin setting (services/smtp-einstellung.ts, password
//   encrypted; .env MAIL_* only as fallback). The admin also chooses in
//   the UI WHO gets mails and WHEN (immediately per event, or one daily
//   digest); that choice lives in the server-internal setting
//   `mail.mindestbestand` (never synced to clients).
// * Sending never blocks or fails a booking: the gateway is called fire-
//   and-forget after the push, and every error is caught and logged here.
// * An event counts as delivered once `konsumiert_von_mail` is true; the
//   daily digest picks up everything that is still false, so an event
//   that failed to send immediately is retried in the next digest.

import type { FastifyBaseLogger } from 'fastify'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { getDb } from '../db/client.js'
import { artikel, einstellungen, mindestbestandEreignisse, standorte, users } from '../db/schema.js'
import { config } from '../config/config.js'
import type { MindestbestandEvent, NotificationGateway } from './notification-gateway.js'
import {
  beiSmtpAenderung,
  ladeSmtpKonfig,
  smtpBereit,
  type SmtpKonfig,
} from './smtp-einstellung.js'
import { Office365Fehler, Office365Transport } from './office365.js'

type Log = Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>

export interface MailNachricht {
  from: string
  to: string[]
  subject: string
  text: string
}

/** The part of a nodemailer transport we use (replaceable in tests). */
export interface MailTransport {
  sendMail(n: MailNachricht): Promise<unknown>
}

// ---------- Admin settings ----------

export const MAIL_EINSTELLUNG_KEY = 'mail.mindestbestand'
const STATUS_KEY = 'mail.letzterVersand'
const DIGEST_SLOT_KEY = 'mail.digestSlot'

export const mailEinstellungSchema = z.object({
  /** aus = no mails, sofort = one mail per event, taeglich = daily digest. */
  modus: z.enum(['aus', 'sofort', 'taeglich']),
  /** Empty list = all active admins. */
  empfaenger: z.array(z.string().trim().email().max(254)).max(20),
})
export type MailEinstellung = z.infer<typeof mailEinstellungSchema>

const STANDARD: MailEinstellung = { modus: 'taeglich', empfaenger: [] }

async function leseWert(key: string): Promise<string | null> {
  const rows = await getDb()
    .select({ value: einstellungen.value })
    .from(einstellungen)
    .where(and(eq(einstellungen.key, key), isNull(einstellungen.userId)))
    .limit(1)
  return rows[0]?.value ?? null
}

async function schreibeWert(key: string, value: string): Promise<void> {
  await getDb().execute(sql`
    INSERT INTO einstellungen (key, user_id, value, geaendert_am)
    VALUES (${key}, NULL, ${value}, NOW())
    ON CONFLICT (key) WHERE (user_id IS NULL) DO UPDATE
      SET value = EXCLUDED.value, geaendert_am = EXCLUDED.geaendert_am
  `)
}

export async function leseMailEinstellung(): Promise<MailEinstellung> {
  const raw = await leseWert(MAIL_EINSTELLUNG_KEY)
  if (!raw) return STANDARD
  try {
    const p = mailEinstellungSchema.safeParse(JSON.parse(raw))
    return p.success ? p.data : STANDARD
  } catch {
    return STANDARD
  }
}

export async function schreibeMailEinstellung(e: MailEinstellung): Promise<void> {
  await schreibeWert(MAIL_EINSTELLUNG_KEY, JSON.stringify(mailEinstellungSchema.parse(e)))
}

export interface VersandStatus {
  ok: boolean
  at: string
  art: 'sofort' | 'taeglich' | 'test'
  anzahl?: number
  fehler?: string
}

export async function leseVersandStatus(): Promise<VersandStatus | null> {
  const raw = await leseWert(STATUS_KEY)
  if (!raw) return null
  try {
    return JSON.parse(raw) as VersandStatus
  } catch {
    return null
  }
}

async function merkeStatus(s: VersandStatus, log: Log): Promise<void> {
  await schreibeWert(STATUS_KEY, JSON.stringify(s)).catch((e: unknown) =>
    log.error({ err: e }, '[mail] Status nicht gespeichert'),
  )
}

// ---------- Recipients and content ----------

export async function empfaengerFuer(e: MailEinstellung): Promise<string[]> {
  if (e.empfaenger.length > 0) return e.empfaenger
  const admins = await getDb()
    .select({ email: users.email })
    .from(users)
    .where(and(eq(users.aktiv, true), sql`'admin' = ANY(${users.rollen})`))
  return admins.map((a) => a.email)
}

interface EreignisZeile {
  id: string
  titel: string
  standort: string
  bestandDanach: number
  mindestbestand: number
  defizit: number
  erstelltAm: Date
}

async function ladeEreignisse(where: ReturnType<typeof sql> | undefined): Promise<EreignisZeile[]> {
  return await getDb()
    .select({
      id: mindestbestandEreignisse.id,
      titel: artikel.titel,
      standort: standorte.name,
      bestandDanach: mindestbestandEreignisse.bestandDanach,
      mindestbestand: mindestbestandEreignisse.mindestbestand,
      defizit: mindestbestandEreignisse.defizit,
      erstelltAm: mindestbestandEreignisse.erstelltAm,
    })
    .from(mindestbestandEreignisse)
    .innerJoin(artikel, eq(artikel.id, mindestbestandEreignisse.artikelId))
    .innerJoin(standorte, eq(standorte.id, mindestbestandEreignisse.standortId))
    .where(where)
    .orderBy(mindestbestandEreignisse.erstelltAm)
    .limit(500)
}

function zeitText(d: Date): string {
  return d.toLocaleString('de-DE', { timeZone: process.env['TZ'] || 'Europe/Berlin' })
}

function zeile(e: EreignisZeile): string {
  return (
    `- ${e.titel} (${e.standort}): Bestand ${e.bestandDanach}, ` +
    `Mindestbestand ${e.mindestbestand}, es fehlen ${e.defizit} (${zeitText(e.erstelltAm)})`
  )
}

function link(): string {
  return `${config.CORS_ORIGIN.replace(/\/+$/, '')}/einstellungen/mindestbestand`
}

/** One-line subject: header values must never carry line breaks. */
function betreff(s: string): string {
  return s.replace(/[\r\n]+/g, ' ').slice(0, 200)
}

export function baueSofortMail(e: EreignisZeile): Pick<MailNachricht, 'subject' | 'text'> {
  return {
    subject: betreff(`Castel: Mindestbestand unterschritten – ${e.titel}`),
    text:
      `Ein Artikel ist unter seinen Mindestbestand gefallen:\n\n${zeile(e)}\n\n` +
      `Übersicht: ${link()}\n`,
  }
}

export function baueSammelMail(z: EreignisZeile[]): Pick<MailNachricht, 'subject' | 'text'> {
  return {
    subject: betreff(`Castel: ${z.length} Mindestbestand-Meldung(en)`),
    text:
      `Seit der letzten Zusammenfassung sind diese Artikel unter ihren Mindestbestand gefallen:\n\n` +
      z.map(zeile).join('\n') +
      `\n\nÜbersicht: ${link()}\n`,
  }
}

// ---------- Sending ----------

/** True if mail can be sent (enabled and host set, UI or .env). */
export async function smtpKonfiguriert(): Promise<boolean> {
  return smtpBereit(await ladeSmtpKonfig())
}

let _testTransport: MailTransport | null = null
let _transport: { fuer: SmtpKonfig; t: MailTransport } | null = null

// A saved change in the UI must not keep using the old connection.
beiSmtpAenderung(() => {
  _transport = null
})

/** For tests: replace the transport. null = build from the settings again. */
export function setzeMailTransport(t: MailTransport | null): void {
  _testTransport = t
  _transport = null
}

async function transport(k: SmtpKonfig): Promise<MailTransport> {
  if (_testTransport) return _testTransport
  if (_transport && _transport.fuer === k) return _transport.t
  if (k.methode === 'office365') {
    const t = new Office365Transport({
      tenantId: k.tenantId,
      clientId: k.clientId,
      clientSecret: k.clientSecret,
    })
    _transport = { fuer: k, t }
    return t
  }
  const nodemailer = await import('nodemailer')
  const t = nodemailer.createTransport({
    host: k.host,
    port: k.port,
    // 465 = implicit TLS; other ports upgrade with STARTTLS (required).
    secure: k.port === 465,
    requireTLS: k.port !== 465 && k.port !== 25,
    auth: k.benutzer ? { user: k.benutzer, pass: k.passwort } : undefined,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  }) as unknown as MailTransport
  _transport = { fuer: k, t }
  return t
}

async function sende(an: string[], inhalt: Pick<MailNachricht, 'subject' | 'text'>): Promise<void> {
  const k = await ladeSmtpKonfig()
  if (!smtpBereit(k)) throw new Error('Mailversand ist nicht eingerichtet')
  const t = await transport(k)
  await t.sendMail({ from: k.absender, to: an, ...inhalt })
}

async function markiereVersendet(ids: string[]): Promise<void> {
  if (ids.length === 0) return
  await getDb()
    .update(mindestbestandEreignisse)
    .set({ konsumiertVonMail: true })
    .where(inArray(mindestbestandEreignisse.id, ids))
}

/** Immediate mail for one event (modus "sofort"). Never throws. */
export async function sendeSofort(eventId: string, log: Log): Promise<void> {
  try {
    const e = await leseMailEinstellung()
    if (e.modus !== 'sofort') return
    const an = await empfaengerFuer(e)
    if (an.length === 0) return
    const [z] = await ladeEreignisse(
      and(
        eq(mindestbestandEreignisse.id, eventId),
        eq(mindestbestandEreignisse.konsumiertVonMail, false),
      ),
    )
    if (!z) return
    await sende(an, baueSofortMail(z))
    await markiereVersendet([z.id])
    await merkeStatus({ ok: true, at: new Date().toISOString(), art: 'sofort', anzahl: 1 }, log)
  } catch (err) {
    log.error({ err }, '[mail] Sofort-Mail fehlgeschlagen')
    await merkeStatus(
      { ok: false, at: new Date().toISOString(), art: 'sofort', fehler: fehlerText(err) },
      log,
    )
  }
}

/** Daily digest of all events not mailed yet. Never throws. */
export async function sendeSammelmail(log: Log): Promise<number> {
  try {
    const e = await leseMailEinstellung()
    if (e.modus === 'aus') return 0
    const an = await empfaengerFuer(e)
    if (an.length === 0) return 0
    const z = await ladeEreignisse(eq(mindestbestandEreignisse.konsumiertVonMail, false))
    if (z.length === 0) return 0
    await sende(an, baueSammelMail(z))
    await markiereVersendet(z.map((x) => x.id))
    await merkeStatus(
      { ok: true, at: new Date().toISOString(), art: 'taeglich', anzahl: z.length },
      log,
    )
    return z.length
  } catch (err) {
    log.error({ err }, '[mail] Sammelmail fehlgeschlagen')
    await merkeStatus(
      { ok: false, at: new Date().toISOString(), art: 'taeglich', fehler: fehlerText(err) },
      log,
    )
    return 0
  }
}

/** Test mail from the admin menu. Throws, so the UI can show the reason. */
export async function sendeTestmail(log: Log): Promise<string[]> {
  const an = await empfaengerFuer(await leseMailEinstellung())
  if (an.length === 0) throw new Error('Keine Empfänger: weder eingetragen noch aktive Admins')
  const k = await ladeSmtpKonfig()
  const weg = k.methode === 'office365' ? 'Office 365 (Microsoft Graph)' : k.host
  try {
    await sende(an, {
      subject: 'Castel: Testmail',
      text: `Diese Testmail bestätigt, dass Castel über ${weg} Mails verschicken kann.\n`,
    })
    await merkeStatus({ ok: true, at: new Date().toISOString(), art: 'test' }, log)
    return an
  } catch (err) {
    await merkeStatus(
      { ok: false, at: new Date().toISOString(), art: 'test', fehler: fehlerText(err) },
      log,
    )
    throw new Error(fehlerText(err))
  }
}

/** SMTP errors can echo the login; keep the message short and generic. */
function fehlerText(err: unknown): string {
  // Office 365 errors are already short German texts without secrets.
  if (err instanceof Office365Fehler) return err.message
  const e = err as { code?: unknown; responseCode?: unknown; message?: unknown }
  const teile = [
    typeof e?.code === 'string' ? e.code : null,
    typeof e?.responseCode === 'number' ? String(e.responseCode) : null,
  ].filter(Boolean)
  const msg = typeof e?.message === 'string' ? e.message.split('\n')[0]?.slice(0, 160) : String(err)
  return teile.length > 0 ? `${teile.join(' ')}: ${msg}` : (msg ?? 'unbekannter Fehler')
}

// ---------- Gateway and daily job ----------

export class SmtpMailGateway implements NotificationGateway {
  readonly name = 'smtp'
  constructor(private readonly log: Log) {}

  async dispatchMindestbestandEvent(event: MindestbestandEvent): Promise<void> {
    await sendeSofort(event.id, this.log)
  }
}

/** Claims today's digest slot atomically (same pattern as the backup cron). */
async function beanspruche(slot: string): Promise<boolean> {
  const db = getDb()
  await db.execute(sql`
    INSERT INTO einstellungen (key, user_id, value, geaendert_am)
    VALUES (${DIGEST_SLOT_KEY}, NULL, '', NOW())
    ON CONFLICT (key) WHERE (user_id IS NULL) DO NOTHING
  `)
  const r = await db.execute(sql`
    UPDATE einstellungen SET value = ${slot}, geaendert_am = NOW()
    WHERE key = ${DIGEST_SLOT_KEY} AND user_id IS NULL AND value <> ${slot}
    RETURNING key
  `)
  return (r as unknown as unknown[]).length > 0
}

/** Local date (TZ of the server process) once the digest hour is reached. */
export function digestSlotFuer(now: Date, stunde: number): string | null {
  if (now.getHours() < stunde) return null
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

let _intervall: ReturnType<typeof setInterval> | null = null

/**
 * Runs always: SMTP can be set up later in the UI without a restart. Each
 * tick reads the (cached) settings and does nothing while mail is off.
 */
export function starteMailDigest(log: Log): void {
  if (_intervall) return
  _intervall = setInterval(() => {
    void ladeSmtpKonfig()
      .then(async (k) => {
        if (!smtpBereit(k)) return
        const slot = digestSlotFuer(new Date(), k.sammelStunde)
        if (slot === null) return
        if (await beanspruche(slot)) await sendeSammelmail(log)
      })
      .catch((err: unknown) => log.error({ err }, '[mail] Tagesjob fehlgeschlagen'))
  }, 60_000)
}

export function stoppeMailDigest(): void {
  if (_intervall) clearInterval(_intervall)
  _intervall = null
}
