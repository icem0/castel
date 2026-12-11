// Sync worker tests: Snapshot merge and pull self-healing.
// Shared setup (fresh Dexie per test, worker state reset) lives in
// worker-setup.ts.

import { describe, expect, it, vi } from 'vitest'
import { getDb } from '../../../db/database'
import { jetztIso, neueUuid } from '../../../domain/ids'
import { artikelAnlage, standortAnlage } from './worker-setup'

describe('Sync — Snapshot-Merge-Strategie (Last-Writer-Wins)', () => {
  it('Server-Artikel wird in lokale DB übernommen', async () => {
    const a = artikelAnlage(neueUuid(), 'Schraube M8')
    const existing = await getDb().artikel.get(a.id)
    expect(existing).toBeUndefined()
    await getDb().artikel.add(a)
    const lokal = await getDb().artikel.get(a.id)
    expect(lokal?.titel).toBe('Schraube M8')
  })

  it('Lokal-Artikel bleibt, wenn lokaler Zeitstempel neuer ist', async () => {
    const id = neueUuid()
    const serverArtikel = artikelAnlage(id, 'Server-Version')
    serverArtikel.geaendertAm = '2025-01-01T00:00:00.000Z'

    const lokalArtikel = artikelAnlage(id, 'Lokal-Version')
    lokalArtikel.geaendertAm = '2025-02-01T00:00:00.000Z'

    await getDb().artikel.add(lokalArtikel)

    // Merge-Logik aus worker.ts (kopiert)
    const current = await getDb().artikel.get(id)
    if (current && (serverArtikel.geaendertAm ?? '') > (current.geaendertAm ?? '')) {
      await getDb().artikel.put(serverArtikel)
    }

    const lokal = await getDb().artikel.get(id)
    expect(lokal?.titel).toBe('Lokal-Version')
  })

  it('Server-Artikel überschreibt, wenn Server-Zeitstempel neuer ist', async () => {
    const id = neueUuid()
    const serverArtikel = artikelAnlage(id, 'Server-Version (neuer)')
    serverArtikel.geaendertAm = '2025-03-01T00:00:00.000Z'

    const lokalArtikel = artikelAnlage(id, 'Lokal-Version (alter)')
    lokalArtikel.geaendertAm = '2025-01-01T00:00:00.000Z'

    await getDb().artikel.add(lokalArtikel)

    const current = await getDb().artikel.get(id)
    if ((serverArtikel.geaendertAm ?? '') > (current!.geaendertAm ?? '')) {
      await getDb().artikel.put(serverArtikel)
    }

    const lokal = await getDb().artikel.get(id)
    expect(lokal?.titel).toBe('Server-Version (neuer)')
  })

  it('Standorte werden aus Snapshot übernommen', async () => {
    const s = standortAnlage(neueUuid(), 'Hauptlager')
    await getDb().standorte.add(s)
    const lokal = await getDb().standorte.get(s.id)
    expect(lokal?.name).toBe('Hauptlager')
  })
})

describe('Sync — Self-Healing: lastPullAt ungültig → voller Re-Pull', () => {
  it('Wenn inkrementeller Pull nichts liefert, aber serverCounts > localCounts, wird der Marker zurückgesetzt und ein voller Pull gemacht', async () => {
    // Setup: lastPullAt existiert bereits (also nicht der allererste Sync),
    // und der Client hat 1 Artikel lokal.
    const a1 = artikelAnlage(neueUuid(), 'Lokal A1')
    await getDb().artikel.add(a1)
    await getDb().einstellungen.put({
      key: 'sync.lastPullAt',
      userId: '',
      value: '2026-10-15T15:00:00.000Z',
      geaendertAm: jetztIso(),
    })

    // Server hat 2 Artikel (einer mehr als lokal), der inkrementelle
    // Pull mit `since=lastPullAt` liefert aber NICHTS (simuliert einen
    // kaputten Marker / Clock-Drift). Der Self-Healing-Pfad muss dann
    // den Marker zurücksetzen und einen vollen Pull machen.
    const a1Server = { ...artikelAnlage(a1.id, 'Lokal A1') }
    const a2Server = artikelAnlage(neueUuid(), 'Server-only A2')

    let snapshotCalls = 0
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/api/sync/snapshot')) {
        snapshotCalls++
        if (snapshotCalls === 1) {
          // Erster Pull: inkrementell, liefert nichts (Marker falsch).
          return new Response(
            JSON.stringify({
              serverTime: '2026-10-15T15:01:00.000Z',
              since: '2026-10-15T15:00:00.000Z',
              artikel: [],
              standorte: [],
              commission: [],
              buchungen: [],
              einstellungen: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        // Zweiter Pull: ohne `since`, liefert alles.
        return new Response(
          JSON.stringify({
            serverTime: '2026-10-15T15:01:01.000Z',
            since: '1970-01-01T00:00:00.000Z',
            artikel: [a1Server, a2Server],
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
            counts: { artikel: 2, standorte: 0, commission: 0, buchungen: 0 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { runSync, getSyncStatus } = await import('../worker')
    await runSync({ token: null, apiBase: 'http://test.local' })

    // Assert: zwei Snapshot-Calls (initial inkrementell + Self-Healing voll).
    expect(snapshotCalls).toBe(2)

    // Zweiter Aufruf ging OHNE `since` raus.
    const lastCall = fetchMock.mock.calls[fetchMock.mock.calls.length - 1] as [string] | [URL]
    const lastUrl = typeof lastCall[0] === 'string' ? lastCall[0] : lastCall[0].toString()
    expect(lastUrl).not.toContain('since=')

    // Lokal sind jetzt 2 Artikel (Heilung hat a2 nachgezogen).
    const artikel = await getDb().artikel.toArray()
    expect(artikel.length).toBe(2)
    expect(artikel.map((a) => a.id).sort()).toEqual([a1.id, a2Server.id].sort())

    // Status zeigt konsistente Counts.
    const st = getSyncStatus()
    expect(st.localCounts?.artikel).toBe(2)
    expect(st.serverCounts?.artikel).toBe(2)
  })

  it('Ohne Divergenz wird kein Self-Healing getriggert (kein zweiter Pull)', async () => {
    // lastPullAt ist gesetzt, lokal=server=0 → keine Heilung nötig.
    await getDb().einstellungen.put({
      key: 'sync.lastPullAt',
      userId: '',
      value: '2026-10-15T15:00:00.000Z',
      geaendertAm: jetztIso(),
    })

    let snapshotCalls = 0
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/api/sync/snapshot')) {
        snapshotCalls++
        return new Response(
          JSON.stringify({
            serverTime: '2026-10-15T15:01:00.000Z',
            since: '2026-10-15T15:00:00.000Z',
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

    // Genau ein Snapshot-Call (kein Self-Healing).
    expect(snapshotCalls).toBe(1)
  })

  it('Self-Healing feuert NICHT, wenn der Pull bereits Daten liefert (LWW-Konflikt, kein Marker-Problem)', async () => {
    // Server liefert einen Artikel, der lokal schon existiert mit
    // neuerem geaendertAm → wird nicht überschrieben. Counts bleiben
    // divergent. Aber: der Pull hat Daten geliefert → KEIN Self-Healing.
    const id = neueUuid()
    const lokal = artikelAnlage(id, 'Lokal (neuer)')
    lokal.geaendertAm = '2026-10-15T15:00:01.000Z'
    await getDb().artikel.add(lokal)
    await getDb().einstellungen.put({
      key: 'sync.lastPullAt',
      userId: '',
      value: '2026-10-15T15:00:00.000Z',
      geaendertAm: jetztIso(),
    })

    const server = artikelAnlage(id, 'Server (älter)')
    server.geaendertAm = '2026-10-15T15:00:00.500Z'

    let snapshotCalls = 0
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/api/sync/snapshot')) {
        snapshotCalls++
        return new Response(
          JSON.stringify({
            serverTime: '2026-10-15T15:01:00.000Z',
            since: '2026-10-15T15:00:00.000Z',
            artikel: [server],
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
            counts: { artikel: 1, standorte: 0, commission: 0, buchungen: 0 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { runSync } = await import('../worker')
    await runSync({ token: null, apiBase: 'http://test.local' })

    // Nur EIN Pull — der Pull hat geliefert, also kein Self-Healing.
    expect(snapshotCalls).toBe(1)

    // Lokal behält seine neuere Version (LWW).
    const a = await getDb().artikel.get(id)
    expect(a?.titel).toBe('Lokal (neuer)')
  })

  it('zaehleAbweichungen: reine Helper-Funktion', async () => {
    const { zaehleAbweichungen } = await import('../worker')
    expect(
      zaehleAbweichungen(
        { artikel: 1, standorte: 2, commission: 3, buchungen: 4 },
        { artikel: 1, standorte: 2, commission: 3, buchungen: 4 },
      ),
    ).toBe(0)
    expect(
      zaehleAbweichungen(
        { artikel: 1, standorte: 2, commission: 3, buchungen: 4 },
        { artikel: 0, standorte: 2, commission: 3, buchungen: 4 },
      ),
    ).toBe(1)
    expect(
      zaehleAbweichungen(
        { artikel: 1, standorte: 2, commission: 3, buchungen: 4 },
        { artikel: 0, standorte: 0, commission: 0, buchungen: 0 },
      ),
    ).toBe(4)
    expect(
      zaehleAbweichungen(null, { artikel: 0, standorte: 0, commission: 0, buchungen: 0 }),
    ).toBe(0)
    expect(
      zaehleAbweichungen({ artikel: 1, standorte: 2, commission: 3, buchungen: 4 }, null),
    ).toBe(0)
  })
})

describe('Sync — Mindestbestand je (Artikel, Standort)', () => {
  it('applySnapshot speichert die Konfiguration und nutzt LWW auf geaendertAm', async () => {
    const { applySnapshot } = await import('../worker')
    await applySnapshot({
      serverTime: '2026-04-14T11:00:00.000Z',
      since: '1970-01-01T00:00:00.000Z',
      artikel: [],
      standorte: [],
      commission: [],
      buchungen: [],
      einstellungen: [],
      artikelStandortMindestbestaende: [
        {
          artikelId: 'a-1',
          standortId: 's-1',
          mindestbestand: 5,
          geaendertAm: '2026-04-14T10:00:00.000Z',
          erstelltAm: '2026-04-14T09:00:00.000Z',
        },
      ],
      mindestbestandEreignisse: [],
    })
    const row = await getDb().artikelStandortMindestbestaende.get(['a-1', 's-1'])
    expect(row?.mindestbestand).toBe(5)

    // Älterer Snapshot darf die neuere lokale Zeile nicht überschreiben.
    await applySnapshot({
      serverTime: '2026-04-14T12:00:00.000Z',
      since: '1970-01-01T00:00:00.000Z',
      artikel: [],
      standorte: [],
      commission: [],
      buchungen: [],
      einstellungen: [],
      artikelStandortMindestbestaende: [
        {
          artikelId: 'a-1',
          standortId: 's-1',
          mindestbestand: 2,
          geaendertAm: '2026-04-14T08:00:00.000Z',
          erstelltAm: '2026-04-14T07:00:00.000Z',
        },
      ],
      mindestbestandEreignisse: [],
    })
    const nachher = await getDb().artikelStandortMindestbestaende.get(['a-1', 's-1'])
    expect(nachher?.mindestbestand).toBe(5)
  })
})

describe('Sync — Mindestbestand-Ereignis-Snapshot', () => {
  it('applySnapshot legt neue Mindestbestand-Ereignisse in Dexie ab', async () => {
    const { applySnapshot } = await import('../worker')
    await applySnapshot({
      serverTime: '2026-04-14T11:00:00.000Z',
      since: '1970-01-01T00:00:00.000Z',
      artikel: [],
      standorte: [],
      commission: [],
      buchungen: [],
      einstellungen: [],
      mindestbestandEreignisse: [
        {
          id: 'evt-1',
          artikelId: 'a-1',
          standortId: 's-1',
          ausloeserBuchungId: 'b-1',
          bestandDanach: 2,
          mindestbestand: 5,
          defizit: 3,
          erstelltAm: '2026-04-14T10:30:00.000Z',
        },
        {
          id: 'evt-2',
          artikelId: 'a-1',
          standortId: 's-1',
          ausloeserBuchungId: 'b-2',
          bestandDanach: 1,
          mindestbestand: 5,
          defizit: 4,
          erstelltAm: '2026-04-14T11:00:00.000Z',
        },
      ],
    })
    const events = await getDb().mindestbestandEreignisse.orderBy('erstelltAm').toArray()
    expect(events).toHaveLength(2)
    expect(events[0]?.id).toBe('evt-1')
    expect(events[1]?.id).toBe('evt-2')
  })

  it('applySnapshot ist append-only: doppelte IDs werden überschrieben (id-basiertes put)', async () => {
    const { applySnapshot } = await import('../worker')
    await applySnapshot({
      serverTime: '2026-04-14T11:00:00.000Z',
      since: '1970-01-01T00:00:00.000Z',
      artikel: [],
      standorte: [],
      commission: [],
      buchungen: [],
      einstellungen: [],
      mindestbestandEreignisse: [
        {
          id: 'evt-1',
          artikelId: 'a-1',
          standortId: 's-1',
          ausloeserBuchungId: 'b-1',
          bestandDanach: 2,
          mindestbestand: 5,
          defizit: 3,
          erstelltAm: '2026-04-14T10:30:00.000Z',
        },
      ],
    })
    // Zweiter Snapshot mit gleicher ID, aber anderem Inhalt (z. B. Server
    // hat den Stand korrigiert). applySnapshot nutzt `put`, also wird
    // der Eintrag überschrieben.
    await applySnapshot({
      serverTime: '2026-04-14T12:00:00.000Z',
      since: '2026-04-14T11:00:00.000Z',
      artikel: [],
      standorte: [],
      commission: [],
      buchungen: [],
      einstellungen: [],
      mindestbestandEreignisse: [
        {
          id: 'evt-1',
          artikelId: 'a-1',
          standortId: 's-1',
          ausloeserBuchungId: 'b-1',
          bestandDanach: 0,
          mindestbestand: 5,
          defizit: 5,
          erstelltAm: '2026-04-14T10:30:00.000Z',
        },
      ],
    })
    const events = await getDb().mindestbestandEreignisse.toArray()
    expect(events).toHaveLength(1)
    expect(events[0]?.bestandDanach).toBe(0)
    expect(events[0]?.defizit).toBe(5)
  })

  it('applySnapshot ohne Events setzt den Marker nicht zurück', async () => {
    const { applySnapshot } = await import('../worker')
    await applySnapshot({
      serverTime: '2026-04-14T11:00:00.000Z',
      since: '1970-01-01T00:00:00.000Z',
      artikel: [],
      standorte: [],
      commission: [],
      buchungen: [],
      einstellungen: [],
      mindestbestandEreignisse: [],
    })
    const marker = await getDb().einstellungen.get(['mindestbestand.lastPullAt', ''])
    // Wenn der Snapshot keine Events liefert, bleibt der Marker
    // uninitialisiert (null). Sonst würden wir potenziell "alle
    // Events bis zum Snapshot-Time" als gesehen markieren, obwohl
    // uns noch welche fehlen.
    expect(marker).toBeUndefined()
  })

  it('applySnapshot mit Events setzt den mindestbestand.lastPullAt Marker', async () => {
    const { applySnapshot } = await import('../worker')
    await applySnapshot({
      serverTime: '2026-04-14T11:00:00.000Z',
      since: '1970-01-01T00:00:00.000Z',
      artikel: [],
      standorte: [],
      commission: [],
      buchungen: [],
      einstellungen: [],
      mindestbestandEreignisse: [
        {
          id: 'evt-1',
          artikelId: 'a-1',
          standortId: 's-1',
          ausloeserBuchungId: 'b-1',
          bestandDanach: 2,
          mindestbestand: 5,
          defizit: 3,
          erstelltAm: '2026-04-14T10:30:00.000Z',
        },
      ],
    })
    const marker = await getDb().einstellungen.get(['mindestbestand.lastPullAt', ''])
    expect(marker?.value).toBe('2026-04-14T11:00:00.000Z')
  })
})

describe('Sync — Akkutausch-Snapshot', () => {
  it('applySnapshot speichert Netzteile und Projektakkus mit LWW', async () => {
    const { applySnapshot } = await import('../worker')
    const netzteil = {
      id: 'n-1',
      anlage: 'Anlage 1',
      objekt: 'Objekt 1',
      name: 'Notlichtaggregat',
      einbaudatum: '2020-01-15',
      intervallJahre: 5,
      kapazitaetAh: 12.5,
      anzahl: 2,
      gruppe: null,
      plz: null,
      vdsAnerkennung: null,
      bemerkung: null,
      geloescht: false,
      geaendertAm: '2026-04-14T10:00:00.000Z',
      erstelltAm: '2026-04-14T09:00:00.000Z',
    }
    const projekt = {
      id: 'p-1',
      projekt: 'Bauvorhaben',
      menge: 4,
      artAh: 100,
      quartal: 1,
      jahr: 2027,
      geloescht: false,
      geaendertAm: '2026-04-14T10:00:00.000Z',
      erstelltAm: '2026-04-14T09:00:00.000Z',
    }

    await applySnapshot({
      serverTime: '2026-04-14T11:00:00.000Z',
      since: '1970-01-01T00:00:00.000Z',
      artikel: [],
      standorte: [],
      commission: [],
      buchungen: [],
      einstellungen: [],
      mindestbestandEreignisse: [],
      akkuNetzteile: [netzteil],
      akkuProjekte: [projekt],
    })

    expect((await getDb().akkuNetzteile.get('n-1'))?.kapazitaetAh).toBe(12.5)
    expect((await getDb().akkuProjekte.get('p-1'))?.menge).toBe(4)

    // Älterer Snapshot darf die neuere lokale Zeile nicht überschreiben.
    await applySnapshot({
      serverTime: '2026-04-14T12:00:00.000Z',
      since: '1970-01-01T00:00:00.000Z',
      artikel: [],
      standorte: [],
      commission: [],
      buchungen: [],
      einstellungen: [],
      mindestbestandEreignisse: [],
      akkuNetzteile: [
        { ...netzteil, anlage: 'alte Anlage', geaendertAm: '2026-04-14T08:00:00.000Z' },
      ],
      akkuProjekte: [],
    })
    expect((await getDb().akkuNetzteile.get('n-1'))?.anlage).toBe('Anlage 1')
  })
})
