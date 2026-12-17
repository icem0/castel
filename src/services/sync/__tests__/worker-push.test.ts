// Sync worker tests: Push, backoff, auth reset and quarantine.
// Shared setup (fresh Dexie per test, worker state reset) lives in
// worker-setup.ts.

import { describe, expect, it, vi } from 'vitest'
import { getDb } from '../../../db/database'
import type { Buchung, OutboxEintrag } from '../../../db/types'
import { jetztIso, neueUuid } from '../../../domain/ids'
import { artikelAnlage, buchungsAnlage, outboxAdd } from './worker-setup'

describe('Sync — Outbox-Items', () => {
  it('Artikel landet in der Outbox', async () => {
    const a = artikelAnlage(neueUuid(), 'X')
    await getDb().artikel.add(a)
    await outboxAdd('artikel', 'create', a)
    const items = await getDb().outbox.toArray()
    expect(items.length).toBe(1)
    expect(items[0]?.entity).toBe('artikel')
    expect(items[0]?.syncedAt).toBeNull()
  })

  it('mehrere Outbox-Items bleiben erhalten (Reihenfolge per createdAt)', async () => {
    const a = artikelAnlage(neueUuid(), 'A')
    const b = artikelAnlage(neueUuid(), 'B')
    await getDb().artikel.add(a)
    await getDb().artikel.add(b)
    await outboxAdd('artikel', 'create', a)
    await new Promise((r) => setTimeout(r, 5))
    await outboxAdd('artikel', 'create', b)
    const items = await getDb().outbox.orderBy('createdAt').toArray()
    expect(items.length).toBe(2)
  })

  it('syncedAt lässt sich setzen', async () => {
    const a = artikelAnlage(neueUuid(), 'X')
    await getDb().artikel.add(a)
    await outboxAdd('artikel', 'create', a)
    const items = await getDb().outbox.toArray()
    const id = items[0]!.id
    await getDb().outbox.update(id, { syncedAt: jetztIso() })
    const updated = await getDb().outbox.get(id)
    expect(updated?.syncedAt).not.toBeNull()
  })

  it('markFailed erhöht attempts und setzt lastError, lässt syncedAt null', async () => {
    const b = buchungsAnlage(neueUuid(), 'a1', 's1', 5)
    await outboxAdd('buchung', 'create', b)
    const items = await getDb().outbox.toArray()
    const id = items[0]!.id
    await getDb().outbox.update(id, {
      attempts: 1,
      lastError: 'NEGATIVE_BESTAND: aktuell 2, angefordert 5',
    })
    const updated = await getDb().outbox.get(id)
    expect(updated?.attempts).toBe(1)
    expect(updated?.lastError).toContain('NEGATIVE_BESTAND')
    expect(updated?.syncedAt).toBeNull()
  })

  it('simulierter Push akzeptiert IDs → syncedAt wird gesetzt → Outbox leer (für pending)', async () => {
    const a = artikelAnlage(neueUuid(), 'X')
    await getDb().artikel.add(a)
    await outboxAdd('artikel', 'create', a)

    const items: OutboxEintrag[] = await getDb().outbox.toArray()
    expect(items.length).toBe(1)
    const id = items[0]!.id

    // Server-Reply: accepted
    const acceptedIds = [id]
    for (const accepted of acceptedIds) {
      await getDb().outbox.update(accepted, { syncedAt: jetztIso() })
    }

    const remaining = await getDb().outbox.toArray()
    expect(remaining.filter((o) => o.syncedAt === null).length).toBe(0)
  })
})

describe('Sync — Push-Markierung (Outbox- vs. Payload-IDs)', () => {
  it('akzeptierte Payload-IDs markieren die richtigen Outbox-Items (Outbox-IDs != Payload-IDs)', async () => {
    // Arrange: zwei Artikel in Outbox mit eigenen Outbox-IDs (≠ Domain-UUID).
    const a1 = artikelAnlage(neueUuid(), 'A1')
    const a2 = artikelAnlage(neueUuid(), 'A2')
    await outboxAdd('artikel', 'create', a1)
    await outboxAdd('artikel', 'create', a2)
    const outboxItems = await getDb().outbox.toArray()
    const outboxIds = outboxItems.map((o) => o.id).sort()
    const payloadIds = [a1.id, a2.id].sort()
    // Sanity-Check: Outbox-IDs und Payload-IDs sind tatsächlich verschieden.
    for (const oid of outboxIds) expect(payloadIds).not.toContain(oid)

    // Mock: Server akzeptiert a1, lehnt a2 als Konflikt ab.
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = init?.method ?? 'GET'
      if (url.endsWith('/api/sync/push') && method === 'POST') {
        return new Response(
          JSON.stringify({
            accepted: [a1.id],
            conflicts: [{ id: a2.id, reason: 'stale' }],
            errors: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('/api/sync/snapshot')) {
        return new Response(
          JSON.stringify({
            serverTime: new Date().toISOString(),
            since: '1970-01-01T00:00:00.000Z',
            artikel: [],
            standorte: [],
            commission: [],
            buchungen: [],
            einstellungen: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.endsWith('/api/sync/status')) {
        return new Response(
          JSON.stringify({
            serverTime: new Date().toISOString(),
            counts: { artikel: 0, standorte: 0, commission: 0, buchungen: 0 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    // Act
    const { runSync } = await import('../worker')
    await runSync({ token: null, apiBase: 'http://test.local' })

    // Assert
    const remaining = await getDb().outbox.toArray()
    const pending = remaining.filter((o) => o.syncedAt === null)
    const synced = remaining.filter((o) => o.syncedAt !== null)

    // a1 wurde akzeptiert → exakt ein Outbox-Item synced.
    expect(synced.length).toBe(1)
    // a2 wurde als Konflikt markiert → bleibt pending, hat aber lastError.
    expect(pending.length).toBe(1)
    expect(pending[0]?.lastError).toContain('CONFLICT')
    expect(pending[0]?.lastError).toContain('stale')

    // Cross-Check: Die synced-Outbox-ID ist die von a1 (nicht eine Payload-UUID).
    const syncedOutbox = synced[0]?.id
    expect(syncedOutbox).toBe(
      outboxItems.find((o) => {
        const p = JSON.parse(o.payload) as { id: string }
        return p.id === a1.id
      })?.id,
    )
  })

  it('Netzwerk-Fehler im Push markiert alle Items als failed (lastError gesetzt)', async () => {
    await outboxAdd('artikel', 'create', artikelAnlage(neueUuid(), 'A1'))

    const fetchMock = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    })
    vi.stubGlobal('fetch', fetchMock)

    const { runSync } = await import('../worker')
    await runSync({ token: null, apiBase: 'http://test.local' })

    const items = await getDb().outbox.toArray()
    expect(items.length).toBe(1)
    expect(items[0]?.syncedAt).toBeNull()
    expect(items[0]?.attempts).toBe(1)
    expect(items[0]?.lastError).toContain('Failed to fetch')
  })
})

describe('Sync — Backoff & Retry-After', () => {
  it('computeBackoffMs: 0 beim ersten Versuch, dann 1s, 2s, 4s, … mit Cap', async () => {
    const { computeBackoffMs } = await import('../worker')
    expect(computeBackoffMs(0)).toBe(0)
    expect(computeBackoffMs(1)).toBe(1_000)
    expect(computeBackoffMs(2)).toBe(2_000)
    expect(computeBackoffMs(3)).toBe(4_000)
    expect(computeBackoffMs(4)).toBe(8_000)
    expect(computeBackoffMs(10)).toBe(60_000) // cap
  })

  it('parseRetryAfter: Sekunden und HTTP-Datum werden erkannt, Cap greift', async () => {
    const { parseRetryAfter } = await import('../worker')
    const now = Date.parse('2026-01-01T12:00:00.000Z')
    expect(parseRetryAfter('60', 5 * 60_000, now)).toBe(60_000)
    expect(parseRetryAfter('0', 5 * 60_000, now)).toBe(0)
    // 600s > 5min cap → 300_000
    expect(parseRetryAfter('600', 5 * 60_000, now)).toBe(300_000)
    // HTTP-Datum 30s in der Zukunft
    const future = new Date(now + 30_000).toUTCString()
    const got = parseRetryAfter(future, 5 * 60_000, now)
    expect(got).not.toBeNull()
    expect(got!).toBeGreaterThanOrEqual(29_000)
    expect(got!).toBeLessThanOrEqual(30_000)
    // Müll
    expect(parseRetryAfter('banana', 5 * 60_000, now)).toBeNull()
    expect(parseRetryAfter(null, 5 * 60_000, now)).toBeNull()
    expect(parseRetryAfter('', 5 * 60_000, now)).toBeNull()
  })

  it('5xx setzt status "origin-unavailable" und plant nextRetryAt anhand Retry-After', async () => {
    // Outbox-Item anlegen, damit der Push-Handler überhaupt zum Server geht.
    await outboxAdd('artikel', 'create', artikelAnlage(neueUuid(), 'A1'))
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/api/sync/push')) {
        return new Response('Bad Gateway', {
          status: 502,
          headers: { 'Retry-After': '60' },
        })
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { runSync, getSyncStatus } = await import('../worker')
    await runSync({ token: null, apiBase: 'http://test.local' })

    const st = getSyncStatus()

    expect(st.status).toBe('origin-unavailable')
    expect(st.lastError).toContain('502')
    expect(st.nextRetryAt).not.toBeNull()
    const nextMs = Date.parse(st.nextRetryAt!) - Date.now()
    // Cloudflare-Antwort sagt 60s — Worker cappt nicht (60_000 < 300_000).
    expect(nextMs).toBeGreaterThan(50_000)
    expect(nextMs).toBeLessThan(70_000)
  })

  it('Netzwerk-Fehler erhöht Backoff über mehrere Versuche (exponentiell)', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    })
    vi.stubGlobal('fetch', fetchMock)

    const { runSync, getSyncStatus } = await import('../worker')

    await runSync({ token: null, apiBase: 'http://test.local' })
    let nextMs = Date.parse(getSyncStatus().nextRetryAt!) - Date.now()
    expect(nextMs).toBeGreaterThan(500)
    expect(nextMs).toBeLessThan(1_500)

    await runSync({ token: null, apiBase: 'http://test.local' })
    nextMs = Date.parse(getSyncStatus().nextRetryAt!) - Date.now()
    expect(nextMs).toBeGreaterThan(1_500)
    expect(nextMs).toBeLessThan(2_500)
  })
})

describe('Sync — 401 / Auth-Reset', () => {
  it('401 resettet Outbox-Items (attempts=0, lastError=null) und ruft onAuthRevoked genau einmal', async () => {
    const a1 = artikelAnlage(neueUuid(), 'A1')
    await outboxAdd('artikel', 'create', a1)
    // Vorschaden: ein Item mit hohem attempts-Wert simulieren
    const items = await getDb().outbox.toArray()
    await getDb().outbox.update(items[0]!.id, {
      attempts: 179,
      lastError: 'Push HTTP 401',
    })

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/api/sync/push')) {
        return new Response(
          JSON.stringify({ code: 'UNAUTHORIZED', message: 'Token fehlt oder ungültig' }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const onAuthRevoked = vi.fn()
    const { runSync, startSyncWorker, stopSyncWorker } = await import('../worker')
    startSyncWorker({
      apiBase: 'http://test.local',
      getToken: () => 'tot',
      onAuthRevoked,
    })

    await runSync({ token: 'tot', apiBase: 'http://test.local' })

    // Outbox wurde zurückgesetzt
    const after = await getDb().outbox.toArray()
    expect(after[0]?.attempts).toBe(0)
    expect(after[0]?.lastError).toBeNull()
    expect(after[0]?.syncedAt).toBeNull()

    // Callback wurde aufgerufen
    expect(onAuthRevoked).toHaveBeenCalledTimes(1)

    // Ein zweiter Push (z. B. vom Worker-Tick) darf den Callback NICHT
    // erneut feuern — Latch hält.
    await runSync({ token: 'tot', apiBase: 'http://test.local' })
    expect(onAuthRevoked).toHaveBeenCalledTimes(1)

    stopSyncWorker()
  })

  it('401 mit gültigem Refresh-Cookie: Token still erneuern, erneut pushen, kein Logout', async () => {
    const a1 = artikelAnlage(neueUuid(), 'A1')
    await outboxAdd('artikel', 'create', a1)
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      })
    const pushTokens: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/api/auth/refresh')) return json({ token: 'frisch' })
      if (url.endsWith('/api/sync/push') && init?.method === 'POST') {
        const auth = (init.headers as Record<string, string> | undefined)?.['Authorization'] ?? ''
        pushTokens.push(auth)
        if (auth !== 'Bearer frisch') return json({ code: 'UNAUTHORIZED' }, 401)
        return json({ accepted: [a1.id], conflicts: [], errors: [] })
      }
      if (url.includes('/api/sync/snapshot')) {
        return json({
          serverTime: new Date().toISOString(),
          since: '1970-01-01T00:00:00.000Z',
          artikel: [],
          standorte: [],
          commission: [],
          buchungen: [],
          einstellungen: [],
        })
      }
      if (url.endsWith('/api/sync/status')) {
        return json({
          serverTime: new Date().toISOString(),
          counts: { artikel: 0, standorte: 0, commission: 0, buchungen: 0 },
        })
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const onAuthRevoked = vi.fn()
    const { runSync, startSyncWorker, stopSyncWorker } = await import('../worker')
    startSyncWorker({ apiBase: 'http://test.local', getToken: () => 'tot', onAuthRevoked })

    await runSync({ token: 'tot', apiBase: 'http://test.local' })
    await vi.waitFor(() => expect(pushTokens).toContain('Bearer frisch'))
    expect(pushTokens[0]).toBe('Bearer tot')
    expect(localStorage.getItem('castel.auth.jwt')).toBe('frisch')
    expect(onAuthRevoked).not.toHaveBeenCalled()

    stopSyncWorker()
  })

  it('Erfolgreicher Push nach Auth-Reset löst das Latch (Callback kann erneut feuern)', async () => {
    const a1 = artikelAnlage(neueUuid(), 'A1')
    await outboxAdd('artikel', 'create', a1)

    let pushCalls = 0
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/api/sync/push') && init?.method === 'POST') {
        pushCalls++
        if (pushCalls === 1) {
          console.log(`[mock] push call #${pushCalls} → 401`)
          return new Response(JSON.stringify({ code: 'UNAUTHORIZED', message: 'Token ungültig' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        if (pushCalls === 2) {
          console.log(`[mock] push call #${pushCalls} → 200, accepted=[${a1.id}]`)
          return new Response(JSON.stringify({ accepted: [a1.id], conflicts: [], errors: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        console.log(`[mock] push call #${pushCalls} → 401 again`)
        return new Response(
          JSON.stringify({ code: 'UNAUTHORIZED', message: 'Token wieder ungültig' }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('/api/sync/snapshot')) {
        return new Response(
          JSON.stringify({
            serverTime: new Date().toISOString(),
            since: '1970-01-01T00:00:00.000Z',
            artikel: [],
            standorte: [],
            commission: [],
            buchungen: [],
            einstellungen: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.endsWith('/api/sync/status')) {
        return new Response(
          JSON.stringify({
            serverTime: new Date().toISOString(),
            counts: { artikel: 0, standorte: 0, commission: 0, buchungen: 0 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const onAuthRevoked = vi.fn()
    const { runSync, startSyncWorker, stopSyncWorker } = await import('../worker')
    startSyncWorker({
      apiBase: 'http://test.local',
      getToken: () => 'tot',
      onAuthRevoked,
    })

    // 1) 401
    await runSync({ token: 'tot', apiBase: 'http://test.local' })
    expect(onAuthRevoked).toHaveBeenCalledTimes(1)

    // 2) Erfolg (Token wurde vom User erneuert). Latch wird im success-Pfad
    //    geloest. Outbox a1 ist jetzt synced.
    await runSync({ token: 'frisch', apiBase: 'http://test.local' })
    expect(onAuthRevoked).toHaveBeenCalledTimes(1)

    // 3) Neues Outbox-Item hinzufuegen, damit der naechste runSync ueberhaupt
    //    einen Push absetzt.
    const a2 = artikelAnlage(neueUuid(), 'A2')
    await outboxAdd('artikel', 'create', a2)
    // Server-Fetch: jetzt 401 (User hat sich abgemeldet) → 3. Push → 401
    // → onAuthRevoked MUSS wieder feuern.
    await runSync({ token: 'tot', apiBase: 'http://test.local' })
    expect(onAuthRevoked).toHaveBeenCalledTimes(2)

    stopSyncWorker()
  })
})

describe('Sync — Outbox-Quarantäne', () => {
  it('releaseQuarantine entfernt quarantinedAt und setzt attempts zurück', async () => {
    const a = artikelAnlage(neueUuid(), 'A1')
    await getDb().outbox.add({
      id: neueUuid(),
      entity: 'artikel',
      op: 'create',
      payload: JSON.stringify(a),
      createdAt: jetztIso(),
      syncedAt: null,
      attempts: 5,
      lastError: 'x',
      quarantinedAt: jetztIso(),
      quarantineReason: 'Test',
    })

    const { releaseQuarantine, getSyncStatus } = await import('../worker')
    await releaseQuarantine((await getDb().outbox.toArray())[0]!.id)

    const nach = await getDb().outbox.toArray()
    expect(nach[0]?.quarantinedAt).toBeNull()
    expect(nach[0]?.attempts).toBe(0)

    const st = getSyncStatus()
    expect(st.quarantined).toBe(0)
    expect(st.pending).toBe(1)
  })

  it('discardQuarantine entfernt das Item endgültig', async () => {
    const a = artikelAnlage(neueUuid(), 'A1')
    await getDb().outbox.add({
      id: neueUuid(),
      entity: 'artikel',
      op: 'create',
      payload: JSON.stringify(a),
      createdAt: jetztIso(),
      syncedAt: null,
      attempts: 5,
      lastError: 'x',
      quarantinedAt: jetztIso(),
      quarantineReason: 'Test',
    })

    const { discardQuarantine } = await import('../worker')
    await discardQuarantine((await getDb().outbox.toArray())[0]!.id)

    expect(await getDb().outbox.count()).toBe(0)
  })

  it('discardQuarantine entfernt eine abgelehnte Umlagerung samt Partner und lokalen Zeilen', async () => {
    const paarId = neueUuid()
    const ab = {
      ...buchungsAnlage(neueUuid(), 'a1', 's1', -3),
      typ: 'entnahme' as const,
      paarId,
      pendingSync: true,
    }
    const zu = { ...buchungsAnlage(neueUuid(), 'a1', 's2', 3), paarId, pendingSync: true }
    const fremd = { ...buchungsAnlage(neueUuid(), 'a1', 's1', 1), pendingSync: true }
    await getDb().buchungen.bulkAdd([ab, zu, fremd])
    const op = (b: Buchung, quarantiniert: boolean): OutboxEintrag => ({
      id: neueUuid(),
      entity: 'buchung',
      op: 'create',
      payload: JSON.stringify(b),
      createdAt: jetztIso(),
      syncedAt: null,
      attempts: 5,
      lastError: 'NEGATIVE_BESTAND: aktuell 0, angefordert 3',
      quarantinedAt: quarantiniert ? jetztIso() : null,
      quarantineReason: quarantiniert ? 'Nach 5 Fehlversuchen stillgelegt' : null,
    })
    const opAb = op(ab, true)
    await getDb().outbox.bulkAdd([opAb, op(zu, true), op(fremd, false)])

    const { discardQuarantine } = await import('../worker')
    await discardQuarantine(opAb.id)

    expect((await getDb().buchungen.toArray()).map((b) => b.id)).toEqual([fremd.id])
    const rest = await getDb().outbox.toArray()
    expect(rest).toHaveLength(1)
    expect(JSON.parse(rest[0]!.payload).id).toBe(fremd.id)
  })

  it('discardQuarantine laesst eine schon synchronisierte Buchung stehen', async () => {
    const b = buchungsAnlage(neueUuid(), 'a1', 's1', 2)
    await getDb().buchungen.add(b)
    await getDb().outbox.add({
      id: neueUuid(),
      entity: 'buchung',
      op: 'create',
      payload: JSON.stringify(b),
      createdAt: jetztIso(),
      syncedAt: null,
      attempts: 5,
      lastError: 'x',
      quarantinedAt: jetztIso(),
      quarantineReason: 'Test',
    })
    const { discardQuarantine } = await import('../worker')
    await discardQuarantine((await getDb().outbox.toArray())[0]!.id)
    expect(await getDb().buchungen.count()).toBe(1)
    expect(await getDb().outbox.count()).toBe(0)
  })

  it('nextBatch überspringt quarantinierte Items und findet pending weiter hinten', async () => {
    // 5 synced (mitten in der Outbox) + 1 quarantined + 1 pending
    for (let i = 0; i < 5; i++) {
      await getDb().outbox.add({
        id: neueUuid(),
        entity: 'artikel',
        op: 'create',
        payload: JSON.stringify(artikelAnlage(neueUuid(), `synced-${i}`)),
        createdAt: jetztIso(),
        syncedAt: jetztIso(),
        attempts: 0,
        lastError: null,
        quarantinedAt: null,
        quarantineReason: null,
      })
    }
    await getDb().outbox.add({
      id: neueUuid(),
      entity: 'artikel',
      op: 'create',
      payload: JSON.stringify(artikelAnlage(neueUuid(), 'quar')),
      createdAt: jetztIso(),
      syncedAt: null,
      attempts: 5,
      lastError: 'x',
      quarantinedAt: jetztIso(),
      quarantineReason: 'x',
    })
    await outboxAdd('artikel', 'create', artikelAnlage(neueUuid(), 'pending'))

    const { runSync } = await import('../worker')
    let pushCalled = false
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url.endsWith('/api/sync/push') && init?.method === 'POST') {
          pushCalled = true
          // Body inspizieren — pending sollte enthalten sein, quar nicht.
          const body = JSON.parse(init.body as string)
          const ids = (body.ops as Array<{ payload: { id: string } }>).map((o) => o.payload.id)
          expect(ids.length).toBe(1) // genau ein pending item
        }
        return new Response('not found', { status: 404 })
      }),
    )

    await runSync({ token: null, apiBase: 'http://test.local' })
    expect(pushCalled).toBe(true)
  })
})

// ---------- Regression: einstellung/upsert muss pushbar sein ----------
//
// Vor dem Fix hat der Worker pauschal `payload.id` als Identität verlangt.
// Einstellungen haben aber kein `id`-Feld — ihre Identität ist der
// Compound-Key (key, userId), identisch zur Server-Antwort in
// `result.accepted`. Folge war: jedes einstellung-Outbox-Item lief
// 5× in `MISSING_PAYLOAD_ID` und wurde dann quarantiniert (siehe
// Outbox-Diagnose "Versuch 3: MISSING_PAYLOAD_ID", 4 Items).
describe('Sync — payloadIdFor (Einstellungen haben keine `id`)', () => {
  it('Stammdaten: payload.id wird durchgereicht', async () => {
    const { payloadIdFor } = await import('../worker')
    expect(payloadIdFor('artikel', { id: 'a-1', titel: 'x' })).toBe('a-1')
    expect(payloadIdFor('standort', { id: 's-1' })).toBe('s-1')
    expect(payloadIdFor('kommission', { id: 'p-1' })).toBe('p-1')
    expect(payloadIdFor('buchung', { id: 'b-1' })).toBe('b-1')
  })

  it('einstellung (per-User): key#userId', async () => {
    const { payloadIdFor } = await import('../worker')
    expect(payloadIdFor('einstellung', { key: 'sprache', userId: 'u1', value: 'de' })).toBe(
      'sprache#u1',
    )
  })

  it('einstellung (global): key#global', async () => {
    const { payloadIdFor } = await import('../worker')
    expect(payloadIdFor('einstellung', { key: 'artikelTypen', userId: null, value: '[]' })).toBe(
      'artikelTypen#global',
    )
  })

  it('null bei fehlendem id (Stammdaten ohne id) oder fehlendem key (einstellung)', async () => {
    const { payloadIdFor } = await import('../worker')
    expect(payloadIdFor('artikel', { titel: 'x' })).toBeNull()
    expect(payloadIdFor('einstellung', { userId: 'u1', value: 'de' })).toBeNull()
  })

  it('artikel_standort_mindestbestand: artikelId#standortId (Paar-Identitaet)', async () => {
    const { payloadIdFor } = await import('../worker')
    expect(
      payloadIdFor('artikel_standort_mindestbestand', {
        artikelId: 'a-1',
        standortId: 's-1',
        mindestbestand: 5,
      }),
    ).toBe('a-1#s-1')
    expect(payloadIdFor('artikel_standort_mindestbestand', { artikelId: 'a-1' })).toBeNull()
    expect(payloadIdFor('artikel_standort_mindestbestand', { standortId: 's-1' })).toBeNull()
  })
})

describe('Sync — einstellung/upsert End-to-End', () => {
  function einstellungPayload(key: string, userId: string | null, value: string) {
    return { key, userId, value, geaendertAm: jetztIso() }
  }

  it('einstellung mit userId: Outbox-Item wird synced, Server accepted mit key#userId', async () => {
    const e = einstellungPayload('sprache', 'u1', 'en-US')
    await getDb().outbox.add({
      id: neueUuid(),
      entity: 'einstellung',
      op: 'upsert',
      payload: JSON.stringify(e),
      createdAt: jetztIso(),
      syncedAt: null,
      attempts: 0,
      lastError: null,
      quarantinedAt: null,
      quarantineReason: null,
    })

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = init?.method ?? 'GET'
      if (url.endsWith('/api/sync/push') && method === 'POST') {
        // Server accepted unter key#userId — Spiegel von
        // server/src/sync/resolver.ts:entitaetIdFor
        return new Response(
          JSON.stringify({
            accepted: ['sprache#u1'],
            conflicts: [],
            errors: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('/api/sync/snapshot')) {
        return new Response(
          JSON.stringify({
            serverTime: new Date().toISOString(),
            since: '1970-01-01T00:00:00.000Z',
            artikel: [],
            standorte: [],
            commission: [],
            buchungen: [],
            einstellungen: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.endsWith('/api/sync/status')) {
        return new Response(
          JSON.stringify({
            serverTime: new Date().toISOString(),
            counts: { artikel: 0, standorte: 0, commission: 0, buchungen: 0 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    // Session-User entspricht der Outbox-userId ('u1'), damit der
    // per-User-Einstellungs-Push den Fremd-User-Guard passiert.
    localStorage.setItem(
      'castel.auth.session',
      JSON.stringify({ userId: 'u1', email: 'u1@test.local', rolle: 'user' }),
    )
    const { runSync } = await import('../worker')
    await runSync({ token: null, apiBase: 'http://test.local' })

    const remaining = await getDb().outbox.toArray()
    expect(remaining.length).toBe(1)
    expect(remaining[0]?.syncedAt).not.toBeNull()
    expect(remaining[0]?.lastError).toBeNull()
  })

  it('einstellung global: Outbox-Item wird synced unter key#global', async () => {
    const e = einstellungPayload('artikelTypen', null, '[]')
    await getDb().outbox.add({
      id: neueUuid(),
      entity: 'einstellung',
      op: 'upsert',
      payload: JSON.stringify(e),
      createdAt: jetztIso(),
      syncedAt: null,
      attempts: 0,
      lastError: null,
      quarantinedAt: null,
      quarantineReason: null,
    })

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/api/sync/push') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({ accepted: ['artikelTypen#global'], conflicts: [], errors: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('/api/sync/snapshot')) {
        return new Response(
          JSON.stringify({
            serverTime: new Date().toISOString(),
            since: '1970-01-01T00:00:00.000Z',
            artikel: [],
            standorte: [],
            commission: [],
            buchungen: [],
            einstellungen: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.endsWith('/api/sync/status')) {
        return new Response(
          JSON.stringify({
            serverTime: new Date().toISOString(),
            counts: { artikel: 0, standorte: 0, commission: 0, buchungen: 0 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { runSync } = await import('../worker')
    await runSync({ token: null, apiBase: 'http://test.local' })

    const remaining = await getDb().outbox.toArray()
    expect(remaining[0]?.syncedAt).not.toBeNull()
  })

  it('Server-Validation-Error auf einstellung: Outbox-Item wird markiert (kein Endlos-Retry)', async () => {
    // Wenn der Server eine Einstellung ablehnt (z. B. unbekannter Key),
    // MUSS die Fehler-ID "key#userId" sein, sonst findet der Worker das
    // passende Outbox-Item nicht und pusht es endlos weiter bis QUARANTINE.
    const e = einstellungPayload('sprache', 'u1', 'en-US')
    await getDb().outbox.add({
      id: neueUuid(),
      entity: 'einstellung',
      op: 'upsert',
      payload: JSON.stringify(e),
      createdAt: jetztIso(),
      syncedAt: null,
      attempts: 0,
      lastError: null,
      quarantinedAt: null,
      quarantineReason: null,
    })

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/api/sync/push') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            accepted: [],
            conflicts: [],
            errors: [
              {
                id: 'sprache#u1',
                code: 'VALIDATION',
                message: 'einstellung.userId: fremde User-ID',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('/api/sync/snapshot')) {
        return new Response(
          JSON.stringify({
            serverTime: new Date().toISOString(),
            since: '1970-01-01T00:00:00.000Z',
            artikel: [],
            standorte: [],
            commission: [],
            buchungen: [],
            einstellungen: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.endsWith('/api/sync/status')) {
        return new Response(
          JSON.stringify({
            serverTime: new Date().toISOString(),
            counts: { artikel: 0, standorte: 0, commission: 0, buchungen: 0 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    // Session-User entspricht der Outbox-userId ('u1'), damit der Push
    // den Guard passiert und der Server-Ablehnungs-Pfad getestet wird.
    localStorage.setItem(
      'castel.auth.session',
      JSON.stringify({ userId: 'u1', email: 'u1@test.local', rolle: 'user' }),
    )
    const { runSync } = await import('../worker')
    await runSync({ token: null, apiBase: 'http://test.local' })

    const remaining = await getDb().outbox.toArray()
    expect(remaining.length).toBe(1)
    // Item ist NICHT synced, hat aber einen lastError, damit der User in
    // der UI sieht, was los ist — und der Worker nicht endlos weiterpusht.
    expect(remaining[0]?.syncedAt).toBeNull()
    expect(remaining[0]?.lastError).toContain('VALIDATION')
    expect(remaining[0]?.attempts).toBe(1)
  })

  it('Einstellung mit fremder userId wird ohne Session nicht gepusht, aber behalten', async () => {
    // Outbox-Item trägt userId 'u1', es ist aber kein Session-User
    // angemeldet (currentUserId = null). Ohne Session wissen wir nicht,
    // wem das Item gehört — es bleibt unangetastet im Outbox, wird aber
    // NICHT an den Server geschickt (der Server würde es ablehnen).
    const e = einstellungPayload('sprache', 'u1', 'en-US')
    await getDb().outbox.add({
      id: neueUuid(),
      entity: 'einstellung',
      op: 'upsert',
      payload: JSON.stringify(e),
      createdAt: jetztIso(),
      syncedAt: null,
      attempts: 0,
      lastError: null,
      quarantinedAt: null,
      quarantineReason: null,
    })

    let pushCalled = false
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/api/sync/push') && init?.method === 'POST') {
        pushCalled = true
        return new Response(
          JSON.stringify({ accepted: ['sprache#u1'], conflicts: [], errors: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('/api/sync/snapshot')) {
        return new Response(
          JSON.stringify({
            serverTime: new Date().toISOString(),
            since: '1970-01-01T00:00:00.000Z',
            artikel: [],
            standorte: [],
            commission: [],
            buchungen: [],
            einstellungen: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.endsWith('/api/sync/status')) {
        return new Response(
          JSON.stringify({
            serverTime: new Date().toISOString(),
            counts: { artikel: 0, standorte: 0, commission: 0, buchungen: 0 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { runSync } = await import('../worker')
    await runSync({ token: null, apiBase: 'http://test.local' })

    expect(pushCalled).toBe(false)
    const remaining = await getDb().outbox.toArray()
    expect(remaining.length).toBe(1)
    expect(remaining[0]?.syncedAt).toBeNull()
    // Kein Fehlereintrag: das Item ist "in Arbeit", nicht abgelehnt.
    expect(remaining[0]?.lastError).toBeNull()
  })

  it('fremde per-User-Einstellung wird beim User-Wechsel aus der Outbox entfernt', async () => {
    // Der neue User kann die Einstellung des alten Users nicht pushen
    // (der Server lehnt fremde userId ab). Das Item bliebe sonst für
    // immer als "vom Server abgelehnt" in der Diagnose stehen.
    const e = einstellungPayload('theme', 'u-alt', 'dark')
    await getDb().outbox.add({
      id: neueUuid(),
      entity: 'einstellung',
      op: 'upsert',
      payload: JSON.stringify(e),
      createdAt: jetztIso(),
      syncedAt: null,
      attempts: 0,
      lastError: null,
      quarantinedAt: null,
      quarantineReason: null,
    })

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/api/sync/push') && init?.method === 'POST') {
        return new Response(JSON.stringify({ accepted: [], conflicts: [], errors: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.includes('/api/sync/snapshot')) {
        return new Response(
          JSON.stringify({
            serverTime: new Date().toISOString(),
            since: '1970-01-01T00:00:00.000Z',
            artikel: [],
            standorte: [],
            commission: [],
            buchungen: [],
            einstellungen: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.endsWith('/api/sync/status')) {
        return new Response(
          JSON.stringify({
            serverTime: new Date().toISOString(),
            counts: { artikel: 0, standorte: 0, commission: 0, buchungen: 0 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    // Angemeldet als *anderer* User.
    localStorage.setItem(
      'castel.auth.session',
      JSON.stringify({ userId: 'u-neu', email: 'neu@test.local', rolle: 'user' }),
    )

    const { runSync } = await import('../worker')
    await runSync({ token: null, apiBase: 'http://test.local' })

    const remaining = await getDb().outbox.toArray()
    expect(remaining.length).toBe(0)
  })

  it('Einstellungs-Diagnose (stuckItems/quarantinedItems): payloadId ist key#userId, nicht leer', async () => {
    // In der Outbox-Diagnose war "payloadId" für Einstellungen leer —
    // das war verwirrend. Mit dem Fix zeigt es den echten Compound-Key.
    // Wir triggern den vollen Sync-Pfad: Server lehnt das Item ab, der
    // Worker füllt lastFailure.stuckItems und quarantinedItems.
    const e = einstellungPayload('sprache', 'u1', 'en-US')
    await getDb().outbox.add({
      id: neueUuid(),
      entity: 'einstellung',
      op: 'upsert',
      payload: JSON.stringify(e),
      createdAt: jetztIso(),
      syncedAt: null,
      attempts: 0,
      lastError: null,
      quarantinedAt: null,
      quarantineReason: null,
    })

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/api/sync/push') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            accepted: [],
            conflicts: [],
            errors: [
              {
                id: 'sprache#u1',
                code: 'VALIDATION',
                message: 'einstellung.userId: fremde User-ID',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('/api/sync/snapshot')) {
        return new Response(
          JSON.stringify({
            serverTime: new Date().toISOString(),
            since: '1970-01-01T00:00:00.000Z',
            artikel: [],
            standorte: [],
            commission: [],
            buchungen: [],
            einstellungen: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.endsWith('/api/sync/status')) {
        return new Response(
          JSON.stringify({
            serverTime: new Date().toISOString(),
            counts: { artikel: 0, standorte: 0, commission: 0, buchungen: 0 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    // Session-User entspricht der Outbox-userId ('u1'), damit der Push
    // den Guard passiert und der Server-Ablehnungs-Pfad getestet wird.
    localStorage.setItem(
      'castel.auth.session',
      JSON.stringify({ userId: 'u1', email: 'u1@test.local', rolle: 'user' }),
    )
    const { runSync, getSyncStatus } = await import('../worker')
    await runSync({ token: null, apiBase: 'http://test.local' })

    const st = getSyncStatus()
    expect(st.lastFailure).not.toBeNull()
    const stuckEinstellung = st.lastFailure?.stuckItems.find((s) => s.entity === 'einstellung')
    expect(stuckEinstellung?.payloadId).toBe('sprache#u1')
  })
})
