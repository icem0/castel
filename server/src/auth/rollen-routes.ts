// Rollen-Verwaltung: GET/POST/PATCH/DELETE /api/rollen + Berechtigungen-PATCH.
//
// Der Server ist die einzige Quelle der Wahrheit fuer Rollen und
// Berechtigungen (see `domain/rollen.ts` und Migration 0030).
//
// Zugriff: nur Admins.
// Die Rolle `admin` ist geschuetzt: nicht loeschbar, nicht umbenennbar,
// hat immer alle Berechtigungen.

import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { getDb } from '../db/client.js'
import { rollen, rollenBerechtigungen, users } from '../db/schema.js'
import { eq } from 'drizzle-orm'
import {
  ladeRollenMatrix,
  type BerechtigungInfo,
  type RolleMitBerechtigungen,
} from '../domain/rollen.js'
import {
  BERECHTIGUNG_INFO,
  IMMER_BERECHTIGUNGEN,
  KNOWN_PERMISSIONS,
  NUR_ADMIN_BERECHTIGUNGEN,
} from '../domain/rollen.js'
import { protokolliere } from '../domain/audit.js'

const createRolleSchema = z.object({
  id: z.string().min(1).max(64).regex(/^[a-z0-9_-]+$/, 'Nur Kleinbuchstaben, Ziffern, Bindestrich und Unterstrich'),
  name: z.string().min(1).max(100),
  beschreibung: z.string().max(500).optional(),
  berechtigungen: z.array(z.string()).optional(),
})

const patchRolleSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  beschreibung: z.string().max(500).optional(),
  aktiv: z.boolean().optional(),
})

const patchBerechtigungenSchema = z.object({
  berechtigungen: z.array(z.string()),
})

/** Message for the first right that cannot be given to a role, or null. */
function berechtigungFehler(berechtigungen: readonly string[]): string | null {
  for (const b of berechtigungen) {
    if (!KNOWN_PERMISSIONS.includes(b)) return `Unbekannte Berechtigung: ${b}`
    if (NUR_ADMIN_BERECHTIGUNGEN.includes(b)) {
      return `Die Berechtigung "${b}" gibt es nur mit der Rolle Admin`
    }
  }
  return null
}

export async function rollenRoutes(app: FastifyInstance): Promise<void> {
  // ---------- GET /api/rollen ----------
  app.get('/api/rollen', { preHandler: app.requireAuth }, async (_req, reply) => {
    const db = getDb()
    const matrix = await ladeRollenMatrix(db, { auchInaktive: true })

    const rollenListe = Object.values(matrix).map((r: RolleMitBerechtigungen) => ({
      id: r.id,
      titel: r.name,
      beschreibung: r.beschreibung,
      rechte: r.berechtigungen,
      berechtigungen: r.berechtigungen,
      aktiv: r.aktiv,
    }))

    const berechtigungenListe = Object.entries(BERECHTIGUNG_INFO).map(
      ([id, info]: [string, BerechtigungInfo]) => ({
        id,
        titel: info.titel,
        beschreibung: info.beschreibung,
        // The role editor shows these ticked/locked instead of offering them.
        immer: IMMER_BERECHTIGUNGEN.includes(id),
        nurAdmin: NUR_ADMIN_BERECHTIGUNGEN.includes(id),
      }),
    )

    return reply.send({
      version: 1,
      rollen: rollenListe,
      berechtigungen: berechtigungenListe,
    })
  })

  // ---------- POST /api/rollen ----------
  app.post(
    '/api/rollen',
    { preHandler: app.requireAdmin },
    async (req, reply) => {
      const parsed = createRolleSchema.safeParse(req.body)
      if (!parsed.success) {
        return reply.code(400).send({ code: 'VALIDATION', issues: parsed.error.issues })
      }
      const { id, name, beschreibung, berechtigungen } = parsed.data
      const db = getDb()

      // ID darf nicht existieren
      const existing = await db.select({ id: rollen.id }).from(rollen).where(eq(rollen.id, id)).limit(1)
      if (existing.length > 0) {
        return reply.code(409).send({ code: 'ROLLE_EXISTIERT', message: 'Rolle existiert bereits' })
      }

      const berecht = berechtigungen ?? []
      // Alle uebergebenen Berechtigungen muessen bekannt sein
      const problem = berechtigungFehler(berecht)
      if (problem !== null) {
        return reply.code(400).send({ code: 'VALIDATION', message: problem })
      }

      await db.insert(rollen).values({
        id,
        name,
        beschreibung: beschreibung ?? '',
        aktiv: true,
        erstelltAm: new Date(),
      })

      if (berecht.length > 0) {
        await db.insert(rollenBerechtigungen).values(
          berecht.map((b) => ({ rolleId: id, berechtigung: b }))
        )
      }

      await protokolliere({
        aktion: 'rolle.angelegt',
        entitaet: 'rolle',
        entitaetId: id,
        benutzerId: req.authUser?.sub,
        daten: { berechtigungen: berecht },
      })
      return reply.code(201).send({ id, name, beschreibung: beschreibung ?? '', berechtigungen: berecht })
    },
  )

  // ---------- PATCH /api/rollen/:id ----------
  app.patch<{ Params: { id: string } }>(
    '/api/rollen/:id',
    { preHandler: app.requireAdmin },
    async (req, reply) => {
      const parsed = patchRolleSchema.safeParse(req.body)
      if (!parsed.success) {
        return reply.code(400).send({ code: 'VALIDATION', issues: parsed.error.issues })
      }
      const { id } = req.params
      const { name, beschreibung, aktiv } = parsed.data
      const db = getDb()

      // admin-rolle ist nicht umbenennbar/deaktivierbar
      if (id === 'admin') {
        if (name !== undefined || aktiv === false) {
          return reply.code(403).send({
            code: 'ROLLE_GESCHUETZT',
            message: 'Die Admin-Rolle kann nicht umbenannt oder deaktiviert werden',
          })
        }
      }

      // `user` is the implicit base role of everyone: switching it off would
      // silently take the basic rights away from all users.
      if (id === 'user' && aktiv === false) {
        return reply.code(403).send({
          code: 'ROLLE_GESCHUETZT',
          message: 'Die Rolle User ist die Basis aller Benutzer und bleibt aktiv',
        })
      }

      const rolle = await db.select().from(rollen).where(eq(rollen.id, id)).limit(1)
      if (rolle.length === 0) {
        return reply.code(404).send({ code: 'ROLLE_NICHT_GEFUNDEN', message: 'Rolle nicht gefunden' })
      }

      const update: Record<string, unknown> = {}
      if (name !== undefined) update.name = name
      if (beschreibung !== undefined) update.beschreibung = beschreibung
      if (aktiv !== undefined) update.aktiv = aktiv

      if (Object.keys(update).length > 0) {
        await db.update(rollen).set(update).where(eq(rollen.id, id))
      }
      await protokolliere({
        aktion: 'rolle.geaendert',
        entitaet: 'rolle',
        entitaetId: id,
        benutzerId: req.authUser?.sub,
        daten: update,
      })

      return reply.code(204).send()
    },
  )

  // ---------- DELETE /api/rollen/:id ----------
  app.delete<{ Params: { id: string } }>(
    '/api/rollen/:id',
    { preHandler: app.requireAdmin },
    async (req, reply) => {
      const { id } = req.params
      const db = getDb()

      // admin-rolle ist nicht loeschbar
      if (id === 'admin') {
        return reply.code(403).send({
          code: 'ROLLE_GESCHUETZT',
          message: 'Die Admin-Rolle kann nicht geloescht werden',
        })
      }
      if (id === 'user') {
        return reply.code(403).send({
          code: 'ROLLE_GESCHUETZT',
          message: 'Die Rolle User ist die Basis aller Benutzer und bleibt bestehen',
        })
      }

      // Pruefen ob noch Benutzer diese Rolle bekleiden — eine Rolle, die
      // noch zugewiesen ist, darf nicht geloescht werden (die Nutzer
      // behaelten sonst dangling Rollen-Referenzen und verlieren ihre
      // Rechte) (SEC-020).
      const userZeilen = await db.select({ rollen: users.rollen }).from(users)
      const inUse = userZeilen.some((u) => (u.rollen ?? []).includes(id))
      if (inUse) {
        return reply.code(409).send({
          code: 'ROLLE_IN_USE',
          message: 'Die Rolle ist noch Benutzern zugewiesen',
        })
      }

      await db.delete(rollen).where(eq(rollen.id, id))
      await protokolliere({
        aktion: 'rolle.geloescht',
        entitaet: 'rolle',
        entitaetId: id,
        benutzerId: req.authUser?.sub,
      })
      return reply.code(204).send()
    },
  )

  // ---------- PATCH /api/rollen/:id/berechtigungen ----------
  app.patch<{ Params: { id: string } }>(
    '/api/rollen/:id/berechtigungen',
    { preHandler: app.requireAdmin },
    async (req, reply) => {
      const parsed = patchBerechtigungenSchema.safeParse(req.body)
      if (!parsed.success) {
        return reply.code(400).send({ code: 'VALIDATION', issues: parsed.error.issues })
      }
      const { id } = req.params
      const { berechtigungen } = parsed.data
      const db = getDb()

      // admin-rolle behaelt immer alle Berechtigungen
      if (id === 'admin') {
        return reply.code(403).send({
          code: 'ROLLE_GESCHUETZT',
          message: 'Die Admin-Rolle hat immer alle Berechtigungen',
        })
      }

      const rolle = await db.select().from(rollen).where(eq(rollen.id, id)).limit(1)
      if (rolle.length === 0) {
        return reply.code(404).send({ code: 'ROLLE_NICHT_GEFUNDEN', message: 'Rolle nicht gefunden' })
      }

      // Alle uebergebenen Berechtigungen muessen bekannt sein
      const problem = berechtigungFehler(berechtigungen)
      if (problem !== null) {
        return reply.code(400).send({ code: 'VALIDATION', message: problem })
      }

      // Bestehende loeschen, neue einsetzen
      await db.transaction(async (tx) => {
        await tx.delete(rollenBerechtigungen).where(eq(rollenBerechtigungen.rolleId, id))
        if (berechtigungen.length > 0) {
          await tx
            .insert(rollenBerechtigungen)
            .values([...new Set(berechtigungen)].map((b) => ({ rolleId: id, berechtigung: b })))
        }
      })

      await protokolliere({
        aktion: 'rolle.rechte',
        entitaet: 'rolle',
        entitaetId: id,
        benutzerId: req.authUser?.sub,
        daten: { berechtigungen },
      })
      return reply.code(204).send()
    },
  )
}
