// User-Verwaltung (nur admin).

import type { FastifyInstance } from 'fastify'
import argon2 from 'argon2'
import { and, eq, isNull, sql, type SQL } from 'drizzle-orm'
import { getDb } from '../db/client.js'
import { apiKeys, refreshTokens, rollen as rollenTabelle, users } from '../db/schema.js'
import { createUserSchema, patchUserSchema } from '../domain/validierung.js'
import { NotFoundError, ValidationError } from '../domain/errors.js'
import { istAdmin, legacyRolle, normalisiereRollen, type Rolle } from '../domain/rollen.js'
import { protokolliere } from '../domain/audit.js'
import { pruefPasswortSteaengkeit } from '../domain/passwort.js'

/**
 * Checks that every role exists and is active. A deactivated role the user
 * already holds may stay. Returns the message for the first problem.
 */
async function rollenFehler(neu: readonly Rolle[], bisher: readonly Rolle[]): Promise<string | null> {
  const zeilen = await getDb()
    .select({ id: rollenTabelle.id, aktiv: rollenTabelle.aktiv })
    .from(rollenTabelle)
  for (const id of neu) {
    if (id === 'admin' || bisher.includes(id)) continue
    const zeile = zeilen.find((z) => z.id === id)
    if (!zeile) return `Die Rolle "${id}" gibt es nicht`
    if (!zeile.aktiv) return `Die Rolle "${id}" ist deaktiviert`
  }
  return null
}

/** true when `user` is the only active admin left. */
async function istLetzterAdmin(user: typeof users.$inferSelect): Promise<boolean> {
  if (!user.aktiv || !istAdmin(normalisiereRollen(user.rollen))) return false
  const aktive = await getDb()
    .select({ rollen: users.rollen })
    .from(users)
    .where(eq(users.aktiv, true))
  return aktive.filter((u) => istAdmin(normalisiereRollen(u.rollen))).length <= 1
}

export async function userRoutes(app: FastifyInstance): Promise<void> {
  // ---------- GET /api/users ----------
  app.get(
    '/api/users',
    { preHandler: app.requireAdmin },
    async (_req, reply) => {
      const db = getDb()
      const rows = await db
        .select({
          id: users.id,
          email: users.email,
          anzeigename: users.anzeigename,
          rolle: users.rolle,
          rollen: users.rollen,
          aktiv: users.aktiv,
          erstelltAm: users.erstelltAm,
          letzterLoginAm: users.letzterLoginAm,
        })
        .from(users)
      return reply.send(
        rows.map((r) => ({
          ...r,
          rollen: normalisiereRollen(r.rollen),
        })),
      )
    },
  )

  // ---------- POST /api/users ----------
  app.post(
    '/api/users',
    { preHandler: app.requireAdmin },
    async (req, reply) => {
      const parsed = createUserSchema.safeParse(req.body)
      if (!parsed.success) {
        return reply.code(400).send({ code: 'VALIDATION', issues: parsed.error.issues })
      }
      const { email, password } = parsed.data
      // The policy lives in one module so the client-side form
      // and the server can never drift apart again.
      const policyFehler = pruefPasswortSteaengkeit(password, email)
      if (policyFehler !== null) {
        return reply.code(400).send({ code: 'PASSWORTPOLICY', message: policyFehler })
      }
      // `rollen` (Stack) hat Vorrang vor dem Legacy-Feld `rolle`.
      const rollen: Rolle[] = normalisiereRollen(parsed.data.rollen ?? parsed.data.rolle)
      const rollenProblem = await rollenFehler(rollen, [])
      if (rollenProblem !== null) {
        return reply.code(400).send({ code: 'ROLLE_UNGUELTIG', message: rollenProblem })
      }
      const normalizedEmail = email.toLowerCase()
      const anzeigename =
        parsed.data.anzeigename?.trim() || normalizedEmail.split('@')[0] || normalizedEmail
      const db = getDb()
      const existing = await db.select().from(users).where(eq(users.email, normalizedEmail)).limit(1)
      if (existing.length > 0) {
        return reply.code(409).send({ code: 'EMAIL_TAKEN', message: 'E-Mail bereits vergeben' })
      }
      const id = crypto.randomUUID()
      const passwordHash = await argon2.hash(password, { type: argon2.argon2id })
      await db.insert(users).values({
        id,
        email: normalizedEmail,
        passwordHash,
        rolle: legacyRolle(rollen),
        rollen,
        aktiv: true,
        erstelltAm: new Date(),
        letzterLoginAm: null,
        mustChangePassword: true,
        anzeigename,
      })
      await protokolliere({
        aktion: 'user.angelegt',
        entitaet: 'user',
        entitaetId: id,
        benutzerId: req.authUser?.sub,
        daten: { rollen },
      })
      return reply.code(201).send({
        id,
        email: normalizedEmail,
        anzeigename,
        rolle: legacyRolle(rollen),
        rollen,
        aktiv: true,
      })
    },
  )

  // ---------- PATCH /api/users/:id ----------
  app.patch<{ Params: { id: string } }>(
    '/api/users/:id',
    { preHandler: app.requireAdmin },
    async (req, reply) => {
      const parsed = patchUserSchema.safeParse(req.body)
      if (!parsed.success) {
        return reply.code(400).send({ code: 'VALIDATION', issues: parsed.error.issues })
      }
      const db = getDb()
      const rows = await db.select().from(users).where(eq(users.id, req.params.id)).limit(1)
      const user = rows[0]
      if (!user) throw new NotFoundError('User', req.params.id)

      const patch: Partial<Omit<typeof users.$inferInsert, 'tokenVersion'>> & {
        tokenVersion?: SQL
      } = {}
      const rollenInput = parsed.data.rollen ?? parsed.data.rolle
      if (rollenInput !== undefined) {
        const rollen = normalisiereRollen(rollenInput)
        const rollenProblem = await rollenFehler(rollen, user.rollen)
        if (rollenProblem !== null) {
          return reply.code(400).send({ code: 'ROLLE_UNGUELTIG', message: rollenProblem })
        }
        patch.rolle = legacyRolle(rollen)
        patch.rollen = rollen
      }
      if (parsed.data.aktiv !== undefined) patch.aktiv = parsed.data.aktiv
      // Self-deactivation is blocked: the admin would lock themselves out
      // (the next request fails with 401 USER_INACTIVE) — the same reasoning
      // as the blocked self-delete below (SEC-021).
      if (parsed.data.aktiv === false && req.authUser?.sub === req.params.id) {
        return reply.code(400).send({
          code: 'SELF_DEACTIVATE',
          message: 'Eigenen User nicht deaktivierbar',
        })
      }
      // Without an active admin nobody could manage the installation any more.
      const verliertAdmin =
        parsed.data.aktiv === false || (patch.rollen !== undefined && !istAdmin(patch.rollen))
      if (verliertAdmin && (await istLetzterAdmin(user))) {
        return reply.code(400).send({
          code: 'LAST_ADMIN',
          message: 'Der letzte aktive Admin muss Admin bleiben',
        })
      }
      if (parsed.data.anzeigename !== undefined) patch.anzeigename = parsed.data.anzeigename
      if (parsed.data.password !== undefined) {
        // The one-time password an admin hands over follows the
        // same policy as every other new password (the PWA generates it with
        // `generiereEinmalpasswort`, which respects MIN_PASSWORT_LAENGE).
        const policyFehler = pruefPasswortSteaengkeit(parsed.data.password, user.email)
        if (policyFehler !== null) {
          return reply.code(400).send({ code: 'PASSWORTPOLICY', message: policyFehler })
        }
        patch.passwordHash = await argon2.hash(parsed.data.password, { type: argon2.argon2id })
        patch.mustChangePassword = true
        patch.tokenVersion = sql`${users.tokenVersion} + 1`
      }
      if (Object.keys(patch).length === 0) {
        throw new ValidationError('body', 'keine Änderungen angegeben')
      }
      await db.update(users).set(patch).where(eq(users.id, req.params.id))
      // Devices stay signed in for months now, so a deactivation or an admin
      // password reset must end every running session of that user.
      if (parsed.data.aktiv === false || parsed.data.password !== undefined) {
        await db
          .update(refreshTokens)
          .set({ revokedAt: new Date() })
          .where(and(eq(refreshTokens.userId, req.params.id), isNull(refreshTokens.revokedAt)))
      }
      // An admin resets a password when the account may be in the wrong hands:
      // keys created with it must not survive.
      if (parsed.data.password !== undefined) {
        await db
          .update(apiKeys)
          .set({ revokedAt: new Date() })
          .where(and(eq(apiKeys.userId, req.params.id), isNull(apiKeys.revokedAt)))
      }
      await protokolliere({
        aktion: 'user.geaendert',
        entitaet: 'user',
        entitaetId: req.params.id,
        benutzerId: req.authUser?.sub,
        daten: {
          ...(patch.rollen ? { rollen: { vorher: user.rollen, nachher: patch.rollen } } : {}),
          ...(patch.aktiv !== undefined ? { aktiv: patch.aktiv } : {}),
          ...(patch.anzeigename !== undefined ? { anzeigename: true } : {}),
          ...(parsed.data.password !== undefined ? { passwortReset: true } : {}),
        },
      })
      return reply.code(204).send()
    },
  )

  // ---------- DELETE /api/users/:id (Hard-Delete) ----------
  app.delete<{ Params: { id: string } }>(
    '/api/users/:id',
    { preHandler: app.requireAdmin },
    async (req, reply) => {
      const db = getDb()
      const rows = await db.select().from(users).where(eq(users.id, req.params.id)).limit(1)
      const user = rows[0]
      if (!user) throw new NotFoundError('User', req.params.id)
      // Self-Delete verhindern
      if (req.authUser?.sub === req.params.id) {
        return reply.code(400).send({ code: 'SELF_DELETE', message: 'Eigenen User nicht löschbar' })
      }
      // Den letzten aktiven Admin nicht löschen
      if (await istLetzterAdmin(user)) {
        return reply
          .code(400)
          .send({ code: 'LAST_ADMIN', message: 'Letzter aktiver Admin nicht löschbar' })
      }
      // FK-Kaskaden: refresh_tokens, api_keys, einstellungen
      // datanorm_importe.benutzer_id -> SET NULL, audit/buchungen behalten die ID
      await db.delete(users).where(eq(users.id, req.params.id))
      await protokolliere({
        aktion: 'user.geloescht',
        entitaet: 'user',
        entitaetId: req.params.id,
        benutzerId: req.authUser?.sub,
        daten: { rollen: user.rollen },
      })
      return reply.code(204).send()
    },
  )
}
