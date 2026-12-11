// Outbox helpers: batches, sync/failed/quarantine marks, counts.
// Split out of worker.ts; the public API is re-exported there.

import { getDb } from '../../db/database'
import type { Buchung, OutboxEintrag } from '../../db/types'
import { jetztIso } from '../../domain/ids'
import { BATCH_SIZE, payloadIdFor } from './http'
import type { QuarantinedItem, SyncFailureSource, SyncLastFailure, SyncStatus } from './typen'

// ---------- Outbox-Helfer ----------

export async function pendingCount(): Promise<number> {
  // Dexie/IndexedDB unterstützt kein `where('syncedAt').equals(null)` —
  // daher der Full-Scan. Outbox-Größe bleibt im Lager-Use-Case klein
  // (≪ 1k Einträge zwischen Sync-Ticks), ein Index hier wäre teurer
  // als der Scan. Bewusst beibehalten.
  // `quarantinedAt == null` (nicht `===`), damit Items ohne das Feld
  // (alte Test-Helper / vor-v7) nicht versehentlich als quarantiniert
  // zählen.
  const all = await getDb().outbox.toArray()
  return all.filter((o) => o.syncedAt == null && o.quarantinedAt == null).length
}

export async function nextBatch(): Promise<OutboxEintrag[]> {
  // WICHTIG: niemals `limit(BATCH_SIZE)` direkt auf die Outbox-Tabelle
  // setzen — sonst übersehen wir pending Items, wenn die ersten 200
  // bereits synced sind (Bug 2025-12). Stattdessen alle pending lesen
  // und die ersten BATCH_SIZE nehmen.
  const all = await getDb().outbox.orderBy('createdAt').toArray()
  return all.filter((o) => o.syncedAt == null && o.quarantinedAt == null).slice(0, BATCH_SIZE)
}

export async function markSynced(id: string): Promise<void> {
  await getDb().outbox.update(id, { syncedAt: jetztIso() })
}

/**
 * Führt den lokalen materialisierten Bestand für ein erfolgreich gepushtes
 * Buchungs-Item fort: Menge des Paares um die Buchungsmenge korrigieren
 * (Storno-Marker tragen bereits die invertierte Menge, Aufhebung trägt die
 * positive Menge). Fehlende Zeile wird ergänzt. `pendingSync` wird entfernt,
 * bis zum nächsten Pull gilt der lokal korrigierte Wert als Source of Truth.
 */
/** @internal exported for tests only. */
export async function patchBestandNachPush(b: Buchung): Promise<void> {
  const db = getDb()
  const key: [string, string] = [b.artikelId, b.standortId]
  const row = await db.bestand.get(key)
  const neu = (row?.menge ?? 0) + b.menge
  // Keep the server's `geaendertAm`: it is the LWW key against the next pull.
  // Stamping the local clock here made every later server row look older,
  // so `applySnapshot` dropped it and the device never saw bookings of other
  // devices on the same pair. A new row gets the epoch, so any server row
  // replaces it.
  if (row) {
    await db.bestand.update(key, { menge: neu })
  } else {
    await db.bestand.add({
      artikelId: b.artikelId,
      standortId: b.standortId,
      menge: neu,
      geaendertAm: new Date(0).toISOString(),
    })
  }
  await db.buchungen.update(b.id, { pendingSync: false })
}

export async function markFailed(id: string, error: string): Promise<void> {
  const db = getDb()
  const e = await db.outbox.get(id)
  if (!e) return
  // put (statt update) sorgt dafür, dass `quarantinedAt` (falls schon
  // gesetzt) erhalten bleibt. Dexie's `update` ist zwar partial, aber
  // in Kombination mit dem späteren `quarantine`-put kann es zu
  // seltsamen Reihenfolgen kommen — wir schreiben lieber gleich den
  // ganzen Record neu.
  await db.outbox.put({
    id: e.id,
    entity: e.entity,
    op: e.op,
    payload: e.payload,
    createdAt: e.createdAt,
    syncedAt: e.syncedAt,
    attempts: e.attempts + 1,
    lastError: error,
    quarantinedAt: e.quarantinedAt,
    quarantineReason: e.quarantineReason,
  })
}

/**
 * Markiert ein Outbox-Item als stillgelegt. Der Worker pusht es nicht
 * mehr automatisch; die UI muss es manuell freigeben oder verwerfen.
 */
export async function quarantine(id: string, reason: string): Promise<void> {
  const db = getDb()
  const e = await db.outbox.get(id)
  if (!e) return
  await db.outbox.put({
    id: e.id,
    entity: e.entity,
    op: e.op,
    payload: e.payload,
    createdAt: e.createdAt,
    syncedAt: e.syncedAt,
    attempts: e.attempts,
    lastError: e.lastError,
    quarantinedAt: jetztIso(),
    quarantineReason: reason,
  })
}

async function quarantinedCount(): Promise<number> {
  const all = await getDb().outbox.toArray()
  return all.filter((o) => o.quarantinedAt != null).length
}

export async function collectQuarantinedItems(limit: number): Promise<QuarantinedItem[]> {
  const all = await getDb().outbox.orderBy('createdAt').toArray()
  const quar = all.filter((o) => o.quarantinedAt != null)
  const out: QuarantinedItem[] = []
  for (const o of quar.slice(0, limit)) {
    let payloadId = ''
    try {
      const parsed = JSON.parse(o.payload) as unknown
      payloadId = payloadIdFor(o.entity, parsed) ?? ''
    } catch {
      // korrupte payload
    }
    out.push({
      outboxId: o.id,
      entity: o.entity,
      op: o.op,
      payloadId,
      attempts: o.attempts,
      lastError: o.lastError,
      quarantinedAt: o.quarantinedAt ?? '',
      quarantineReason: o.quarantineReason ?? '',
      createdAt: o.createdAt,
    })
  }
  return out
}

async function quarantinedSnapshot(): Promise<{
  quarantined: number
  quarantinedItems: QuarantinedItem[]
}> {
  const [quar, items] = await Promise.all([quarantinedCount(), collectQuarantinedItems(10)])
  return { quarantined: quar, quarantinedItems: items }
}

export async function syncCountPatch(): Promise<
  Pick<SyncStatus, 'pending' | 'unresolved' | 'quarantined' | 'quarantinedItems'>
> {
  const [pending, q] = await Promise.all([pendingCount(), quarantinedSnapshot()])
  return {
    pending,
    unresolved: pending + q.quarantined,
    quarantined: q.quarantined,
    quarantinedItems: q.quarantinedItems,
  }
}

/**
 * Setzt alle Outbox-Items zurück (attempts=0, lastError=null), die wegen
 * eines abgelaufenen Tokens als failed markiert wurden. syncedAt bleibt
 * unangetastet (sind eh noch nicht gepusht). Nach erfolgreichem Re-Login
 * werden sie beim nächsten Sync-Lauf wieder gepusht.
 *
 * Quarantinierte Items bleiben quarantiniert — der Auth-Reset ist kein
 * Freigabe-Anlass.
 */
export async function resetOutboxAfterAuthRevoked(): Promise<void> {
  const all = await getDb().outbox.toArray()
  for (const o of all) {
    if (
      o.syncedAt === null &&
      o.quarantinedAt == null &&
      (o.attempts > 0 || o.lastError !== null)
    ) {
      await getDb().outbox.update(o.id, { attempts: 0, lastError: null })
    }
  }
}

/**
 * Liest die ersten N Outbox-Items mit lastError, die noch nicht synced
 * und nicht quarantiniert sind. Dient als Diagnose für die UI:
 * "Was genau hängt?". Quarantinierte Items werden separat über
 * `collectQuarantinedItems` aufgelistet.
 */
export async function collectStuckItems(limit = 5): Promise<SyncLastFailure['stuckItems']> {
  const all = await getDb().outbox.orderBy('createdAt').toArray()
  const stuck = all.filter((o) => o.syncedAt == null && o.quarantinedAt == null && o.lastError)
  const out: SyncLastFailure['stuckItems'] = []
  for (const o of stuck.slice(0, limit)) {
    let payloadId = ''
    try {
      const parsed = JSON.parse(o.payload) as unknown
      payloadId = payloadIdFor(o.entity, parsed) ?? ''
    } catch {
      // korrupte payload — Diagnose zeigt leere ID
    }
    out.push({
      outboxId: o.id,
      entity: o.entity,
      op: o.op,
      payloadId,
      attempts: o.attempts,
      lastError: o.lastError,
      createdAt: o.createdAt,
    })
  }
  return out
}

export function syncErrorFingerprint(
  source: SyncFailureSource,
  code: string,
  status: number | null,
  message: string,
): string {
  const normalized = message.replace(/\s+/g, ' ').trim().slice(0, 180)
  return `${source ?? 'unknown'}:${code}:${status ?? 0}:${normalized}`
}
