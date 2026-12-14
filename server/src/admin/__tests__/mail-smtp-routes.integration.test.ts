// Admin routes for the SMTP settings against a real Postgres: only admins,
// the password never leaves the server (not in responses, not in the
// audit log), invalid input is rejected without echoing it.
//
// Requires DATABASE_URL pointing at a migrated test database (CASTEL_TEST_DB=1).

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { desc, eq } from 'drizzle-orm'
import { getDb } from '../../db/client.js'
import { auditLog, einstellungen } from '../../db/schema.js'
import { mailRoutes } from '../mail-routes.js'
import { SMTP_KEY, vergissSmtpCache } from '../../services/smtp-einstellung.js'

const HAT_DB = process.env['CASTEL_TEST_DB'] === '1' && Boolean(process.env['DATABASE_URL'])
const PASSWORT = 'Sehr-Geheimes-Smtp-Passwort'

let app: FastifyInstance

async function aufraeumen(): Promise<void> {
  await getDb().delete(einstellungen).where(eq(einstellungen.key, SMTP_KEY))
  vergissSmtpCache()
}

const eingabe = {
  aktiv: true,
  host: 'smtp.example.com',
  port: 587,
  benutzer: 'castel',
  passwort: PASSWORT,
  absender: 'lager@example.com',
  sammelStunde: 6,
}

describe.skipIf(!HAT_DB)('SMTP-Einstellung (Routen)', () => {
  beforeAll(async () => {
    await aufraeumen()
    app = Fastify({ logger: { level: 'error' } })
    await app.register(async (instance) => {
      instance.decorateRequest('authUser', null)
      // Stub: admin only with the test header.
      instance.decorate('requireAdmin', async (req, reply) => {
        if (req.headers['x-test-admin'] !== '1') await reply.code(403).send({ code: 'FORBIDDEN' })
      })
      await mailRoutes(instance)
    })
    await app.ready()
  })

  afterAll(async () => {
    await aufraeumen()
    await app.close()
  })

  it('ohne Admin: 403', async () => {
    const r = await app.inject({ method: 'PUT', url: '/api/admin/mail/smtp', payload: eingabe })
    expect(r.statusCode).toBe(403)
    const g = await app.inject({ method: 'GET', url: '/api/admin/mail' })
    expect(g.statusCode).toBe(403)
  })

  it('ungültige Eingabe: 400 ohne die Werte zurückzugeben', async () => {
    const r = await app.inject({
      method: 'PUT',
      url: '/api/admin/mail/smtp',
      headers: { 'x-test-admin': '1' },
      payload: { ...eingabe, host: 'smtp.example.com\r\nX' },
    })
    expect(r.statusCode).toBe(400)
    expect(r.body).not.toContain(PASSWORT)
  })

  it('speichern: Antwort, GET und Audit-Log ohne Passwort', async () => {
    const r = await app.inject({
      method: 'PUT',
      url: '/api/admin/mail/smtp',
      headers: { 'x-test-admin': '1' },
      payload: eingabe,
    })
    expect(r.statusCode).toBe(200)
    expect(r.body).not.toContain(PASSWORT)
    expect(r.json()).toMatchObject({
      quelle: 'ui',
      konfiguriert: true,
      host: 'smtp.example.com',
      passwortGesetzt: true,
      sammelStunde: 6,
    })

    const g = await app.inject({
      method: 'GET',
      url: '/api/admin/mail',
      headers: { 'x-test-admin': '1' },
    })
    expect(g.statusCode).toBe(200)
    expect(g.body).not.toContain(PASSWORT)
    expect(g.json().smtp).toMatchObject({ quelle: 'ui', passwortGesetzt: true })

    const [audit] = await getDb()
      .select()
      .from(auditLog)
      .where(eq(auditLog.aktion, 'mail.smtp'))
      .orderBy(desc(auditLog.zeit))
      .limit(1)
    expect(JSON.stringify(audit?.daten)).not.toContain(PASSWORT)
    expect(audit?.daten).toMatchObject({ passwortGeaendert: true })
  })

  it('Office 365: Secret weder in Antwort noch im Audit-Log, Passwort bleibt erhalten', async () => {
    const SECRET = 'Client~Secret.Sehr-Geheim'
    const r = await app.inject({
      method: 'PUT',
      url: '/api/admin/mail/smtp',
      headers: { 'x-test-admin': '1' },
      payload: {
        ...eingabe,
        passwort: undefined,
        methode: 'office365',
        tenantId: 'contoso.onmicrosoft.com',
        clientId: '11111111-2222-3333-4444-555555555555',
        clientSecret: SECRET,
      },
    })
    expect(r.statusCode).toBe(200)
    expect(r.body).not.toContain(SECRET)
    expect(r.json()).toMatchObject({
      methode: 'office365',
      konfiguriert: true,
      clientSecretGesetzt: true,
      passwortGesetzt: true,
    })
    const [row] = await getDb().select().from(einstellungen).where(eq(einstellungen.key, SMTP_KEY))
    expect(row?.value).not.toContain(SECRET)

    const [audit] = await getDb()
      .select()
      .from(auditLog)
      .where(eq(auditLog.aktion, 'mail.smtp'))
      .orderBy(desc(auditLog.zeit))
      .limit(1)
    expect(JSON.stringify(audit?.daten)).not.toContain(SECRET)
    expect(audit?.daten).toMatchObject({ methode: 'office365', clientSecretGeaendert: true })
  })
})
