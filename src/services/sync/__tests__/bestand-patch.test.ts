import { beforeEach, describe, expect, it } from 'vitest'
import 'fake-indexeddb/auto'
import { CastelDb, getDb, setDb } from '../../../db/database'
import type { Buchung } from '../../../db/types'
import { applySnapshot, patchBestandNachPush } from '../worker'

// After a successful push the device corrects its local `bestand` row by the
// pushed booking. It used to stamp that row with the local clock, so every
// later server row (which also holds the other devices' bookings) looked
// older and `applySnapshot` dropped it: the device kept showing only its own
// booking. The patch now keeps the server's LWW stamp.

beforeEach(() => {
  setDb(new CastelDb(`castel-test-${Math.random().toString(36).slice(2)}`))
})

function buchung(menge: number): Buchung {
  return {
    id: `b-${menge}`,
    artikelId: 'a-1',
    standortId: 's-1',
    standortZielId: null,
    typ: menge > 0 ? 'einlagerung' : 'entnahme',
    menge,
    paarId: null,
    projekt: null,
    erstelltAm: '2026-12-11T10:00:00.000Z',
    clientEingabeAm: '2026-12-11T10:00:00.000Z',
    erstelltVon: 'u-1',
    kommentar: null,
    mitteilungAn: null,
    stornoVon: null,
    storno: false,
    storniertDurch: null,
    pendingSync: true,
  } as Buchung
}

function snapshotMitBestand(menge: number, geaendertAm: string) {
  return {
    serverTime: '2026-12-11T12:00:00.000Z',
    since: '1970-01-01T00:00:00.000Z',
    artikel: [],
    standorte: [],
    commission: [],
    buchungen: [],
    einstellungen: [],
    bestand: [{ artikelId: 'a-1', standortId: 's-1', menge, geaendertAm }],
    mindestbestandEreignisse: [],
  }
}

describe('patchBestandNachPush', () => {
  it('behält den Server-Zeitstempel, damit der nächste Pull gewinnt', async () => {
    await getDb().buchungen.add(buchung(-3))
    await applySnapshot(snapshotMitBestand(0, '2026-12-11T09:00:00.000Z'))

    await patchBestandNachPush(buchung(-3))
    const gepatcht = await getDb().bestand.get(['a-1', 's-1'])
    expect(gepatcht?.menge).toBe(-3)
    expect(gepatcht?.geaendertAm).toBe('2026-12-11T09:00:00.000Z')

    // Server row with both devices' bookings (+10 and -3), stamped before the
    // local clock but after the previous server stamp.
    await applySnapshot(snapshotMitBestand(7, '2026-12-11T10:00:01.000Z'))
    expect((await getDb().bestand.get(['a-1', 's-1']))?.menge).toBe(7)
  })

  it('legt eine fehlende Zeile so an, dass jede Server-Zeile sie ersetzt', async () => {
    await getDb().buchungen.add(buchung(10))
    await patchBestandNachPush(buchung(10))
    expect((await getDb().bestand.get(['a-1', 's-1']))?.menge).toBe(10)

    await applySnapshot(snapshotMitBestand(7, '2026-12-11T10:00:01.000Z'))
    expect((await getDb().bestand.get(['a-1', 's-1']))?.menge).toBe(7)
  })
})
