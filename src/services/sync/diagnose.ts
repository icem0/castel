// Sync diagnostics: pending items, missing bookings, findings, local counts.
// Split out of worker.ts; the public API is re-exported there.

import { getDb } from '../../db/database'
import { jetztIso } from '../../domain/ids'
import { payloadIdFor } from './http'
import type {
  SyncDiagnostics,
  SyncDivergenceTable,
  SyncFinding,
  SyncLocalOnlyRecord,
  SyncMissingBooking,
  SyncPendingItem,
  TableCounts,
} from './typen'
import { collectMissingIds } from './self-healing'
import { collectQuarantinedItems } from './outbox'

/**
 * Diagnoses a persistent count divergence: which tables differ and which
 * local master-data rows are unknown to the server. This is what turns
 * "Counts weichen ab" into an actionable message.
 *
 * Never throws for individual entities — a failing check only means we
 * have less detail, not that the sync failed.
/**
 * Liest die Labels der noch nicht gepushten Outbox-Einträge, damit die
 * Fehleranalyse nicht nur IDs, sondern auch Titel/Namen anzeigt.
 */
function labelForPayload(entity: string, payload: unknown): string {
  if (!payload || typeof payload !== 'object') return ''
  const p = payload as Record<string, unknown>
  if (entity === 'artikel' && typeof p.titel === 'string') return p.titel
  if (entity === 'standort' && typeof p.name === 'string') return p.name
  if (entity === 'kommission') {
    if (typeof p.nummer === 'string') return p.nummer
    if (typeof p.name === 'string') return p.name
  }
  if (entity === 'hersteller' && typeof p.name === 'string') return p.name
  if (entity === 'buchung') {
    const typ = typeof p.typ === 'string' ? p.typ : 'buchung'
    const menge = typeof p.menge === 'number' ? ` ${p.menge}` : ''
    return `${typ}${menge}`
  }
  return ''
}

/**
 * Liest die Payload-IDs der noch nicht gepushten Outbox-Einträge. Sie
 * werden von der Divergenz-Diagnose abgezogen: ein Datensatz, der noch in
 * der Outbox liegt, ist "in Arbeit" und kein unerklärter Fund.
 */
export async function pendingPayloadIds(): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>()
  const all = await getDb().outbox.toArray()
  for (const o of all) {
    if (o.syncedAt != null || o.quarantinedAt != null) continue
    let payloadId = ''
    try {
      payloadId = payloadIdFor(o.entity, JSON.parse(o.payload)) ?? ''
    } catch {
      // korrupte payload — nicht zuordenbar
    }
    if (!payloadId) continue
    let set = out.get(o.entity)
    if (!set) {
      set = new Set()
      out.set(o.entity, set)
    }
    set.add(payloadId)
  }
  return out
}

/**
 * Alle noch nicht übertragenen Outbox-Einträge — inklusive derer, die
 * noch nie einen Fehler hatten. Der User sieht damit sofort, WAS wartet.
 */
export async function collectPendingItems(limit = 20): Promise<SyncPendingItem[]> {
  const all = await getDb().outbox.orderBy('createdAt').toArray()
  const pending = all.filter((o) => o.syncedAt == null && o.quarantinedAt == null)
  const out: SyncPendingItem[] = []
  for (const o of pending.slice(0, limit)) {
    let payloadId = ''
    let label = ''
    try {
      const parsed = JSON.parse(o.payload) as unknown
      payloadId = payloadIdFor(o.entity, parsed) ?? ''
      label = labelForPayload(o.entity, parsed)
    } catch {
      // korrupte payload
    }
    out.push({
      outboxId: o.id,
      entity: o.entity,
      op: o.op,
      payloadId,
      label,
      attempts: o.attempts,
      lastError: o.lastError,
      createdAt: o.createdAt,
    })
  }
  return out
}

/** Anzahl der noch nicht übertragenen Outbox-Einträge (inkl. quarantäne). */
async function pendingTotalAll(): Promise<number> {
  const all = await getDb().outbox.toArray()
  return all.filter((o) => o.syncedAt == null && o.quarantinedAt == null).length
}

/** Buchungen, die der Server nicht kennt (lokal als "nicht gespeichert" markiert). */
export async function collectMissingBookings(limit = 10): Promise<SyncMissingBooking[]> {
  const rows = await getDb()
    .buchungen.filter((b) => b.nichtGespeichert === true)
    .toArray()
  return rows.slice(0, limit).map((b) => ({
    id: b.id,
    label: `${b.typ} ${b.menge} — Artikel ${b.artikelId.slice(0, 8)}…`,
    createdAt: b.erstelltAm,
    reason: b.skipReason ?? null,
  }))
}

/** Anzahl der Buchungen, die der Server nicht kennt. */
export async function missingBookingsTotal(): Promise<number> {
  return getDb()
    .buchungen.filter((b) => b.nichtGespeichert === true)
    .count()
}

/**
 * Vollständige Fehleranalyse. Liefert Klartext-Befunde ("was ist los?")
 * plus alle Details, die man für die Reparatur braucht.
 *
 * Wird nach jedem Sync-Lauf und auf Knopfdruck im Sync-Panel ausgeführt.
 */
export async function buildDiagnostics(opts: {
  apiBase: string
  token: string | null
  localCounts: TableCounts
  serverCounts: TableCounts | null
  signal?: AbortSignal | null
  /** Vorgegebene lokale Counts (fuer nicht divergente Buchungen). */
  unexplainedLocalCounts?: TableCounts
}): Promise<SyncDiagnostics> {
  const { localCounts, serverCounts } = opts
  const signal = opts.signal ?? null
  const findings: SyncFinding[] = []

  const table = (name: string, local: number, server: number | null): SyncDivergenceTable => ({
    table: name,
    local,
    server,
  })

  const tables: SyncDivergenceTable[] = [
    table('artikel', localCounts.artikel, serverCounts?.artikel ?? null),
    table('standorte', localCounts.standorte, serverCounts?.standorte ?? null),
    table('kommissionen', localCounts.commission, serverCounts?.commission ?? null),
    table('buchungen', localCounts.buchungen, serverCounts?.buchungen ?? null),
    table('hersteller', localCounts.hersteller ?? 0, serverCounts?.hersteller ?? null),
    table(
      'mindestbestände',
      localCounts.artikelStandortMindestbestand ?? 0,
      serverCounts?.artikelStandortMindestbestand ?? null,
    ),
    table('akku-netzteile', localCounts.akkuNetzteile ?? 0, serverCounts?.akkuNetzteile ?? null),
    table('akku-projekte', localCounts.akkuProjekte ?? 0, serverCounts?.akkuProjekte ?? null),
    table(
      'akku-bestellungen',
      localCounts.akkuBestellungen ?? 0,
      serverCounts?.akkuBestellungen ?? null,
    ),
    table(
      'inventur-stichtage',
      localCounts.inventurStichtage ?? 0,
      serverCounts?.inventurStichtage ?? null,
    ),
    table(
      'inventur-positionen',
      localCounts.inventurPositionen ?? 0,
      serverCounts?.inventurPositionen ?? null,
    ),
    table('bestand', localCounts.bestand ?? 0, serverCounts?.bestand ?? null),
  ]
  const divergent = tables.some((t) => t.server !== null && t.local !== t.server)

  // --- Ausstehende Outbox-Eintraege ---
  const [pendingItems, pendingTotal, missingBookings, missingTotal, quarantinedItems] =
    await Promise.all([
      collectPendingItems(20),
      pendingTotalAll(),
      collectMissingBookings(10),
      missingBookingsTotal(),
      collectQuarantinedItems(20),
    ])

  if (pendingTotal > 0) {
    const failed = pendingItems.filter((p) => p.lastError)
    findings.push({
      level: failed.length > 0 ? 'error' : 'warn',
      text:
        `${pendingTotal} lokale Änderung(en) warten noch auf den Push zum Server` +
        (failed.length > 0
          ? ` — davon ${failed.length} bereits vom Server abgelehnt: ` +
            failed
              .slice(0, 3)
              .map(
                (f) =>
                  `${f.entity}/${f.op} „${f.label || f.payloadId.slice(0, 8)}“: ${f.lastError}`,
              )
              .join(' | ')
          : '.'),
    })
  }
  if (quarantinedItems.length > 0) {
    findings.push({
      level: 'error',
      text:
        `${quarantinedItems.length} Eintrag/Einträge sind stillgelegt (Quarantäne) und werden ` +
        'nicht mehr gesendet — bitte im Sync-Panel freigeben oder verwerfen.',
    })
  }
  if (missingTotal > 0) {
    findings.push({
      level: 'error',
      text: `${missingTotal} Buchung(en) wurden vom Server nicht übernommen (als „nicht gespeichert“ markiert).`,
    })
  }

  // --- Divergenz der Counts ---
  const localOnly: SyncLocalOnlyRecord[] = []
  let localOnlyTotal = 0
  let idCheckUnsupported = false

  if (serverCounts === null) {
    findings.push({
      level: 'error',
      text: 'Server-Status nicht abrufbar — der Vergleich lokal ↔ Server ist nicht möglich.',
    })
  } else {
    const pendingIds = await pendingPayloadIds()
    const db = getDb()
    const check = async (
      entity: SyncLocalOnlyRecord['entity'],
      outboxEntity: string,
      rows: Array<{ id: string; label: string }>,
    ): Promise<void> => {
      if (rows.length === 0) return
      try {
        const missing = await collectMissingIds(
          opts.apiBase,
          opts.token,
          entity,
          rows.map((r) => r.id),
          signal,
        )
        const inFlight = pendingIds.get(outboxEntity) ?? new Set<string>()
        for (const row of rows) {
          if (!missing.has(row.id)) continue
          // Liegt der Datensatz noch in der Outbox, ist er "in Arbeit".
          if (inFlight.has(row.id)) continue
          localOnlyTotal++
          if (localOnly.length < 20) localOnly.push({ entity, id: row.id, label: row.label })
        }
      } catch (e) {
        console.warn(`[sync] ID-Prüfung für ${entity} fehlgeschlagen:`, e)
        idCheckUnsupported = true
      }
    }

    if (localCounts.artikel > serverCounts.artikel) {
      const rows = await db.artikel.toArray()
      await check(
        'artikel',
        'artikel',
        rows.map((r) => ({ id: r.id, label: r.titel })),
      )
    }
    if (localCounts.standorte > serverCounts.standorte) {
      const rows = await db.standorte.toArray()
      await check(
        'standort',
        'standort',
        rows.map((r) => ({ id: r.id, label: r.name })),
      )
    }
    if (localCounts.commission > serverCounts.commission) {
      const rows = await db.commission.toArray()
      await check(
        'kommission',
        'kommission',
        rows.map((r) => ({ id: r.id, label: r.nummer })),
      )
    }
    if ((localCounts.hersteller ?? 0) > (serverCounts.hersteller ?? 0)) {
      const rows = await db.hersteller.toArray()
      await check(
        'hersteller',
        'hersteller',
        rows.map((r) => ({ id: r.id, label: r.name })),
      )
    }

    for (const t of tables) {
      if (t.server === null || t.local === t.server) continue
      const delta = t.local - t.server
      if (delta > 0) {
        findings.push({
          level: 'warn',
          text: `${t.table}: ${delta} Datensätze nur lokal vorhanden (lokal ${t.local}, Server ${t.server}).`,
        })
      } else {
        findings.push({
          level: 'warn',
          text: `${t.table}: ${-delta} Datensätze nur auf dem Server (lokal ${t.local}, Server ${t.server}) — der Pull hat sie nicht übernommen.`,
        })
      }
    }
    if (localOnlyTotal > 0) {
      findings.push({
        level: 'error',
        text:
          `${localOnlyTotal} Datensätze existieren lokal, sind dem Server aber unbekannt ` +
          '(kein Outbox-Eintrag mehr — nie gepusht oder dort gelöscht): ' +
          localOnly
            .slice(0, 5)
            .map((r) => `${r.entity} „${r.label}“`)
            .join(', ') +
          (localOnlyTotal > localOnly.length ? ' …' : ''),
      })
    }
    if (idCheckUnsupported) {
      findings.push({
        level: 'warn',
        text: 'Der Server unterstützt die ID-Prüfung noch nicht (alte Server-Version) — welche Datensätze fehlen, kann der Client nicht ermitteln. Server aktualisieren.',
      })
    }
    if (findings.length === 0) {
      findings.push({
        level: 'info',
        text: 'Keine Auffälligkeiten — lokale und serverseitige Datenbank stimmen überein.',
      })
    }
  }

  return {
    at: jetztIso(),
    tables,
    divergent,
    localOnly,
    localOnlyTotal,
    pendingItems,
    pendingTotal,
    missingBookings,
    missingBookingsTotal: missingTotal,
    quarantinedItems,
    findings,
    idCheckUnsupported,
    serverReachable: serverCounts !== null,
  }
}

export async function getLocalCounts(): Promise<TableCounts> {
  const db = getDb()
  const [
    artikel,
    standorte,
    projekte,
    buchungen,
    hersteller,
    mindestbestand,
    akkuNetzteile,
    akkuProjekte,
    akkuBestellungen,
    inventurStichtage,
    inventurPositionen,
    bestand,
  ] = await Promise.all([
    db.artikel.count(),
    db.standorte.count(),
    db.commission.count(),
    db.buchungen.count(),
    db.hersteller.count(),
    db.artikelStandortMindestbestaende.count(),
    db.akkuNetzteile.count(),
    db.akkuProjekte.count(),
    db.akkuBestellungen.count(),
    db.inventurStichtage.count(),
    db.inventurPositionen.count(),
    db.bestand.count(),
  ])
  return {
    artikel,
    standorte,
    commission: projekte,
    buchungen,
    hersteller,
    artikelStandortMindestbestand: mindestbestand,
    akkuNetzteile,
    akkuProjekte,
    akkuBestellungen,
    inventurStichtage,
    inventurPositionen,
    bestand,
  }
}
