// Integration test for the incremental pull cursor (`sync_am`, Migration 0036).
//
// The snapshot used to filter on the LWW timestamps. Those can lie behind the
// client's `since` marker: an offline edit keeps the time it was made, and a
// row written inside a transaction only becomes visible at commit. Both kept
// rows from ever reaching other devices. A second defect let two concurrent
// pushes on the same pair overwrite the materialised `bestand` with a value
// missing one booking.
//
// Requires DATABASE_URL pointing at a migrated test database (CASTEL_TEST_DB=1).

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { closeDb, getDb } from '../../db/client.js'
import { artikel, bestand, buchungen, standorte } from '../../db/schema.js'
import { syncRoutes } from '../routes.js'
import { resolvePush, type PushOp } from '../resolver.js'
import { registerRateLimit } from '../../auth/rate-limit.js'
import { LogNotificationGateway } from '../../services/notification-gateway.js'

const HAT_DB = process.env['CASTEL_TEST_DB'] === '1' && Boolean(process.env['DATABASE_URL'])

const USER_ID = 'snapshot-cursor-test-user'
const STANDORT_ID = 'snapshot-cursor-test-standort'
const ARTIKEL_ALT = 'snapshot-cursor-test-artikel-alt'
const ARTIKEL_SPAET = 'snapshot-cursor-test-artikel-spaet'
const ARTIKEL_PARALLEL = 'snapshot-cursor-test-artikel-parallel'

let app: FastifyInstance

interface Snapshot {
  serverTime: string
  artikel: Array<{ id: string }>
  buchungen: Array<{ id: string }>
  bestand: Array<{ artikelId: string; standortId: string; menge: number }>
}

async function snapshot(since?: string): Promise<Snapshot> {
  const url = since ? `/api/sync/snapshot?since=${encodeURIComponent(since)}` : '/api/sync/snapshot'
  const res = await app.inject({ method: 'GET', url })
  expect(res.statusCode).toBe(200)
  return res.json() as Snapshot
}

async function sauber(): Promise<void> {
  const db = getDb()
  for (const id of [ARTIKEL_ALT, ARTIKEL_SPAET, ARTIKEL_PARALLEL]) {
    await db.delete(buchungen).where(eq(buchungen.artikelId, id))
    await db.delete(bestand).where(eq(bestand.artikelId, id))
    await db.delete(artikel).where(eq(artikel.id, id))
  }
  await db.delete(standorte).where(eq(standorte.id, STANDORT_ID))
}

function artikelZeile(id: string, geaendertAm: Date) {
  return { id, titel: id, geaendertAm, erstelltAm: geaendertAm }
}

describe.skipIf(!HAT_DB)('Sync-Snapshot: Pull-Cursor (Integration, echte Postgres)', () => {
  beforeAll(async () => {
    app = Fastify({ logger: { level: 'error' } })
    await app.register(async (instance) => {
      instance.decorateRequest('authUser', null)
      instance.decorate('requireAuth', async () => {})
      instance.addHook('onRequest', async (req) => {
        ;(req as { authUser?: { sub: string; rollen: string[] } }).authUser = {
          sub: USER_ID,
          rollen: ['admin'],
        }
      })
      await registerRateLimit(instance)
      await syncRoutes(instance, new LogNotificationGateway())
    })
    await app.ready()
    await sauber()
    const jetzt = new Date()
    await getDb().insert(standorte).values({
      id: STANDORT_ID,
      name: STANDORT_ID,
      typ: 'lager',
      geaendertAm: jetzt,
      erstelltAm: jetzt,
    })
  })

  afterAll(async () => {
    await sauber()
    await app.close()
    await closeDb()
  })

  it('liefert eine Offline-Änderung mit altem geaendertAm trotzdem aus', async () => {
    const vorher = await snapshot()
    // Edited offline two hours ago, pushed only now.
    const zweiStundenAlt = new Date(Date.now() - 2 * 60 * 60 * 1000)
    await getDb().insert(artikel).values(artikelZeile(ARTIKEL_ALT, zweiStundenAlt))

    const danach = await snapshot(vorher.serverTime)
    expect(danach.artikel.map((a) => a.id)).toContain(ARTIKEL_ALT)
  })

  it('liefert eine Zeile, deren Transaktion erst nach einem Pull committet', async () => {
    const db = getDb()
    let zwischenPull: Snapshot | undefined
    await db.transaction(async (tx) => {
      await tx.insert(artikel).values(artikelZeile(ARTIKEL_SPAET, new Date()))
      // A concurrent pull on another connection does not see the row yet,
      // but moves the client's marker past its write time.
      zwischenPull = await snapshot()
      expect(zwischenPull.artikel.map((a) => a.id)).not.toContain(ARTIKEL_SPAET)
    })
    const naechster = await snapshot(zwischenPull?.serverTime)
    expect(naechster.artikel.map((a) => a.id)).toContain(ARTIKEL_SPAET)
  })

  it('parallele Pushes auf dasselbe Paar verlieren keine Buchung im Bestand', async () => {
    const db = getDb()
    const jetzt = new Date()
    await db.insert(artikel).values(artikelZeile(ARTIKEL_PARALLEL, jetzt))

    const anzahl = 8
    const ops = (i: number): PushOp[] => [
      {
        op: 'create',
        entity: 'buchung',
        payload: {
          id: `${ARTIKEL_PARALLEL}-b${i}`,
          artikelId: ARTIKEL_PARALLEL,
          standortId: STANDORT_ID,
          typ: 'einlagerung',
          menge: 1,
          erstelltAm: jetzt.toISOString(),
          erstelltVon: USER_ID,
          storno: false,
        },
      } as PushOp,
    ]
    const ergebnisse = await Promise.all(
      Array.from({ length: anzahl }, (_, i) => resolvePush(db, ops(i), USER_ID, ['admin'])),
    )
    for (const r of ergebnisse) expect(r.errors).toEqual([])

    const zeile = await db
      .select({ menge: bestand.menge })
      .from(bestand)
      .where(and(eq(bestand.artikelId, ARTIKEL_PARALLEL), eq(bestand.standortId, STANDORT_ID)))
    expect(zeile[0]?.menge).toBe(anzahl)
  })
})
