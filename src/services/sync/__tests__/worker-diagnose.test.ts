// Sync worker tests: Status, diagnostics, divergence and reconcile.
// Shared setup (fresh Dexie per test, worker state reset) lives in
// worker-setup.ts.

import { describe, expect, it, vi } from 'vitest'
import { getDb } from '../../../db/database'
import { jetztIso, neueUuid } from '../../../domain/ids'
import { getSyncStatus, type TableCounts } from '../worker'
import { artikelAnlage, buchungsAnlage, outboxAdd, standortAnlage } from './worker-setup'

describe('Sync — Status & Counts', () => {
  it('SyncStatus hat Felder für Server- und Lokal-Counts', () => {
    const st = getSyncStatus()
    expect(st).toHaveProperty('serverCounts')
    expect(st).toHaveProperty('localCounts')
    expect(st).toHaveProperty('serverTime')
    expect(st.serverCounts).toBeNull()
    expect(st.localCounts).toBeNull()
    expect(st.serverTime).toBeNull()
  })

  it('TableCounts-Form: artikel/standorte/commission/buchungen', () => {
    const counts: TableCounts = { artikel: 1, standorte: 2, commission: 3, buchungen: 4 }
    expect(counts.artikel).toBe(1)
    expect(counts.standorte).toBe(2)
    expect(counts.commission).toBe(3)
    expect(counts.buchungen).toBe(4)
  })

  it('Lokale Counts werden korrekt gezählt', async () => {
    await getDb().artikel.add(artikelAnlage(neueUuid(), 'A'))
    await getDb().artikel.add(artikelAnlage(neueUuid(), 'B'))
    await getDb().standorte.add(standortAnlage(neueUuid(), 'L1'))
    await getDb().buchungen.add(buchungsAnlage(neueUuid(), 'a1', 's1', 5))

    const lokal = {
      artikel: await getDb().artikel.count(),
      standorte: await getDb().standorte.count(),
      commission: await getDb().commission.count(),
      buchungen: await getDb().buchungen.count(),
    }
    expect(lokal).toEqual({ artikel: 2, standorte: 1, commission: 0, buchungen: 1 })
  })
})

describe('Sync — Diagnose (lastFailure)', () => {
  it('5xx füllt lastFailure mit status, code, source und retryAfterMs', async () => {
    // Outbox-Item anlegen, damit der Push-Handler überhaupt zum Server geht.
    await outboxAdd('artikel', 'create', artikelAnlage(neueUuid(), 'A1'))
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/api/sync/push')) {
        return new Response('Bad Gateway', {
          status: 502,
          headers: { 'Retry-After': '30' },
        })
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { runSync, getSyncStatus } = await import('../worker')
    await runSync({ token: null, apiBase: 'http://test.local' })

    const st = getSyncStatus()
    expect(st.lastFailure).not.toBeNull()
    expect(st.lastFailure?.source).toBe('push')
    expect(st.lastFailure?.status).toBe(502)
    expect(st.lastFailure?.code).toBe('origin-unavailable')
    expect(st.lastFailure?.retryAfterMs).toBe(30_000)
    expect(st.lastFailure?.message).toContain('502')
  })

  it('Netzwerk-Fehler markiert lastFailure mit source=network', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    })
    vi.stubGlobal('fetch', fetchMock)

    const { runSync, getSyncStatus } = await import('../worker')
    await runSync({ token: null, apiBase: 'http://test.local' })

    const st = getSyncStatus()
    expect(st.lastFailure).not.toBeNull()
    expect(st.lastFailure?.source).toBe('network')
    expect(st.lastFailure?.status).toBeNull()
    expect(st.lastFailure?.code).toBe('NETWORK')
  })

  it('Server-Rejects füllen lastFailure mit sampleErrors + rejectedItems', async () => {
    const a1 = artikelAnlage(neueUuid(), 'A1')
    const a2 = artikelAnlage(neueUuid(), 'A2')
    await outboxAdd('artikel', 'create', a1)
    await outboxAdd('artikel', 'create', a2)

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/api/sync/push') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            accepted: [],
            conflicts: [],
            errors: [
              { id: a1.id, code: 'NEGATIVE_BESTAND', message: 'aktuell 0, angefordert 5' },
              { id: a2.id, code: 'UNBEKANNTE_REFERENZ', message: 'artikel unbekannt' },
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

    const { runSync, getSyncStatus } = await import('../worker')
    await runSync({ token: null, apiBase: 'http://test.local' })

    const st = getSyncStatus()
    expect(st.lastFailure).not.toBeNull()
    expect(st.lastFailure?.source).toBe('push')
    expect(st.lastFailure?.code).toBe('PARTIAL_REJECTED')
    expect(st.lastFailure?.rejectedItems).toBe(2)
    expect(st.lastFailure?.sampleErrors.length).toBe(2)
    expect(st.lastFailure?.sampleErrors[0]?.code).toBe('NEGATIVE_BESTAND')
    expect(st.lastFailure?.stuckItems.length).toBe(2)
  })

  it('Erfolgreicher Sync setzt lastFailure zurück auf null', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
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

    const { runSync, getSyncStatus } = await import('../worker')
    await runSync({ token: null, apiBase: 'http://test.local' })

    expect(getSyncStatus().lastFailure).toBeNull()
    expect(getSyncStatus().lastError).toBeNull()
  })
})

describe('Sync — skipped & reconcile', () => {
  function syncResponse(overrides: Record<string, unknown>): Response {
    return new Response(
      JSON.stringify({
        serverTime: new Date().toISOString(),
        counts: { artikel: 0, standorte: 0, commission: 0, buchungen: 0 },
        ...overrides,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  }

  it('behandelt server-skipped Items wie akzeptiert (Outbox wird synced)', async () => {
    const id = neueUuid()
    await outboxAdd('buchung', 'create', {
      id,
      artikelId: neueUuid(),
      standortId: neueUuid(),
      typ: 'einlagerung',
      menge: 1,
    } as unknown)

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = init?.method ?? 'GET'
      if (url.endsWith('/api/sync/push') && method === 'POST') {
        return syncResponse({
          accepted: [],
          skipped: [{ id, reason: 'DUPLICATE_ID' }],
          conflicts: [],
          errors: [],
        })
      }
      if (url.includes('/api/sync/snapshot')) {
        return syncResponse({
          since: '1970-01-01T00:00:00.000Z',
          artikel: [],
          standorte: [],
          commission: [],
          buchungen: [],
          einstellungen: [],
        })
      }
      if (url.endsWith('/api/sync/status')) {
        return syncResponse({
          counts: { artikel: 0, standorte: 0, commission: 0, buchungen: 1 },
        })
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { runSync, getSyncStatus } = await import('../worker')
    await runSync({ token: null, apiBase: 'http://test.local' })

    const items = await getDb().outbox.toArray()
    expect(items).toHaveLength(1)
    expect(items[0]?.syncedAt).not.toBeNull()
    expect(getSyncStatus().pending).toBe(0)
  })

  it('markiert lokal vorhandene, serverseitig fehlende Buchungen als nicht gespeichert', async () => {
    const b = buchungsAnlage(neueUuid(), neueUuid(), neueUuid(), 1)
    await getDb().buchungen.add(b)
    const reconcileCalls: string[][] = []

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = init?.method ?? 'GET'
      if (url.includes('/api/sync/snapshot')) {
        return syncResponse({
          since: '1970-01-01T00:00:00.000Z',
          artikel: [],
          standorte: [],
          commission: [],
          buchungen: [],
          einstellungen: [],
        })
      }
      if (url.endsWith('/api/sync/reconcile') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { ids: string[] }
        reconcileCalls.push(body.ids)
        return new Response(JSON.stringify({ present: [], missing: body.ids }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.endsWith('/api/sync/status')) {
        return syncResponse({
          counts: { artikel: 0, standorte: 0, commission: 0, buchungen: 0 },
        })
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { runSync } = await import('../worker')
    await runSync({ token: null, apiBase: 'http://test.local' })

    expect(reconcileCalls).toEqual([[b.id]])
    const stored = await getDb().buchungen.get(b.id)
    expect(stored?.nichtGespeichert).toBe(true)
    expect(stored?.skipReason).toBe('SERVER_MISSING')
    expect(stored?.serverVerworfenAt).toBeTruthy()
  })

  it('entfernt das Flag wieder, wenn der Server die Buchung doch kennt', async () => {
    const b = { ...buchungsAnlage(neueUuid(), neueUuid(), neueUuid(), 1), nichtGespeichert: true }
    await getDb().buchungen.add(b)

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = init?.method ?? 'GET'
      if (url.includes('/api/sync/snapshot')) {
        return syncResponse({
          since: '1970-01-01T00:00:00.000Z',
          artikel: [],
          standorte: [],
          commission: [],
          buchungen: [b],
          einstellungen: [],
        })
      }
      if (url.endsWith('/api/sync/reconcile') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { ids: string[] }
        return new Response(JSON.stringify({ present: body.ids, missing: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.endsWith('/api/sync/status')) {
        return syncResponse({
          counts: { artikel: 0, standorte: 0, commission: 0, buchungen: 1 },
        })
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { runSync } = await import('../worker')
    await runSync({ token: null, apiBase: 'http://test.local' })

    const stored = await getDb().buchungen.get(b.id)
    expect(stored?.nichtGespeichert).toBe(false)
    expect(stored?.skipReason).toBeNull()
  })

  it('fetchWithTimeout bricht auch dann ab, wenn fetch das Signal ignoriert', async () => {
    vi.useFakeTimers()
    try {
      vi.stubGlobal(
        'fetch',
        vi.fn(() => new Promise<Response>(() => {})),
      )
      const { fetchWithTimeout, SyncTimeoutError } = await import('../worker')
      const p = fetchWithTimeout('http://test.local/slow', {}, 50)
      const expectation = expect(p).rejects.toBeInstanceOf(SyncTimeoutError)
      await vi.advanceTimersByTimeAsync(60)
      await expectation
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Sync — Fehlerdiagnose', () => {
  it('refreshStatus löscht die Fehlermeldung eines fehlgeschlagenen Syncs nicht', async () => {
    await outboxAdd('artikel', 'create', artikelAnlage(neueUuid(), 'A1'))
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )
    const { runSync, refreshStatus, getSyncStatus } = await import('../worker')
    await runSync({ token: null, apiBase: 'http://test.local' })
    expect(getSyncStatus().status).toBe('offline')
    expect(getSyncStatus().lastError).toContain('Failed to fetch')

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              serverTime: new Date().toISOString(),
              counts: { artikel: 0, standorte: 0, commission: 0, buchungen: 0 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
      ),
    )
    await refreshStatus({ token: null, apiBase: 'http://test.local' })

    expect(getSyncStatus().status).toBe('offline')
    expect(getSyncStatus().lastError).toContain('Failed to fetch')
  })
})

describe('Sync — Divergenz-Diagnose', () => {
  function snapshotResponse(): Response {
    return new Response(
      JSON.stringify({
        serverTime: new Date().toISOString(),
        since: '1970-01-01T00:00:00.000Z',
        artikel: [],
        standorte: [],
        commission: [],
        buchungen: [],
        einstellungen: [],
        mindestbestandEreignisse: [],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  }

  function statusResponse(artikelCount: number): Response {
    return new Response(
      JSON.stringify({
        serverTime: new Date().toISOString(),
        counts: {
          artikel: artikelCount,
          standorte: 0,
          commission: 0,
          buchungen: 0,
          hersteller: 0,
          artikelStandortMindestbestand: 0,
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  }

  it('listet local-only Artikel und eskaliert nach 3 Läufen zum Fehler', async () => {
    const a1 = artikelAnlage(neueUuid(), 'Nur lokal A1')
    const a2 = artikelAnlage(neueUuid(), 'Nur lokal A2')
    await getDb().artikel.bulkAdd([a1, a2])

    let serverArtikel = 0
    const reportCalls: Array<{ code?: string }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString()
        const method = init?.method ?? 'GET'
        if (url.includes('/api/sync/snapshot')) return snapshotResponse()
        if (url.endsWith('/api/sync/sync-error-report') && method === 'POST') {
          reportCalls.push(JSON.parse(String(init?.body)) as { code?: string })
          return new Response(JSON.stringify({ id: 'r1', createdAt: new Date().toISOString() }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        if (url.endsWith('/api/sync/reconcile') && method === 'POST') {
          const body = JSON.parse(String(init?.body)) as { entity?: string; ids: string[] }
          return new Response(
            JSON.stringify({ entity: body.entity, present: [], missing: body.ids }),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            },
          )
        }
        if (url.endsWith('/api/sync/status')) return statusResponse(serverArtikel)
        return new Response('not found', { status: 404 })
      }),
    )

    const { runSync, getSyncStatus } = await import('../worker')

    await runSync({ token: null, apiBase: 'http://test.local' })
    await new Promise((r) => setTimeout(r, 20))
    let st = getSyncStatus()
    // Erster Lauf: Diagnose ist da, aber noch kein harter Fehler.
    expect(st.status).toBe('idle')
    // Noch nicht eskaliert -> kein Fehler-Report an den Server.
    expect(reportCalls).toHaveLength(0)
    expect(st.lastFailure?.code).toBe('UNRESOLVED_DIVERGENCE')
    expect(st.lastFailure?.source).toBe('counts')
    expect(st.lastFailure?.divergence?.localOnlyTotal).toBe(2)
    expect(st.lastFailure?.divergence?.streak).toBe(1)
    expect(st.lastFailure?.divergence?.localOnly.map((r) => r.label).sort()).toEqual([
      'Nur lokal A1',
      'Nur lokal A2',
    ])
    // Die Fehleranalyse liegt immer im Status — nicht nur im Fehlerfall.
    expect(st.diagnostics?.localOnlyTotal).toBe(2)
    expect(st.diagnostics?.divergent).toBe(true)
    expect(st.diagnostics?.findings.some((f) => f.level === 'error')).toBe(true)

    await runSync({ token: null, apiBase: 'http://test.local' })
    expect(getSyncStatus().lastFailure?.divergence?.streak).toBe(2)
    expect(getSyncStatus().status).toBe('idle')

    await runSync({ token: null, apiBase: 'http://test.local' })
    await new Promise((r) => setTimeout(r, 20))
    st = getSyncStatus()
    expect(st.status).toBe('error')
    expect(st.lastErrorCode).toBe('UNRESOLVED_DIVERGENCE')
    expect(st.lastFailure?.divergence?.streak).toBe(3)
    expect(st.lastError).toContain('nur lokal vorhanden')
    // Eskalierte Divergenz muss als Fehler-Report beim Server landen.
    expect(reportCalls).toHaveLength(1)
    expect(reportCalls[0]?.code).toBe('UNRESOLVED_DIVERGENCE')

    // Sobald der Server die Zeilen doch kennt, verschwindet die Diagnose.
    serverArtikel = 2
    await runSync({ token: null, apiBase: 'http://test.local' })
    st = getSyncStatus()
    expect(st.status).toBe('idle')
    expect(st.lastFailure).toBeNull()
    expect(st.lastError).toBeNull()
    expect(st.diagnostics?.divergent).toBe(false)
  })

  it('meldet einen alten Server (ohne entity-Echo) statt falscher local-only-Daten', async () => {
    const a1 = artikelAnlage(neueUuid(), 'Nur lokal A1')
    await getDb().artikel.add(a1)

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString()
        const method = init?.method ?? 'GET'
        if (url.includes('/api/sync/snapshot')) return snapshotResponse()
        if (url.endsWith('/api/sync/reconcile') && method === 'POST') {
          const body = JSON.parse(String(init?.body)) as { entity?: string; ids: string[] }
          // Alter Server: kein entity-Echo, prüft nur Buchungen.
          return new Response(JSON.stringify({ present: [], missing: body.ids }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        if (url.endsWith('/api/sync/status')) return statusResponse(0)
        return new Response('not found', { status: 404 })
      }),
    )

    const { runSync, getSyncStatus } = await import('../worker')
    await runSync({ token: null, apiBase: 'http://test.local' })

    const st = getSyncStatus()
    expect(st.diagnostics?.idCheckUnsupported).toBe(true)
    // Keine falschen local-only-Daten melden.
    expect(st.diagnostics?.localOnlyTotal).toBe(0)
    expect(st.diagnostics?.findings.some((f) => f.text.includes('ID-Prüfung noch nicht'))).toBe(
      true,
    )
  })

  it('runDiagnostics liefert Findings und aktualisiert den Status', async () => {
    const a1 = artikelAnlage(neueUuid(), 'Nur lokal A1')
    await getDb().artikel.add(a1)

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString()
        const method = init?.method ?? 'GET'
        if (url.endsWith('/api/sync/reconcile') && method === 'POST') {
          const body = JSON.parse(String(init?.body)) as { entity?: string; ids: string[] }
          return new Response(
            JSON.stringify({ entity: body.entity, present: [], missing: body.ids }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        if (url.endsWith('/api/sync/status')) return statusResponse(0)
        return new Response('not found', { status: 404 })
      }),
    )

    const { runDiagnostics, getSyncStatus } = await import('../worker')
    const diag = await runDiagnostics({ token: null, apiBase: 'http://test.local' })

    expect(diag.localOnlyTotal).toBe(1)
    expect(diag.findings.length).toBeGreaterThan(0)
    expect(getSyncStatus().diagnostics?.localOnlyTotal).toBe(1)
  })
})

describe('Sync — Geister-Bereinigung', () => {
  /** Snapshot-Antwort ohne Daten (der Server liefert nichts Neues). */
  function snapshotResponse(): Response {
    return new Response(
      JSON.stringify({
        serverTime: new Date().toISOString(),
        since: '1970-01-01T00:00:00.000Z',
        artikel: [],
        standorte: [],
        commission: [],
        buchungen: [],
        einstellungen: [],
        mindestbestandEreignisse: [],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  }

  function statusResponse(counts: Partial<TableCounts>): Response {
    return new Response(
      JSON.stringify({
        serverTime: new Date().toISOString(),
        counts: {
          artikel: 0,
          standorte: 0,
          commission: 0,
          buchungen: 0,
          hersteller: 0,
          artikelStandortMindestbestand: 0,
          ...counts,
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  }

  /**
   * Mock des Servers: `serverArtikel` sind die Artikel-IDs, die der Server
   * kennt — alles andere wurde auf einem anderen Gerät gelöscht.
   */
  function fetchMock(opts: {
    serverArtikel: string[]
    /** Paare (artikelId#standortId), die der Server kennt. */
    serverPaare?: string[]
    /** Anzahl der Mindestbestand-Konfigurationen auf dem Server. */
    serverPaareAnzahl?: number
    /** Alter Server: antwortet ohne `entity`-Echo. */
    ohneEcho?: boolean
  }) {
    return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = init?.method ?? 'GET'
      if (url.includes('/api/sync/snapshot')) return snapshotResponse()
      // Leerer Push-Erfolg: kein Item wird angenommen, abgelehnt oder
      // konflikiert — die Outbox-Einträge bleiben "in Arbeit" stehen und
      // dürfen von der Geister-Bereinigung nicht angefasst werden.
      if (url.endsWith('/api/sync/push') && method === 'POST') {
        return new Response(
          JSON.stringify({ accepted: [], skipped: [], conflicts: [], errors: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.endsWith('/api/sync/reconcile') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { entity?: string; ids: string[] }
        let present: string[] = []
        if (body.entity === 'artikel') {
          present = body.ids.filter((id) => opts.serverArtikel.includes(id))
        } else if (body.entity === 'artikel_standort_mindestbestand') {
          present = body.ids.filter((id) => (opts.serverPaare ?? []).includes(id))
        }
        const payload: Record<string, unknown> = {
          present,
          missing: body.ids.filter((id) => !present.includes(id)),
        }
        if (!opts.ohneEcho) payload['entity'] = body.entity
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.endsWith('/api/sync/status')) {
        return statusResponse({
          artikel: opts.serverArtikel.length,
          artikelStandortMindestbestand: opts.serverPaareAnzahl ?? 0,
        })
      }
      return new Response('not found', { status: 404 })
    })
  }

  it('entfernt lokal-only Artikel, die der Server nicht (mehr) kennt', async () => {
    const bekannt = artikelAnlage(neueUuid(), 'Server kennt das')
    const geist = artikelAnlage(neueUuid(), 'Auf anderem Gerät gelöscht')
    await getDb().artikel.bulkAdd([bekannt, geist])

    vi.stubGlobal('fetch', fetchMock({ serverArtikel: [bekannt.id] }))

    const { runSync, getSyncStatus } = await import('../worker')
    await runSync({ token: null, apiBase: 'http://test.local' })

    // Der Geist ist weg, der dem Server bekannte Artikel bleibt.
    expect(await getDb().artikel.get(geist.id)).toBeUndefined()
    expect(await getDb().artikel.get(bekannt.id)).toBeDefined()
    // Keine Divergenz mehr — der Sync ist wieder konsistent.
    expect(getSyncStatus().status).toBe('idle')
    expect(getSyncStatus().lastFailure).toBeNull()
  })

  it('behält Artikel, die noch in der Outbox liegen', async () => {
    const bekannt = artikelAnlage(neueUuid(), 'Server kennt das')
    const wartend = artikelAnlage(neueUuid(), 'Noch nicht gepusht')
    const geist = artikelAnlage(neueUuid(), 'Auf anderem Gerät gelöscht')
    await getDb().artikel.bulkAdd([bekannt, wartend, geist])
    await getDb().outbox.add({
      id: neueUuid(),
      entity: 'artikel',
      op: 'create',
      payload: JSON.stringify(wartend),
      createdAt: jetztIso(),
      syncedAt: null,
      attempts: 0,
      lastError: null,
      quarantinedAt: null,
      quarantineReason: null,
    })

    // Der Server kennt nur den ersten Artikel.
    vi.stubGlobal('fetch', fetchMock({ serverArtikel: [bekannt.id] }))

    const { runSync } = await import('../worker')
    await runSync({ token: null, apiBase: 'http://test.local' })

    // Der wartende Artikel bleibt (er ist "in Arbeit"), der Geist ist weg.
    expect(await getDb().artikel.get(wartend.id)).toBeDefined()
    expect(await getDb().artikel.get(geist.id)).toBeUndefined()
  })

  it('löscht die Mindestbestand-Konfiguration eines gelöschten Artikels mit', async () => {
    const bekannt = artikelAnlage(neueUuid(), 'Server kennt das')
    const geist = artikelAnlage(neueUuid(), 'Gelöscht')
    const standortId = neueUuid()
    await getDb().artikel.bulkAdd([bekannt, geist])
    await getDb().artikelStandortMindestbestaende.add({
      artikelId: geist.id,
      standortId,
      mindestbestand: 5,
      geaendertAm: jetztIso(),
      erstelltAm: jetztIso(),
    })

    vi.stubGlobal('fetch', fetchMock({ serverArtikel: [bekannt.id] }))

    const { runSync } = await import('../worker')
    await runSync({ token: null, apiBase: 'http://test.local' })

    expect(await getDb().artikel.get(geist.id)).toBeUndefined()
    expect(
      await getDb().artikelStandortMindestbestaende.get([geist.id, standortId]),
    ).toBeUndefined()
  })

  it('entfernt Mindestbestand-Paare, die der Server nicht kennt', async () => {
    const unbekannt = { artikelId: neueUuid(), standortId: neueUuid() }
    const bekannt = { artikelId: neueUuid(), standortId: neueUuid() }
    await getDb().artikelStandortMindestbestaende.bulkAdd([
      {
        artikelId: unbekannt.artikelId,
        standortId: unbekannt.standortId,
        mindestbestand: 3,
        geaendertAm: jetztIso(),
        erstelltAm: jetztIso(),
      },
      // Zweites Paar, das der Server kennt — es bleibt stehen.
      {
        artikelId: bekannt.artikelId,
        standortId: bekannt.standortId,
        mindestbestand: 4,
        geaendertAm: jetztIso(),
        erstelltAm: jetztIso(),
      },
    ])

    vi.stubGlobal(
      'fetch',
      fetchMock({
        serverArtikel: [],
        serverPaare: [`${bekannt.artikelId}#${bekannt.standortId}`],
        serverPaareAnzahl: 1,
      }),
    )

    const { runSync } = await import('../worker')
    await runSync({ token: null, apiBase: 'http://test.local' })

    expect(
      await getDb().artikelStandortMindestbestaende.get([
        unbekannt.artikelId,
        unbekannt.standortId,
      ]),
    ).toBeUndefined()
    expect(
      await getDb().artikelStandortMindestbestaende.get([bekannt.artikelId, bekannt.standortId]),
    ).toBeDefined()
  })

  it('löscht nichts, wenn der Server die Entitäts-Prüfung nicht unterstützt', async () => {
    const bekannt = artikelAnlage(neueUuid(), 'Server kennt das')
    const geist = artikelAnlage(neueUuid(), 'Bleibt')
    await getDb().artikel.bulkAdd([bekannt, geist])

    // Alter Server: antwortet ohne `entity`-Echo.
    vi.stubGlobal('fetch', fetchMock({ serverArtikel: [bekannt.id], ohneEcho: true }))

    const { runSync } = await import('../worker')
    await runSync({ token: null, apiBase: 'http://test.local' })

    expect(await getDb().artikel.get(geist.id)).toBeDefined()
  })

  it('löscht nichts, wenn der Server komplett leer ist (Reseed-Weg bleibt offen)', async () => {
    const lokal = artikelAnlage(neueUuid(), 'Lokal, Server leer')
    await getDb().artikel.add(lokal)

    // Server kennt 0 Artikel → das ist der "Server wurde geleert"-Fall:
    // hier darf die Bereinigung NICHT löschen, sonst ist die einzige
    // Kopie der Daten weg (Reseed: "Server aus lokalen Daten aufbauen").
    vi.stubGlobal('fetch', fetchMock({ serverArtikel: [] }))

    const { runSync } = await import('../worker')
    await runSync({ token: null, apiBase: 'http://test.local' })

    expect(await getDb().artikel.get(lokal.id)).toBeDefined()
  })
})
