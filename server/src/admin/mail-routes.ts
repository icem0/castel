// Admin routes for minimum-stock mails (services/mail.ts).
//
//   GET  /api/admin/mail             -> SMTP status (no secrets), setting, last send
//   PUT  /api/admin/mail/einstellung -> recipients and mode (aus/sofort/taeglich)
//   POST /api/admin/mail/test        -> test mail to the recipients
//
// SMTP host, login and sender come only from .env; this API can neither
// read nor change them.

import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { getDb } from '../db/client.js'
import { auditLog } from '../db/schema.js'
import { config } from '../config/config.js'
import {
  empfaengerFuer,
  leseMailEinstellung,
  leseVersandStatus,
  mailEinstellungSchema,
  schreibeMailEinstellung,
  sendeTestmail,
  smtpKonfiguriert,
} from '../services/mail.js'

const TEST_COOLDOWN_MS = 30_000

export async function mailRoutes(app: FastifyInstance): Promise<void> {
  let letzterTest = 0

  app.get('/api/admin/mail', { preHandler: app.requireAdmin }, async (_req, reply) => {
    const einstellung = await leseMailEinstellung()
    return reply.send({
      smtp: {
        konfiguriert: smtpKonfiguriert(),
        host: config.MAIL_SMTP_HOST || null,
        port: config.MAIL_SMTP_PORT,
        absender: config.MAIL_FROM,
        sammelStunde: config.MAIL_DAILY_DIGEST_HOUR,
      },
      einstellung,
      // Effective recipients (empty setting = all active admins).
      empfaenger: await empfaengerFuer(einstellung),
      letzterVersand: await leseVersandStatus(),
    })
  })

  app.put('/api/admin/mail/einstellung', { preHandler: app.requireAdmin }, async (req, reply) => {
    const parsed = mailEinstellungSchema.safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ code: 'VALIDATION', issues: parsed.error.issues })
    }
    await schreibeMailEinstellung(parsed.data)
    await getDb()
      .insert(auditLog)
      .values({
        id: randomUUID(),
        aktion: 'mail.einstellung',
        entitaet: 'einstellung',
        entitaetId: 'mail.mindestbestand',
        benutzerId: req.authUser?.sub ?? null,
        daten: { modus: parsed.data.modus, empfaenger: parsed.data.empfaenger.length },
        zeit: new Date(),
      })
    return reply.send(await leseMailEinstellung())
  })

  app.post('/api/admin/mail/test', { preHandler: app.requireAdmin }, async (req, reply) => {
    if (!smtpKonfiguriert()) {
      return reply
        .code(409)
        .send({ code: 'MAIL_AUS', message: 'MAIL_ENABLED/MAIL_SMTP_HOST fehlen in der .env' })
    }
    const jetzt = Date.now()
    if (jetzt - letzterTest < TEST_COOLDOWN_MS) {
      return reply.code(429).send({ code: 'RATE_LIMITED', message: 'Bitte 30 Sekunden warten' })
    }
    letzterTest = jetzt
    try {
      const an = await sendeTestmail(req.log)
      return reply.send({ ok: true, an })
    } catch (e) {
      return reply
        .code(502)
        .send({ code: 'MAIL_FEHLER', message: e instanceof Error ? e.message : String(e) })
    }
  })
}
