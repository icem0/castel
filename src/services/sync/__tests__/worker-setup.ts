// Shared setup for the sync worker tests (worker-*.test.ts).
// Tests für den Sync-Worker.
// Wir testen die Strategie (Outbox-Items, Merge-Logik) ohne globale fetch-Mocks,
// weil die in Node-Test-Umgebungen oft unzuverlässig greifen.

import { afterEach, beforeEach, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { CastelDb, getDb, setDb } from '../../../db/database'
import type { Artikel, Buchung, Standort } from '../../../db/types'
import { jetztIso, neueUuid } from '../../../domain/ids'

// Top-Level Worker-Modul-State (`_status`, `_consecutiveFailures`, etc.) wird
// zwischen Tests geteilt. Ohne Reset würden alte Status-Werte in den nächsten
// Test leaken und Assertions scheitern lassen. Wir holen den Reset-Helper
// asynchron, weil der Worker erst beim ersten `await import('../worker')`
// initialisiert wird.
async function resetWorkerState(): Promise<void> {
  const mod = await import('../worker')
  mod._resetSyncForTests()
}

beforeEach(async () => {
  // Frische In-Memory-DB pro Test, damit Outbox/Artikel zwischen Tests nicht
  // leaken. Fake-indexeddb schreibt unter dem übergebenen Namen — jeder neue
  // Name bekommt eine eigene IDBDatabase.
  setDb(new CastelDb(`castel-test-${Math.random().toString(36).slice(2)}`))
  await resetWorkerState()
  // Jeder Test startet ohne angemeldeten Session-User; Tests, die einen
  // per-User-Einstellungs-Push simulieren, setzen die Session explizit.
  localStorage.removeItem('castel.auth.session')
})

export function artikelAnlage(id: string, titel: string): Artikel {
  const now = jetztIso()
  return {
    id,
    sharePointId: null,
    titel,
    status: 'verfuegbar',
    typ: 'Test',
    lieferant: null,
    verpackungseinheit: 1,
    mindestbestand: null,
    nachbestellHinweis: null,
    bestellnummer: null,
    barcode: null,
    etikettenNeu: true,
    listenpreis: null,
    einkaufspreis: null,
    herstellerId: null,
    bestellstatus: 'offen',
    bestelltAm: null,
    bestelltVon: null,
    geaendertAm: now,
    erstelltAm: now,
  }
}

export function buchungsAnlage(
  id: string,
  artikelId: string,
  standortId: string,
  menge: number,
): Buchung {
  const now = jetztIso()
  return {
    id,
    artikelId,
    standortId,
    standortZielId: null,
    typ: 'einlagerung',
    menge,
    paarId: null,
    projekt: null,
    erstelltAm: now,
    clientEingabeAm: now,
    erstelltVon: 'u1',
    kommentar: null,
    mitteilungAn: null,
    stornoVon: null,
    storno: false,
    storniertDurch: null,
    serverId: null,
  }
}

export function standortAnlage(id: string, name: string): Standort {
  const now = jetztIso()
  return {
    id,
    name,
    typ: 'lager',
    projekt: null,
    kennzeichen: null,
    standard: true,
    archiviert: false,
    geaendertAm: now,
    erstelltAm: now,
  }
}

export async function outboxAdd(
  entity: 'artikel' | 'buchung',
  op: 'create',
  payload: unknown,
): Promise<void> {
  await getDb().outbox.add({
    id: neueUuid(),
    entity,
    op,
    payload: JSON.stringify(payload),
    createdAt: jetztIso(),
    syncedAt: null,
    attempts: 0,
    lastError: null,
    quarantinedAt: null,
    quarantineReason: null,
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
})
