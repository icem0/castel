// Auth-Routes: /login, /refresh, /logout, /me.

import type { FastifyInstance } from 'fastify'
import argon2 from 'argon2'
import { and, eq, isNull, lt, ne, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { getDb } from '../db/client.js'
import { users } from '../db/schema.js'
import { loginSchema } from '../domain/validierung.js'
import {
  generateRefreshToken,
  hashRefreshToken,
  setRefreshCookie,
  clearRefreshCookie,
  readRefreshCookie,
  refreshTtlMs,
  type JwtPayload,
} from './jwt.js'
import { refreshTokens } from '../db/schema.js'
import { passwortLengthSchema, pruefPasswortSteaengkeit } from '../domain/passwort.js'
import { ladeAktivenUserByEmail } from './middleware.js'
import { loginRateLimit } from './rate-limit.js'
import {
  berechtigungenFuer,
  legacyRolle,
  normalisiereRollen,
  type Rolle,
} from '../domain/rollen.js'

/**
 * How long a rotated refresh token may still be used once more. Covers a
 * refresh response that never reached the device (mobile network drop):
 * without it the device would hold a dead cookie and the user would have to
 * sign in again.
 */
export const ROTATION_KULANZ_MS = 2 * 60 * 1000

export async function authRoutes(app: FastifyInstance): Promise<void> {
  // Login-Rate-Limit Prehandler (siehe rate-limit.ts)
  const loginLimiter = loginRateLimit(app)

  // ---------- POST /api/auth/login ----------
  app.post(
    '/api/auth/login',
    { preHandler: loginLimiter },
    async (req, reply) => {
    const parsed = loginSchema.safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({
        code: 'VALIDATION',
        issues: parsed.error.issues,
      })
    }
    const { email, password } = parsed.data
    const geraetMerken = parsed.data.geraetMerken !== false

    const user = await ladeAktivenUserByEmail(email)
    if (!user) {
      // Unspezifische Antwort: gleiche Antwortzeit durch künstliche Verzögerung
      await argon2.hash('decoy-password-for-timing-attack-mitigation')
      return reply.code(401).send({
        code: 'INVALID_CREDENTIALS',
        message: 'E-Mail oder Passwort ist falsch',
      })
    }

    const ok = await argon2.verify(user.passwordHash, password)
    if (!ok) {
      return reply.code(401).send({
        code: 'INVALID_CREDENTIALS',
        message: 'E-Mail oder Passwort ist falsch',
      })
    }

    const rollen = normalisiereRollen(user.rollen)
    const tokens = await issueTokenPair(app, user.id, user.email, rollen, req.headers['user-agent'], geraetMerken, user.tokenVersion)
    setRefreshCookie(req, reply, tokens.refreshPlain, geraetMerken)

    // Letzter Login speichern
    const db = getDb()
      await db.update(users).set({ letzterLoginAm: new Date() }).where(eq(users.id, user.id))
      await raeumeRefreshTokensAuf()

      return reply.send({
        token: tokens.jwt,
        user: {
          id: user.id,
          email: user.email,
          anzeigename: user.anzeigename,
          rolle: user.rolle,
          rollen,
          berechtigungen: await berechtigungenFuer(rollen),
          mustChangePassword: user.mustChangePassword,
        },
      })
  },
  )

  // ---------- POST /api/auth/refresh ----------
  app.post('/api/auth/refresh', async (req, reply) => {
    const refreshPlain = readRefreshCookie(req)
    if (!refreshPlain) {
      return reply.code(401).send({ code: 'NO_REFRESH', message: 'kein Refresh-Cookie' })
    }
    const tokenHash = hashRefreshToken(refreshPlain)

    const db = getDb()
    const rows = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, tokenHash))
      .limit(1)
    const row = rows[0]
    const ungueltig = () => {
      clearRefreshCookie(req, reply)
      return reply.code(401).send({ code: 'REFRESH_INVALID', message: 'Refresh-Token ungültig' })
    }
    if (!row || row.ablaufAm.getTime() < Date.now()) return ungueltig()

    // Rotation: revoke the presented token and point it to its successor.
    // The conditional UPDATE makes the rotation atomic — of two concurrent
    // requests with the same cookie only one wins.
    const neueId = crypto.randomUUID()
    const jetzt = new Date()
    if (row.revokedAt === null) {
      const gewonnen = await db
        .update(refreshTokens)
        .set({ revokedAt: jetzt, ersetztDurch: neueId })
        .where(and(eq(refreshTokens.id, row.id), isNull(refreshTokens.revokedAt)))
        .returning({ id: refreshTokens.id })
      if (gewonnen.length === 0 && !(await kulanzErlaubt(row.id, neueId))) return ungueltig()
    } else if (!(await kulanzErlaubt(row.id, neueId))) {
      return ungueltig()
    }

    const userRows = await db.select().from(users).where(eq(users.id, row.userId)).limit(1)
    const user = userRows[0]
    if (!user || !user.aktiv) {
      clearRefreshCookie(req, reply)
      return reply.code(401).send({ code: 'USER_INACTIVE', message: 'User ist deaktiviert' })
    }

    const rollen = normalisiereRollen(user.rollen)
    const tokens = await issueTokenPair(
      app,
      user.id,
      user.email,
      rollen,
      req.headers['user-agent'],
      row.geraetMerken,
      user.tokenVersion,
      neueId,
    )
    setRefreshCookie(req, reply, tokens.refreshPlain, row.geraetMerken)
    return reply.send({ token: tokens.jwt })
  })

  // ---------- POST /api/auth/logout ----------
  app.post('/api/auth/logout', async (req, reply) => {
    const refreshPlain = readRefreshCookie(req)
    if (refreshPlain) {
      const tokenHash = hashRefreshToken(refreshPlain)
      const db = getDb()
      await db
        .update(refreshTokens)
        .set({ revokedAt: new Date() })
        .where(eq(refreshTokens.tokenHash, tokenHash))
    }
    clearRefreshCookie(req, reply)
    return reply.code(204).send()
  })

  // ---------- GET /api/auth/me ----------
  app.get(
    '/api/auth/me',
    { preHandler: app.requireAuth },
    async (req, reply) => {
      const u = req.authUser
      if (!u) return reply.code(401).send({ code: 'UNAUTHORIZED' })
      const db = getDb()
      const rows = await db.select().from(users).where(eq(users.id, u.sub)).limit(1)
      const user = rows[0]
      if (!user) return reply.code(404).send({ code: 'NOT_FOUND' })
      const rollen = normalisiereRollen(user.rollen)
      return reply.send({
        id: user.id,
        email: user.email,
        anzeigename: user.anzeigename,
        rolle: user.rolle,
        rollen,
        berechtigungen: await berechtigungenFuer(rollen),
        mustChangePassword: user.mustChangePassword,
      })
    },
  )

  // ---------- POST /api/auth/change-password ----------
  const changePwSchema = z.object({
    // altes PW ist optional: beim erzwungenen PW-Wechsel nach Admin-Reset
    // schickt der Client einen leeren String (der User hat das Initial-PW
    // bereits fuer den Login benutzt und soll es nicht erneut eintippen).
    // Ob es dann tatsaechlich uebersprungen wird, entscheidet der
    // mustChangePassword-Flag in der Handler-Logik unten.
    oldPassword: z.string(),
    newPassword: passwortLengthSchema,
  })
  app.post<{ Body: z.infer<typeof changePwSchema> }>(
    '/api/auth/change-password',
    { preHandler: app.requireAuth },
    async (req, reply) => {
      const parsed = changePwSchema.safeParse(req.body)
      if (!parsed.success) {
        return reply.code(400).send({ code: 'VALIDATION', issues: parsed.error.issues })
      }
      const u = req.authUser
      if (!u) return reply.code(401).send({ code: 'UNAUTHORIZED' })
      const db = getDb()
      const rows = await db.select().from(users).where(eq(users.id, u.sub)).limit(1)
      const user = rows[0]
      if (!user) return reply.code(404).send({ code: 'NOT_FOUND' })

      // Beim erzwungenen PW-Wechsel (Admin-Reset) hat der User gerade das
      // temporäre Initial-PW benutzt, um sich anzumelden — er soll es jetzt
      // durch ein selbst gewähltes ersetzen, ohne es erneut eintippen zu
      // müssen. In dem Fall entfällt die Verifikation des alten PWs.
      if (!user.mustChangePassword) {
        const ok = await argon2.verify(user.passwordHash, parsed.data.oldPassword)
        if (!ok) {
          return reply.code(401).send({ code: 'INVALID_CREDENTIALS', message: 'Altes Passwort falsch' })
        }
      }
      // A new password has to pass the same policy everywhere,
      // so an exhausted user cannot keep the old weak one by "changing" it to
      // `passwort123`.
      const policyFehler = pruefPasswortSteaengkeit(parsed.data.newPassword, user.email)
      if (policyFehler !== null) {
        return reply.code(400).send({ code: 'PASSWORTPOLICY', message: policyFehler })
      }
      const newHash = await argon2.hash(parsed.data.newPassword)
      const [aktualisiert] = await db
        .update(users)
        .set({
          passwordHash: newHash,
          mustChangePassword: false,
          tokenVersion: sql`${users.tokenVersion} + 1`,
        })
        .where(eq(users.id, u.sub))
        .returning({ tokenVersion: users.tokenVersion })
      // Sign out every other device of this user: a password change is the
      // user's way to end sessions on a lost or shared device. The device
      // that changes the password stays signed in.
      const eigenesCookie = readRefreshCookie(req)
      const eigenerHash = eigenesCookie ? hashRefreshToken(eigenesCookie) : null
      await db
        .update(refreshTokens)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(refreshTokens.userId, u.sub),
            isNull(refreshTokens.revokedAt),
            eigenerHash ? ne(refreshTokens.tokenHash, eigenerHash) : undefined,
          ),
        )
      // The JWT of this request just became invalid as well — hand out a new
      // one so the device stays signed in even without a refresh cookie.
      const token = await signiereJwt(
        app,
        user.id,
        user.email,
        normalisiereRollen(user.rollen),
        aktualisiert?.tokenVersion ?? user.tokenVersion + 1,
      )
      return reply.send({ token })
    },
  )
}

// ---------- Helfer ----------

interface TokenPair {
  jwt: string
  refreshPlain: string
}

async function signiereJwt(
  app: FastifyInstance,
  userId: string,
  email: string,
  rollen: Rolle[],
  tokenVersion: number,
): Promise<string> {
  const payload: JwtPayload = {
    sub: userId,
    email,
    rolle: legacyRolle(rollen),
    rollen,
    berechtigungen: await berechtigungenFuer(rollen),
    tv: tokenVersion,
  }
  return app.jwt.sign(payload)
}

async function issueTokenPair(
  app: FastifyInstance,
  userId: string,
  email: string,
  rollen: Rolle[],
  userAgent: string | undefined,
  geraetMerken: boolean,
  tokenVersion: number,
  id: string = crypto.randomUUID(),
): Promise<TokenPair> {
  const db = getDb()
  const jwt = await signiereJwt(app, userId, email, rollen, tokenVersion)
  const refreshPlain = generateRefreshToken()
  const tokenHash = hashRefreshToken(refreshPlain)

  await db.insert(refreshTokens).values({
    id,
    userId,
    tokenHash,
    erstelltAm: new Date(),
    ablaufAm: new Date(Date.now() + refreshTtlMs(geraetMerken)),
    userAgent: userAgent ?? null,
    geraetMerken,
  })

  return { jwt, refreshPlain }
}

/**
 * Grace for an already rotated token: allowed only shortly after the
 * rotation and only while its successor is still valid. The successor is
 * revoked in the same step, so the chain stays one live token long. Logout,
 * a password change or an admin action revoke the successor too, which ends
 * the grace immediately.
 */
async function kulanzErlaubt(tokenId: string, neueId: string): Promise<boolean> {
  const db = getDb()
  const rows = await db.select().from(refreshTokens).where(eq(refreshTokens.id, tokenId)).limit(1)
  const alt = rows[0]
  if (!alt?.revokedAt || !alt.ersetztDurch) return false
  if (Date.now() - alt.revokedAt.getTime() > ROTATION_KULANZ_MS) return false
  const widerrufen = await db
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(refreshTokens.id, alt.ersetztDurch), isNull(refreshTokens.revokedAt)))
    .returning({ id: refreshTokens.id })
  if (widerrufen.length === 0) return false
  // The token about to be issued is the new successor.
  await db.update(refreshTokens).set({ ersetztDurch: neueId }).where(eq(refreshTokens.id, tokenId))
  return true
}

/** Deletes expired tokens and tokens revoked more than a week ago. */
async function raeumeRefreshTokensAuf(): Promise<void> {
  const db = getDb()
  const jetzt = Date.now()
  await db
    .delete(refreshTokens)
    .where(
      or(
        lt(refreshTokens.ablaufAm, new Date(jetzt)),
        lt(refreshTokens.revokedAt, new Date(jetzt - 7 * 24 * 60 * 60 * 1000)),
      ),
    )
}
