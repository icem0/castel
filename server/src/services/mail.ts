// Minimum-stock mails over SMTP.
//
// * SMTP access comes only from .env (MAIL_SMTP_*). The admin chooses in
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

export function smtpKonfiguriert(c: typeof config = config): boolean {
  return c.MAIL_ENABLED && c.MAIL_SMTP_HOST !== ''
}

let _transport: MailTransport | null = null

/** For tests: replace the transport. null = build from config again. */
export function setzeMailTransport(t: MailTransport | null): void {
  _transport = t
}

async function transport(): Promise<MailTransport> {
  if (_transport) return _transport
  const nodemailer = await import('nodemailer')
  _transport = nodemailer.createTransport({
    host: config.MAIL_SMTP_HOST,
    port: config.MAIL_SMTP_PORT,
    // 465 = implicit TLS; other ports upgrade with STARTTLS (required).
    secure: config.MAIL_SMTP_PORT === 465,
    requireTLS: config.MAIL_SMTP_PORT !== 465 && config.MAIL_SMTP_PORT !== 25,
    auth: config.MAIL_SMTP_USER
      ? { user: config.MAIL_SMTP_USER, pass: config.MAIL_SMTP_PASS }
      : undefined,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  }) as unknown as MailTransport
  return _transport
}

async function sende(an: string[], inhalt: Pick<MailNachricht, 'subject' | 'text'>): Promise<void> {
  const t = await transport()
  await t.sendMail({ from: config.MAIL_FROM, to: an, ...inhalt })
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
  try {
    await sende(an, {
      subject: 'Castel: Testmail',
      text: `Diese Testmail bestätigt, dass Castel über ${config.MAIL_SMTP_HOST} Mails verschicken kann.\n`,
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

export function starteMailDigest(log: Log): void {
  if (_intervall || !smtpKonfiguriert()) return
  _intervall = setInterval(() => {
    const slot = digestSlotFuer(new Date(), config.MAIL_DAILY_DIGEST_HOUR)
    if (slot === null) return
    void beanspruche(slot)
      .then(async (meins) => {
        if (meins) await sendeSammelmail(log)
      })
      .catch((err: unknown) => log.error({ err }, '[mail] Tagesjob fehlgeschlagen'))
  }, 60_000)
}

export function stoppeMailDigest(): void {
  if (_intervall) clearInterval(_intervall)
  _intervall = null
}
