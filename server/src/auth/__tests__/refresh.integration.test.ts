// Session renewal against a real Postgres: login with/without "remember
// device", sliding rotation, grace period for a lost refresh response,
// logout, password change and admin actions revoking sessions.
//
// Requires DATABASE_URL pointing at a migrated test database (CASTEL_TEST_DB=1).

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// Many logins of one account in a row — lift the per-account login limit.
vi.hoisted(() => {
  process.env['RATE_LIMIT_LOGIN_ACCOUNT_MAX'] = '1000'
  process.env['RATE_LIMIT_LOGIN_MAX'] = '1000'
})
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify'
import fastifyCookie from '@fastify/cookie'
import argon2 from 'argon2'
import { eq } from 'drizzle-orm'
import { getDb } from '../../db/client.js'
import { refreshTokens, users } from '../../db/schema.js'
import { registerJwt, REFRESH_COOKIE, REFRESH_TTL_MS, hashRefreshToken } from '../jwt.js'
import { registerAuthDecorators } from '../middleware.js'
import { registerRateLimit } from '../rate-limit.js'
import { authRoutes } from '../routes.js'
import { userRoutes } from '../../users/routes.js'

const HAT_DB = process.env['CASTEL_TEST_DB'] === '1' && Boolean(process.env['DATABASE_URL'])
const EMAIL = 'refresh-test@example.com'
const PASSWORT = 'Lager-Passwort-2026!'
let userId = ''
let app: FastifyInstance

function cookieAus(r: LightMyRequestResponse): { wert: string; maxAge?: number } | null {
  const c = r.cookies.find((k) => k.name === REFRESH_COOKIE)
  if (!c || !c.value) return null
  return { wert: c.value, maxAge: c.maxAge }
}

async function login(geraetMerken?: boolean): Promise<{ token: string; cookie: string; maxAge?: number }> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: EMAIL, password: PASSWORT, ...(geraetMerken === undefined ? {} : { geraetMerken }) },
  })
  expect(r.statusCode).toBe(200)
  const c = cookieAus(r)
  expect(c).not.toBeNull()
  return { token: r.json<{ token: string }>().token, cookie: c!.wert, maxAge: c!.maxAge }
}

function refresh(cookie: string) {
  return app.inject({ method: 'POST', url: '/api/auth/refresh', cookies: { [REFRESH_COOKIE]: cookie } })
}

async function ichStatus(token: string): Promise<number> {
  const r = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { authorization: `Bearer ${token}` },
  })
  return r.statusCode
}

async function zeile(cookie: string) {
  const rows = await getDb()
    .select()
    .from(refreshTokens)
    .where(eq(refreshTokens.tokenHash, hashRefreshToken(cookie)))
  return rows[0]
}

describe.skipIf(!HAT_DB)('Refresh-Token / Gerät merken', () => {
  beforeAll(async () => {
    const db = getDb()
    await db.delete(users).where(eq(users.email, EMAIL))
    userId = crypto.randomUUID()
    await db.insert(users).values({
      id: userId,
      email: EMAIL,
      passwordHash: await argon2.hash(PASSWORT),
      rolle: 'admin',
      rollen: ['admin'],
      aktiv: true,
      anzeigename: 'Refresh Test',
      erstelltAm: new Date(),
    })
    app = Fastify({ logger: { level: 'error' } })
    await app.register(fastifyCookie)
    await registerRateLimit(app)
    await registerJwt(app)
    registerAuthDecorators(app)
    await app.register(async (i) => {
      await authRoutes(i)
    })
    await app.register(async (i) => {
      await userRoutes(i)
    })
    await app.ready()
  })

  afterAll(async () => {
    await getDb().delete(users).where(eq(users.email, EMAIL))
    await app?.close()
  })

  it('Login merkt das Gerät standardmäßig: dauerhaftes Cookie, lange Laufzeit', async () => {
    const { cookie, maxAge } = await login()
    expect(maxAge).toBe(REFRESH_TTL_MS / 1000)
    const row = await zeile(cookie)
    expect(row?.geraetMerken).toBe(true)
    expect(row!.ablaufAm.getTime() - Date.now()).toBeGreaterThan(REFRESH_TTL_MS - 60_000)
  })

  it('ohne „Angemeldet bleiben“: Sitzungs-Cookie, kurze Laufzeit, bleibt bei Rotation', async () => {
    const { cookie, maxAge } = await login(false)
    expect(maxAge).toBeUndefined()
    const r = await refresh(cookie)
    expect(r.statusCode).toBe(200)
    const neu = cookieAus(r)!
    expect(neu.maxAge).toBeUndefined()
    const row = await zeile(neu.wert)
    expect(row?.geraetMerken).toBe(false)
    expect(row!.ablaufAm.getTime() - Date.now()).toBeLessThanOrEqual(24 * 60 * 60 * 1000)
  })

  it('Refresh rotiert und verlängert (Sliding), neues JWT funktioniert', async () => {
    const { cookie } = await login()
    const r = await refresh(cookie)
    expect(r.statusCode).toBe(200)
    const neu = cookieAus(r)!
    expect(neu.wert).not.toBe(cookie)
    expect(neu.maxAge).toBe(REFRESH_TTL_MS / 1000)
    const token = r.json<{ token: string }>().token
    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(me.statusCode).toBe(200)
    const alt = await zeile(cookie)
    expect(alt?.revokedAt).not.toBeNull()
    expect(alt?.ersetztDurch).toBe((await zeile(neu.wert))?.id)
  })

  it('verlorene Antwort: altes Cookie gilt kurz noch einmal, der Nachfolger wird widerrufen', async () => {
    const { cookie } = await login()
    const erste = await refresh(cookie)
    const verloren = cookieAus(erste)!.wert
    // Device never got `verloren` and retries with the old cookie.
    const zweite = await refresh(cookie)
    expect(zweite.statusCode).toBe(200)
    expect((await zeile(verloren))?.revokedAt).not.toBeNull()
    // The newest cookie keeps working.
    expect((await refresh(cookieAus(zweite)!.wert)).statusCode).toBe(200)
  })

  it('nach Ablauf der Kulanz ist das alte Cookie ungültig', async () => {
    const { cookie } = await login()
    await refresh(cookie)
    await getDb()
      .update(refreshTokens)
      .set({ revokedAt: new Date(Date.now() - 10 * 60 * 1000) })
      .where(eq(refreshTokens.tokenHash, hashRefreshToken(cookie)))
    const r = await refresh(cookie)
    expect(r.statusCode).toBe(401)
    expect(r.json()).toMatchObject({ code: 'REFRESH_INVALID' })
  })

  it('Logout beendet die Sitzung, auch die Kulanz', async () => {
    const { cookie } = await login()
    const r = await refresh(cookie)
    const aktuell = cookieAus(r)!.wert
    await app.inject({ method: 'POST', url: '/api/auth/logout', cookies: { [REFRESH_COOKIE]: aktuell } })
    expect((await refresh(aktuell)).statusCode).toBe(401)
    expect((await refresh(cookie)).statusCode).toBe(401)
  })

  it('ohne Cookie: 401 NO_REFRESH', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/auth/refresh' })
    expect(r.statusCode).toBe(401)
    expect(r.json()).toMatchObject({ code: 'NO_REFRESH' })
  })

  it('Passwort ändern meldet alle anderen Geräte ab, das eigene bleibt', async () => {
    const anderes = await login()
    const eigenes = await login()
    const r = await app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: { authorization: `Bearer ${eigenes.token}` },
      cookies: { [REFRESH_COOKIE]: eigenes.cookie },
      payload: { oldPassword: PASSWORT, newPassword: PASSWORT + 'x' },
    })
    expect(r.statusCode).toBe(200)
    // Old JWTs end at once, the changing device gets a new one.
    const neu = r.json<{ token: string }>().token
    expect(await ichStatus(anderes.token)).toBe(401)
    expect(await ichStatus(eigenes.token)).toBe(401)
    expect(await ichStatus(neu)).toBe(200)
    expect((await refresh(anderes.cookie)).statusCode).toBe(401)
    expect((await refresh(eigenes.cookie)).statusCode).toBe(200)
    // Back to the original password for the remaining tests.
    await getDb()
      .update(users)
      .set({ passwordHash: await argon2.hash(PASSWORT) })
      .where(eq(users.id, userId))
  })

  it('Admin setzt Passwort zurück → alle Sitzungen des Users enden', async () => {
    const { cookie, token } = await login()
    const r = await app.inject({
      method: 'PATCH',
      url: `/api/users/${userId}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { password: `${PASSWORT}-neu` },
    })
    expect(r.statusCode).toBe(204)
    expect((await refresh(cookie)).statusCode).toBe(401)
    expect(await ichStatus(token)).toBe(401)
    await getDb()
      .update(users)
      .set({ passwordHash: await argon2.hash(PASSWORT), mustChangePassword: false })
      .where(eq(users.id, userId))
  })
})
