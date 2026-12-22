// Roles and permissions against a real Postgres: which account may change
// what through users/roles/keys routes and the sync resolver.
//
// Requires DATABASE_URL pointing at a migrated test database (CASTEL_TEST_DB=1).

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// Many logins of one account in a row — lift the login limits.
vi.hoisted(() => {
  process.env['RATE_LIMIT_LOGIN_ACCOUNT_MAX'] = '1000'
  process.env['RATE_LIMIT_LOGIN_MAX'] = '1000'
})
import Fastify, { type FastifyInstance } from 'fastify'
import fastifyCookie from '@fastify/cookie'
import argon2 from 'argon2'
import { eq, inArray, like } from 'drizzle-orm'
import { getDb } from '../../db/client.js'
import {
  akkuProjekte,
  apiKeys,
  artikel,
  auditLog,
  buchungen,
  hersteller,
  projekte,
  rollen,
  rollenBerechtigungen,
  standorte,
  users,
} from '../../db/schema.js'
import { registerJwt } from '../jwt.js'
import { registerAuthDecorators } from '../middleware.js'
import { registerRateLimit } from '../rate-limit.js'
import { authRoutes } from '../routes.js'
import { apiKeyRoutes } from '../api-key-routes.js'
import { rollenRoutes } from '../rollen-routes.js'
import { userRoutes } from '../../users/routes.js'
import { resolvePush, type PushOp } from '../../sync/resolver.js'
import { erstelleBuchung } from '../../api/v1/service.js'

const HAT_DB = process.env['CASTEL_TEST_DB'] === '1' && Boolean(process.env['DATABASE_URL'])
const PRAEFIX = 'rechte-test-'
const PASSWORT = 'Lager-Passwort-2026!'
const ALT = '2026-01-01T00:00:00.000Z'
const NEU = '2026-02-01T00:00:00.000Z'
let app: FastifyInstance

const id = (name: string) => `${PRAEFIX}${name}`

async function legeUserAn(name: string, rollenStack: string[], extra = {}): Promise<string> {
  await getDb()
    .insert(users)
    .values({
      id: id(name),
      email: `${id(name)}@example.com`,
      passwordHash: await argon2.hash(PASSWORT),
      rolle: rollenStack.includes('admin') ? 'admin' : 'user',
      rollen: rollenStack,
      aktiv: true,
      anzeigename: name,
      erstelltAm: new Date(),
      ...extra,
    })
  return id(name)
}

async function login(name: string, password = PASSWORT): Promise<string> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: `${id(name)}@example.com`, password },
  })
  expect(r.statusCode, r.body).toBe(200)
  return r.json<{ token: string }>().token
}

type Methode = 'GET' | 'POST' | 'PATCH' | 'DELETE'
function ruf(token: string, method: Methode, url: string, payload?: object) {
  return app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${token}` },
    ...(payload ? { payload } : {}),
  })
}

function push(op: object, rolle: string[]) {
  return resolvePush(getDb(), [op as PushOp], id('lagerist'), rolle)
}

async function aufraeumen(): Promise<void> {
  const db = getDb()
  await db.delete(buchungen).where(like(buchungen.id, `${PRAEFIX}%`))
  await db.delete(artikel).where(like(artikel.id, `${PRAEFIX}%`))
  await db.delete(hersteller).where(like(hersteller.id, `${PRAEFIX}%`))
  await db.delete(standorte).where(like(standorte.id, `${PRAEFIX}%`))
  await db.delete(projekte).where(like(projekte.id, `${PRAEFIX}%`))
  await db.delete(akkuProjekte).where(like(akkuProjekte.id, `${PRAEFIX}%`))
  await db.delete(users).where(like(users.id, `${PRAEFIX}%`))
  await db.delete(rollen).where(like(rollen.id, `${PRAEFIX}%`))
}

describe.skipIf(!HAT_DB)('Rollen und Rechte (Integration, echte Postgres)', () => {
  beforeAll(async () => {
    await aufraeumen()
    await legeUserAn('admin', ['admin'])
    await legeUserAn('lagerist', ['user', 'lagerist'])
    app = Fastify({ logger: { level: 'error' } })
    await app.register(fastifyCookie)
    await registerRateLimit(app)
    await registerJwt(app)
    registerAuthDecorators(app)
    for (const routen of [authRoutes, userRoutes, rollenRoutes, apiKeyRoutes]) {
      await app.register(async (i) => {
        await routen(i)
      })
    }
    await app.ready()
  })

  afterAll(async () => {
    await aufraeumen()
    await app?.close()
  })

  it('Einmalpasswort: erst nach dem Passwortwechsel ist die API nutzbar', async () => {
    await legeUserAn('neu', ['user'], { mustChangePassword: true })
    const token = await login('neu')
    expect((await ruf(token, 'GET', '/api/auth/me')).statusCode).toBe(200)
    const gesperrt = await ruf(token, 'GET', '/api/rollen')
    expect(gesperrt.statusCode).toBe(403)
    expect(gesperrt.json()).toMatchObject({ code: 'PASSWORT_AENDERN' })

    const r = await ruf(token, 'POST', '/api/auth/change-password', {
      oldPassword: '',
      newPassword: `${PASSWORT}-neu`,
    })
    expect(r.statusCode, r.body).toBe(200)
    const neu = r.json<{ token: string }>().token
    expect((await ruf(neu, 'GET', '/api/rollen')).statusCode).toBe(200)
    expect((await ruf(token, 'GET', '/api/auth/me')).statusCode).toBe(401)
  })

  it('Passwort-Reset durch den Admin beendet auch API-Keys', async () => {
    const userId = await legeUserAn('reset', ['user'])
    await getDb().insert(apiKeys).values({
      id: id('key'),
      userId,
      name: 'Test',
      keyHash: id('hash'),
      prefix: 'test',
      scopes: ['read'],
      erstelltAm: new Date(),
    })
    const admin = await login('admin')
    const r = await ruf(admin, 'PATCH', `/api/users/${userId}`, { password: `${PASSWORT}-neu` })
    expect(r.statusCode, r.body).toBe(204)
    const [key] = await getDb().select().from(apiKeys).where(eq(apiKeys.id, id('key')))
    expect(key?.revokedAt).not.toBeNull()
  })

  it('API-Key anlegen braucht apiKey.verwalten', async () => {
    const lagerist = await login('lagerist')
    const r = await ruf(lagerist, 'POST', '/api/keys', { name: 'x', scopes: ['read'] })
    expect(r.statusCode).toBe(403)
    const admin = await login('admin')
    const ok = await ruf(admin, 'POST', '/api/keys', { name: 'x', scopes: ['read'] })
    expect(ok.statusCode).toBe(201)
  })

  it('der letzte aktive Admin behält die Admin-Rolle', async () => {
    const db = getDb()
    const andere = (
      await db.select({ id: users.id, rollen: users.rollen }).from(users).where(eq(users.aktiv, true))
    )
      .filter((u) => u.rollen.includes('admin') && u.id !== id('admin'))
      .map((u) => u.id)
    if (andere.length > 0) {
      await db.update(users).set({ aktiv: false }).where(inArray(users.id, andere))
    }
    try {
      const admin = await login('admin')
      const url = `/api/users/${id('admin')}`
      const r = await ruf(admin, 'PATCH', url, { rollen: ['user'] })
      expect(r.statusCode).toBe(400)
      expect(r.json()).toMatchObject({ code: 'LAST_ADMIN' })
      // With a second admin the same change is fine.
      await legeUserAn('admin2', ['admin'])
      expect((await ruf(admin, 'PATCH', url, { rollen: ['user'] })).statusCode).toBe(204)
      await db
        .update(users)
        .set({ rolle: 'admin', rollen: ['admin'] })
        .where(eq(users.id, id('admin')))
    } finally {
      if (andere.length > 0) {
        await db.update(users).set({ aktiv: true }).where(inArray(users.id, andere))
      }
    }
  })

  it('Rolle user bleibt aktiv, deaktivierte Rollen bleiben sichtbar', async () => {
    const admin = await login('admin')
    expect((await ruf(admin, 'PATCH', '/api/rollen/user', { aktiv: false })).statusCode).toBe(403)
    expect((await ruf(admin, 'DELETE', '/api/rollen/user')).statusCode).toBe(403)

    const rolle = id('rolle')
    await ruf(admin, 'POST', '/api/rollen', { id: rolle, name: 'Test', berechtigungen: [] })
    expect((await ruf(admin, 'PATCH', `/api/rollen/${rolle}`, { aktiv: false })).statusCode).toBe(204)
    const liste = (await ruf(admin, 'GET', '/api/rollen')).json<{
      rollen: Array<{ id: string; aktiv: boolean }>
    }>().rollen
    expect(liste.find((r) => r.id === rolle)).toMatchObject({ aktiv: false })
  })

  it('eigene Rollen sind zuweisbar, unbekannte und deaktivierte nicht', async () => {
    const admin = await login('admin')
    const rolle = id('packer')
    expect(
      (await ruf(admin, 'POST', '/api/rollen', { id: rolle, name: 'Packer', berechtigungen: ['buchung.erstellen'] }))
        .statusCode,
    ).toBe(201)
    const userId = await legeUserAn('packer-user', ['user'])
    const setze = (stack: string[]) => ruf(admin, 'PATCH', `/api/users/${userId}`, { rollen: stack })
    expect((await setze([rolle])).statusCode).toBe(204)
    const ich = (await ruf(await login('packer-user'), 'GET', '/api/auth/me')).json<{
      rollen: string[]
      berechtigungen: string[]
    }>()
    // Exactly the rights of the role plus reading the master data.
    expect(ich.rollen).toEqual([rolle])
    expect([...ich.berechtigungen].sort()).toEqual(
      ['artikel.lesen', 'buchung.erstellen', 'mindestbestand.lesen', 'standort.lesen'].sort(),
    )
    expect((await setze(['gibt-es-nicht'])).json()).toMatchObject({ code: 'ROLLE_UNGUELTIG' })

    const eintraege = await getDb().select().from(auditLog).where(eq(auditLog.entitaetId, userId))
    expect(eintraege.map((e) => e.aktion)).toContain('user.geaendert')

    await ruf(admin, 'PATCH', `/api/rollen/${rolle}`, { aktiv: false })
    expect((await setze([rolle, 'user'])).statusCode).toBe(204) // already held: may stay
    expect((await setze(['user'])).statusCode).toBe(204)
    expect((await setze([rolle])).json()).toMatchObject({ code: 'ROLLE_UNGUELTIG' })
  })

  it('Admin-Rechte sind für andere Rollen nicht anhakbar', async () => {
    const admin = await login('admin')
    const r = await ruf(admin, 'POST', '/api/rollen', {
      id: id('schatten'),
      name: 'S',
      berechtigungen: ['benutzer.verwalten'],
    })
    expect(r.statusCode).toBe(400)
  })

  it('„Nur lesen“ kann weder buchen noch stornieren', async () => {
    for (const typ of ['einlagerung', 'storno']) {
      const r = await push(
        {
          op: 'create',
          entity: 'buchung',
          payload: { id: id('nl'), artikelId: id('a'), standortId: id('s'), typ, menge: 1, storno: false, erstelltAm: NEU, erstelltVon: 'x' },
        },
        ['nur-lesen'],
      )
      expect(r.errors[0]?.code).toBe('VALIDATION')
    }
  })

  it('wiederholtes create ohne Preisrecht lässt vertrauliche Werte stehen', async () => {
    const db = getDb()
    await db.insert(hersteller).values({
      id: id('h'),
      name: 'H',
      rabattsatz: '12.50',
      geaendertAm: new Date(ALT),
      erstelltAm: new Date(ALT),
    })
    const basis = { id: id('a'), titel: 'A', status: 'verfuegbar', typ: 'x', verpackungseinheit: 1 }
    const admin = await push(
      {
        op: 'create',
        entity: 'artikel',
        payload: { ...basis, einkaufspreis: 500, geaendertAm: ALT, erstelltAm: ALT },
      },
      ['admin'],
    )
    expect(admin.errors).toEqual([])
    const r = await push(
      {
        op: 'create',
        entity: 'artikel',
        payload: { ...basis, titel: 'B', einkaufspreis: null, geaendertAm: NEU, erstelltAm: ALT },
      },
      ['user', 'lagerist'],
    )
    expect(r.errors).toEqual([])
    const [a] = await db.select().from(artikel).where(eq(artikel.id, id('a')))
    expect(a).toMatchObject({ titel: 'B', einkaufspreis: 500 })

    // `stammdaten.verwalten` without `einkaufspreis`.
    const pflege = id('pflege')
    await db.insert(rollen).values({ id: pflege, name: 'P', beschreibung: '', aktiv: true, erstelltAm: new Date() })
    await db.insert(rollenBerechtigungen).values({ rolleId: pflege, berechtigung: 'stammdaten.verwalten' })
    const h = await push(
      {
        op: 'create',
        entity: 'hersteller',
        payload: { id: id('h'), name: 'H2', rabattsatz: 0, geaendertAm: NEU, erstelltAm: ALT },
      },
      ['user', pflege],
    )
    expect(h.errors).toEqual([])
    const [zeile] = await db.select().from(hersteller).where(eq(hersteller.id, id('h')))
    expect(zeile?.name).toBe('H2')
    expect(Number(zeile?.rabattsatz)).toBe(12.5)
  })

  it('create auf eine vorhandene Kommission oder Projektbatterie ändert ohne Recht nichts', async () => {
    const db = getDb()
    const kommission = (name: string, zeit: string) => ({
      op: 'create',
      entity: 'kommission',
      payload: { id: id('k'), nummer: id('k'), name, geaendertAm: zeit, erstelltAm: ALT },
    })
    await push(kommission('Original', ALT), ['admin'])
    const r = await push(kommission('Fremd', NEU), ['user'])
    // Accepted, so the outbox of an honest retry empties.
    expect(r.accepted).toEqual([id('k')])
    const [k] = await db.select().from(projekte).where(eq(projekte.id, id('k')))
    expect(k?.name).toBe('Original')

    const akku = (menge: number, zeit: string) => ({
      op: 'create',
      entity: 'akku_projekt',
      payload: { id: id('p'), projekt: 'P', menge, artAh: 12, quartal: 1, jahr: 2026, geloescht: false, geaendertAm: zeit, erstelltAm: ALT },
    })
    // Adding is open to everyone, a second create does not overwrite.
    expect((await push(akku(1, ALT), ['user'])).accepted).toEqual([id('p')])
    expect((await push(akku(99, NEU), ['user'])).accepted).toEqual([id('p')])
    const [p] = await db.select().from(akkuProjekte).where(eq(akkuProjekte.id, id('p')))
    expect(p?.menge).toBe(1)
  })

  it('Standard-Standort setzt nur, wer globale Einstellungen pflegt', async () => {
    const db = getDb()
    await db.insert(standorte).values({
      id: id('s'),
      name: 'S',
      typ: 'lager',
      standard: true,
      archiviert: false,
      geaendertAm: new Date(ALT),
      erstelltAm: new Date(ALT),
    })
    const r = await push(
      {
        op: 'update',
        entity: 'standort',
        payload: { id: id('s'), name: 'Umbenannt', typ: 'lager', standard: false, archiviert: false, geaendertAm: NEU, erstelltAm: ALT },
      },
      ['user', 'lagerist'],
    )
    expect(r.errors).toEqual([])
    const [s] = await db.select().from(standorte).where(eq(standorte.id, id('s')))
    expect(s).toMatchObject({ name: 'Umbenannt', standard: true })
    // A create on the existing row must not bypass the archive protection.
    const archiv = await push(
      {
        op: 'create',
        entity: 'standort',
        payload: { id: id('s'), name: 'S', typ: 'lager', standard: true, archiviert: true, geaendertAm: '2026-03-01T00:00:00.000Z', erstelltAm: ALT },
      },
      ['user', 'lagerist'],
    )
    expect(archiv.errors).toHaveLength(1)
  })

  it('Umlagerung und Inventur brauchen das Recht zu buchen', async () => {
    const haelfte = (n: number, menge: number) => ({
      op: 'create',
      entity: 'buchung',
      payload: { id: id(`u${n}`), artikelId: id('a'), standortId: id('s'), typ: 'umlagerung', menge, paarId: id('paar'), storno: false, erstelltAm: NEU, erstelltVon: 'x' },
    })
    const ops = [haelfte(1, -1), haelfte(2, 1)] as PushOp[]
    const ohne = await resolvePush(getDb(), ops, id('lagerist'), ['nur-lesen'])
    expect(ohne.accepted).toEqual([])
    expect(ohne.errors).toHaveLength(2)

    const mit = await resolvePush(getDb(), ops, id('lagerist'), ['user'])
    expect(mit.accepted).toHaveLength(2)

    const inventur = await erstelleBuchung(
      { typ: 'inventur', artikelId: id('a'), standortId: id('s'), sollMenge: 3, id: id('inv') } as never,
      { userId: id('lagerist'), rollen: ['user'], apiKeyId: 'k', scopes: ['write'], email: '', keyPrefix: '' },
    )
    expect(inventur.differenz).toBe(3)
    await expect(
      erstelleBuchung(
        { typ: 'inventur', artikelId: id('a'), standortId: id('s'), sollMenge: 9 } as never,
        { userId: id('lagerist'), rollen: ['nur-lesen'], apiKeyId: 'k', scopes: ['write'], email: '', keyPrefix: '' },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })
})
