// Minimum-stock mails against a real Postgres, with a fake SMTP transport.
//
// Covers: immediate mail per event, daily digest of everything not yet
// mailed, the "aus" mode, and that a failing SMTP server neither throws
// into the caller (the booking) nor marks events as delivered.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq, inArray } from 'drizzle-orm'
import { getDb } from '../../db/client.js'
import {
  artikel,
  buchungen,
  einstellungen,
  mindestbestandEreignisse,
  standorte,
} from '../../db/schema.js'
import {
  MAIL_EINSTELLUNG_KEY,
  SmtpMailGateway,
  leseVersandStatus,
  schreibeMailEinstellung,
  sendeSammelmail,
  setzeMailTransport,
  type MailNachricht,
} from '../mail.js'
import { SMTP_KEY, ladeSmtpKonfig, speichereSmtp, vergissSmtpCache } from '../smtp-einstellung.js'

const HAT_DB = process.env['CASTEL_TEST_DB'] === '1' && Boolean(process.env['DATABASE_URL'])

const A = 'mail-test-artikel'
const S = 'mail-test-standort'
const log = { info: () => {}, warn: () => {}, error: () => {} }

let gesendet: MailNachricht[] = []
let kaputt = false
const transport = {
  async sendMail(n: MailNachricht): Promise<unknown> {
    if (kaputt) throw Object.assign(new Error('Connection refused'), { code: 'ECONNREFUSED' })
    gesendet.push(n)
    return {}
  },
}

let zaehler = 0
async function ereignis(): Promise<string> {
  const id = `mail-test-${++zaehler}-${Date.now()}`
  const db = getDb()
  await db.insert(buchungen).values({
    id: `b-${id}`,
    artikelId: A,
    standortId: S,
    typ: 'entnahme',
    menge: -1,
    erstelltAm: new Date(),
    erstelltVon: 'mail-test',
  })
  await db.insert(mindestbestandEreignisse).values({
    id,
    artikelId: A,
    standortId: S,
    ausloeserBuchungId: `b-${id}`,
    bestandDanach: 1,
    mindestbestand: 4,
    defizit: 3,
    erstelltAm: new Date(),
  })
  return id
}

async function versendet(ids: string[]): Promise<boolean[]> {
  const rows = await getDb()
    .select({ id: mindestbestandEreignisse.id, k: mindestbestandEreignisse.konsumiertVonMail })
    .from(mindestbestandEreignisse)
    .where(inArray(mindestbestandEreignisse.id, ids))
  const m = new Map(rows.map((r) => [r.id, r.k]))
  return ids.map((id) => m.get(id) ?? false)
}

async function aufraeumen(): Promise<void> {
  const db = getDb()
  await db.delete(mindestbestandEreignisse).where(eq(mindestbestandEreignisse.artikelId, A))
  await db.delete(buchungen).where(eq(buchungen.artikelId, A))
  await db
    .delete(einstellungen)
    .where(inArray(einstellungen.key, [MAIL_EINSTELLUNG_KEY, 'mail.letzterVersand', SMTP_KEY]))
  vergissSmtpCache()
}

const SMTP = {
  aktiv: true,
  host: 'smtp.example.com',
  port: 587,
  benutzer: 'castel',
  absender: 'Castel <lager@example.com>',
  sammelStunde: 7,
}

describe.skipIf(!HAT_DB)('Mindestbestand-Mail (Integration)', () => {
  beforeAll(async () => {
    const jetzt = new Date()
    const db = getDb()
    await db
      .insert(artikel)
      .values({ id: A, titel: 'Mail-Testartikel', geaendertAm: jetzt, erstelltAm: jetzt })
      .onConflictDoNothing()
    await db
      .insert(standorte)
      .values({ id: S, name: 'Mail-Lager', typ: 'lager', geaendertAm: jetzt, erstelltAm: jetzt })
      .onConflictDoNothing()
    setzeMailTransport(transport)
  })

  beforeEach(async () => {
    await aufraeumen()
    // Older tests may leave unmailed events behind; mark them so the
    // digest only contains this test's events.
    await getDb().update(mindestbestandEreignisse).set({ konsumiertVonMail: true })
    gesendet = []
    kaputt = false
    await speichereSmtp({ ...SMTP, passwort: 'geheim' })
  })

  afterAll(async () => {
    await aufraeumen()
    setzeMailTransport(null)
  })

  it('sofort: eine Mail je Ereignis, danach als versendet markiert', async () => {
    await schreibeMailEinstellung({ modus: 'sofort', empfaenger: ['lager@example.com'] })
    const id = await ereignis()
    await new SmtpMailGateway(log).dispatchMindestbestandEvent({
      id,
      artikelId: A,
      standortId: S,
      ausloeserBuchungId: `b-${id}`,
      bestandDanach: 1,
      mindestbestand: 4,
      defizit: 3,
      erstelltAm: new Date().toISOString(),
    })
    expect(gesendet).toHaveLength(1)
    expect(gesendet[0]?.to).toEqual(['lager@example.com'])
    expect(gesendet[0]?.subject).toContain('Mail-Testartikel')
    expect(gesendet[0]?.text).toContain('Mail-Lager')
    expect(gesendet[0]?.text).toContain('es fehlen 3')
    expect(await versendet([id])).toEqual([true])
  })

  it('taeglich: sofort passiert nichts, die Sammelmail enthaelt alle offenen Ereignisse', async () => {
    await schreibeMailEinstellung({ modus: 'taeglich', empfaenger: ['lager@example.com'] })
    const a = await ereignis()
    const b = await ereignis()
    await new SmtpMailGateway(log).dispatchMindestbestandEvent({
      id: a,
      artikelId: A,
      standortId: S,
      ausloeserBuchungId: `b-${a}`,
      bestandDanach: 1,
      mindestbestand: 4,
      defizit: 3,
      erstelltAm: new Date().toISOString(),
    })
    expect(gesendet).toHaveLength(0)

    expect(await sendeSammelmail(log)).toBe(2)
    expect(gesendet).toHaveLength(1)
    expect(gesendet[0]?.subject).toContain('2 Mindestbestand')
    expect(await versendet([a, b])).toEqual([true, true])
    // Nothing left: a second digest sends nothing.
    expect(await sendeSammelmail(log)).toBe(0)
    expect(gesendet).toHaveLength(1)
  })

  it('aus: keine Mails', async () => {
    await schreibeMailEinstellung({ modus: 'aus', empfaenger: ['lager@example.com'] })
    await ereignis()
    expect(await sendeSammelmail(log)).toBe(0)
    expect(gesendet).toHaveLength(0)
  })

  it('SMTP-Fehler: wirft nicht, Ereignis bleibt offen, Status zeigt den Fehler', async () => {
    await schreibeMailEinstellung({ modus: 'sofort', empfaenger: ['lager@example.com'] })
    const id = await ereignis()
    kaputt = true
    await expect(
      new SmtpMailGateway(log).dispatchMindestbestandEvent({
        id,
        artikelId: A,
        standortId: S,
        ausloeserBuchungId: `b-${id}`,
        bestandDanach: 1,
        mindestbestand: 4,
        defizit: 3,
        erstelltAm: new Date().toISOString(),
      }),
    ).resolves.toBeUndefined()
    expect(await versendet([id])).toEqual([false])
    const status = await leseVersandStatus()
    expect(status?.ok).toBe(false)
    expect(status?.fehler).toContain('ECONNREFUSED')

    // The next digest picks it up once SMTP works again.
    kaputt = false
    await schreibeMailEinstellung({ modus: 'taeglich', empfaenger: ['lager@example.com'] })
    expect(await sendeSammelmail(log)).toBe(1)
    expect(await versendet([id])).toEqual([true])
  })

  it('Absender kommt aus der SMTP-Einstellung der Oberfläche', async () => {
    await schreibeMailEinstellung({ modus: 'sofort', empfaenger: ['lager@example.com'] })
    const id = await ereignis()
    await new SmtpMailGateway(log).dispatchMindestbestandEvent({
      id,
      artikelId: A,
      standortId: S,
      ausloeserBuchungId: `b-${id}`,
      bestandDanach: 1,
      mindestbestand: 4,
      defizit: 3,
      erstelltAm: new Date().toISOString(),
    })
    expect(gesendet[0]?.from).toBe('Castel <lager@example.com>')
  })

  it('SMTP-Einstellung: Passwort verschlüsselt, ohne neues Passwort bleibt es, leer löscht es', async () => {
    const [roh] = await getDb()
      .select({ value: einstellungen.value })
      .from(einstellungen)
      .where(eq(einstellungen.key, SMTP_KEY))
    expect(roh?.value).not.toContain('geheim')
    expect(await ladeSmtpKonfig()).toMatchObject({ quelle: 'ui', passwort: 'geheim' })

    await speichereSmtp({ ...SMTP, host: 'mail.example.org' })
    expect(await ladeSmtpKonfig()).toMatchObject({ host: 'mail.example.org', passwort: 'geheim' })

    await speichereSmtp({ ...SMTP, passwort: '' })
    expect((await ladeSmtpKonfig()).passwort).toBe('')
  })

  it('ohne gespeicherte Einstellung gilt die .env (hier: aus)', async () => {
    await getDb().delete(einstellungen).where(eq(einstellungen.key, SMTP_KEY))
    vergissSmtpCache()
    const k = await ladeSmtpKonfig()
    expect(k.quelle).toBe('env')
  })
})
