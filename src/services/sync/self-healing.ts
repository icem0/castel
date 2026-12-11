// Self-healing: reconcile bookings and local-only records with the server.
// Split out of worker.ts; the public API is re-exported there.

import { getDb } from '../../db/database'
import { jetztIso } from '../../domain/ids'
import {
  PUSH_TIMEOUT_MS,
  SyncHttpError,
  SyncTimeoutError,
  categorizeStatus,
  fetchWithTimeout,
  parseRetryAfter,
  readErrorBody,
} from './http'
import type { TableCounts } from './typen'
import type { ReconcileResult } from './api'
import { pendingPayloadIds } from './diagnose'

export type ReconcileEntity =
  | 'buchung'
  | 'artikel'
  | 'standort'
  | 'kommission'
  | 'hersteller'
  | 'artikel_standort_mindestbestand'

const RECONCILE_BATCH_SIZE = 500

async function postReconcile(
  apiBase: string,
  token: string | null,
  ids: string[],
  signal: AbortSignal | null,
  entity: ReconcileEntity = 'buchung',
): Promise<ReconcileResult> {
  const res = await fetchWithTimeout(
    `${apiBase}/api/sync/reconcile`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      credentials: 'include',
      body: JSON.stringify({ entity, ids }),
    },
    PUSH_TIMEOUT_MS,
    signal,
  )
  if (!res.ok) {
    const body = await readErrorBody(res)
    const retryAfterMs = parseRetryAfter(res.headers.get('Retry-After'))
    throw new SyncHttpError(res.status, `Reconcile HTTP ${res.status}: ${body}`, {
      retryAfterMs,
      category: categorizeStatus(res.status),
    })
  }
  return (await res.json()) as ReconcileResult
}

/**
 * Compare local booking IDs with the server. Missing IDs are marked locally
 * as "not saved" (never deleted). IDs that are present clear an older mark.
 * With `allLocal = false` only already-marked rows are checked, which keeps
 * later syncs cheap once the known divergence has been marked.
 */
export async function reconcileBookings(
  apiBase: string,
  token: string | null,
  signal: AbortSignal | null,
  allLocal: boolean,
): Promise<number> {
  const db = getDb()
  const rows = allLocal
    ? await db.buchungen.toArray()
    : await db.buchungen.filter((b) => b.nichtGespeichert === true).toArray()
  const ids = rows.map((b) => b.id)
  if (ids.length === 0) return 0

  let missingCount = 0
  for (let i = 0; i < ids.length; i += RECONCILE_BATCH_SIZE) {
    if (signal?.aborted) throw new SyncTimeoutError('Sync abgebrochen')
    const chunk = ids.slice(i, i + RECONCILE_BATCH_SIZE)
    const result = await postReconcile(apiBase, token, chunk, signal)
    const present = new Set(result.present)
    const missing = new Set(result.missing)
    const at = jetztIso()
    for (const id of chunk) {
      if (present.has(id)) {
        await db.buchungen.update(id, {
          nichtGespeichert: false,
          skipReason: null,
          skipBemerkung: null,
          serverVerworfenAt: null,
        })
      } else if (missing.has(id)) {
        missingCount++
        await db.buchungen.update(id, {
          nichtGespeichert: true,
          skipReason: 'SERVER_MISSING',
          skipBemerkung: 'Buchung ist lokal vorhanden, fehlt aber auf dem Server.',
          serverVerworfenAt: at,
        })
      }
    }
  }
  return missingCount
}

/**
 * Collects local-only record IDs for one entity. The server answers with
 * the subset of IDs it does not know. Batched to respect the 500-ID limit.
 *
 * Throws, wenn der Server die Entitäts-Prüfung nicht unterstützt (alte
 * Server-Version ohne `entity`-Echo) — dann wäre das Ergebnis falsch.
 */
export async function collectMissingIds(
  apiBase: string,
  token: string | null,
  entity: ReconcileEntity,
  ids: string[],
  signal: AbortSignal | null,
): Promise<Set<string>> {
  const missing = new Set<string>()
  for (let i = 0; i < ids.length; i += RECONCILE_BATCH_SIZE) {
    if (signal?.aborted) throw new SyncTimeoutError('Sync abgebrochen')
    const chunk = ids.slice(i, i + RECONCILE_BATCH_SIZE)
    const result = await postReconcile(apiBase, token, chunk, signal, entity)
    if (result.entity !== entity) {
      throw new Error(
        `Der Server unterstützt die ID-Prüfung für "${entity}" nicht (Antwort ohne entity-Echo).`,
      )
    }
    for (const id of result.missing) missing.add(id)
  }
  return missing
}

/** Ergebnis der Geister-Bereinigung (lokal vorhanden, Server unbekannt). */
export interface GhostReconcileResult {
  /** Anzahl der lokal entfernten Zeilen (über alle Entitäten). */
  removed: number
  /** Kurzfassung pro Entität, z. B. `artikel: 132`. */
  details: string[]
}

/**
 * Entfernt lokale "Geister"-Zeilen: Datensätze, die lokal existieren, dem
 * Server aber unbekannt sind.
 *
 * Hintergrund: Der Server löscht Artikel, Standorte und Mindestbestände
 * hart — es gibt keine Tombstones. Der inkrementelle Snapshot kann eine
 * Löschung gar nicht ausdrücken, er upsertet nur (`applySnapshot`). Ein
 * Client, der die Löschung nicht selbst ausgeführt hat (Löschung auf einem
 * anderen Gerät), behält die Zeilen dauerhaft. Die Divergenz-Diagnose
 * meldet sie dann als "lokal vorhanden, Server unbekannt" und eskaliert
 * nach drei Läufen zu einem harten Fehler — ohne dass der Sync sie je
 * auflösen könnte.
 *
 * Der Server ist Source of Truth (siehe AGENTS.md), deshalb werden diese
 * Zeilen lokal entfernt und der Client konvergiert wieder. Zwei
 * Voraussetzungen:
 *   * der Server bestätigt die IDs explizit als fehlend
 *     (`POST /api/sync/reconcile`),
 *   * die Zeile liegt NICHT in der Outbox — eine offene Zeile ist nur noch
 *     nicht gepusht und darf nicht weggeworfen werden.
 *
 * Sicherheitsnetze:
 *   * Pro Entität wird nur gehandelt, wenn der Server dort überhaupt Daten
 *     hält (`server > 0`). Bei einem geleerten Server bleibt der
 *     Reseed-Weg ("Server aus lokalen Daten aufbauen") offen, statt die
 *     Daten zu vernichten.
 *   * Ein alter Server ohne `entity`-Echo oder ein Reconcile-Fehler bricht
 *     die Bereinigung ab — es wird nichts gelöscht.
 */
export async function reconcileLocalOnly(opts: {
  apiBase: string
  token: string | null
  localCounts: TableCounts
  serverCounts: TableCounts
  signal?: AbortSignal | null
}): Promise<GhostReconcileResult> {
  const db = getDb()
  const signal = opts.signal ?? null
  const { localCounts, serverCounts } = opts
  const pending = await pendingPayloadIds()
  /** IDs, die noch in der Outbox liegen — sie sind "in Arbeit", nicht ghost. */
  const inFlight = (entity: string): Set<string> => pending.get(entity) ?? new Set<string>()
  const details: string[] = []
  let removed = 0

  /** Nur bereinigen, wenn der Server in der Tabelle überhaupt Daten hat. */
  const divergent = (local: number, server: number): boolean => local > server && server > 0

  // ---------- Artikel ----------
  if (divergent(localCounts.artikel, serverCounts.artikel)) {
    const kandidaten = (await db.artikel.toArray())
      .map((a) => a.id)
      .filter((id) => !inFlight('artikel').has(id))
    if (kandidaten.length > 0) {
      const missing = await collectMissingIds(
        opts.apiBase,
        opts.token,
        'artikel',
        kandidaten,
        signal,
      )
      if (missing.size > 0) {
        await db.transaction('rw', [db.artikel, db.artikelStandortMindestbestaende], async () => {
          for (const id of missing) {
            await db.artikel.delete(id)
            // Kaskade: die Mindestbestand-Konfiguration des Artikels ist
            // serverseitig mit weggefallen (ON DELETE CASCADE).
            await db.artikelStandortMindestbestaende.where('artikelId').equals(id).delete()
          }
        })
        removed += missing.size
        details.push(`artikel: ${missing.size}`)
      }
    }
  }

  // ---------- Standorte ----------
  if (divergent(localCounts.standorte, serverCounts.standorte)) {
    const kandidaten = (await db.standorte.toArray())
      .map((s) => s.id)
      .filter((id) => !inFlight('standort').has(id))
    if (kandidaten.length > 0) {
      const missing = await collectMissingIds(
        opts.apiBase,
        opts.token,
        'standort',
        kandidaten,
        signal,
      )
      if (missing.size > 0) {
        await db.transaction('rw', [db.standorte, db.artikelStandortMindestbestaende], async () => {
          for (const id of missing) {
            await db.standorte.delete(id)
            await db.artikelStandortMindestbestaende.where('standortId').equals(id).delete()
          }
        })
        removed += missing.size
        details.push(`standort: ${missing.size}`)
      }
    }
  }

  // ---------- Hersteller ----------
  if (divergent(localCounts.hersteller ?? 0, serverCounts.hersteller ?? 0)) {
    const kandidaten = (await db.hersteller.toArray())
      .map((h) => h.id)
      .filter((id) => !inFlight('hersteller').has(id))
    if (kandidaten.length > 0) {
      const missing = await collectMissingIds(
        opts.apiBase,
        opts.token,
        'hersteller',
        kandidaten,
        signal,
      )
      if (missing.size > 0) {
        await db.transaction('rw', db.hersteller, async () => {
          for (const id of missing) await db.hersteller.delete(id)
        })
        removed += missing.size
        details.push(`hersteller: ${missing.size}`)
      }
    }
  }

  // ---------- Kommissionen ----------
  if (divergent(localCounts.commission, serverCounts.commission)) {
    const kandidaten = (await db.commission.toArray())
      .map((p) => p.id)
      .filter((id) => !inFlight('kommission').has(id))
    if (kandidaten.length > 0) {
      const missing = await collectMissingIds(
        opts.apiBase,
        opts.token,
        'kommission',
        kandidaten,
        signal,
      )
      if (missing.size > 0) {
        await db.transaction('rw', db.commission, async () => {
          for (const id of missing) await db.commission.delete(id)
        })
        removed += missing.size
        details.push(`kommission: ${missing.size}`)
      }
    }
  }

  // ---------- Mindestbestände (Identität ist das Paar) ----------
  // Nach den Kaskaden above sind die Konfigurationen der gelöschten
  // Artikel/Standorte schon weg. Hier bleiben die Paare, die der Server
  // gar nicht (mehr) kennt — z. B. weil der Mindestbestand auf einem
  // anderen Gerät auf 0 gesetzt (gelöscht) wurde.
  //
  // Eigener try/catch: ein Server, der die Paar-Prüfung noch nicht kennt
  // (ältere Version), darf die bereits erledigte Bereinigung der
  // Stammdaten nicht wieder zunichtemachen.
  if (
    divergent(
      localCounts.artikelStandortMindestbestand ?? 0,
      serverCounts.artikelStandortMindestbestand ?? 0,
    )
  ) {
    try {
      const kandidaten = (await db.artikelStandortMindestbestaende.toArray())
        .map((m) => `${m.artikelId}#${m.standortId}`)
        .filter((id) => !inFlight('artikel_standort_mindestbestand').has(id))
      if (kandidaten.length > 0) {
        const missing = await collectMissingIds(
          opts.apiBase,
          opts.token,
          'artikel_standort_mindestbestand',
          kandidaten,
          signal,
        )
        if (missing.size > 0) {
          const paare = [...missing].map((id) => id.split('#'))
          await db.transaction('rw', db.artikelStandortMindestbestaende, async () => {
            for (const [artikelId, standortId] of paare) {
              if (!artikelId || !standortId) continue
              await db.artikelStandortMindestbestaende.delete([artikelId, standortId])
            }
          })
          removed += missing.size
          details.push(`mindestbestand: ${missing.size}`)
        }
      }
    } catch (e) {
      console.warn('[sync] Mindestbestand-Reconcile nicht möglich (Server zu alt?):', e)
    }
  }

  return { removed, details }
}
