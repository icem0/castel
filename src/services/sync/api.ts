// Raw sync API calls: snapshot, restore epoch, push, server status.
// Split out of worker.ts; the public API is re-exported there.

import {
  PUSH_TIMEOUT_MS,
  SERVER_STATUS_TIMEOUT_MS,
  SNAPSHOT_TIMEOUT_MS,
  SyncHttpError,
  categorizeStatus,
  fetchWithTimeout,
  parseRetryAfter,
  readErrorBody,
} from './http'
import type { PushResult, ServerStatus, SyncSnapshot } from './typen'

// ---------- API-Calls ----------

/**
 * Lädt einen Snapshot vom Server. Wird vom regulären Sync-Pfad und vom
 * "Lokale DB löschen"-Flow benutzt — daher exportiert, nicht privat.
 * `since` ist optional: leerer String zieht den kompletten Snapshot.
 * `mindestSince` filtert zusätzlich `mindestbestandEreignisse`. Default
 * = "seit Anbeginn der Zeit" (= alle Events).
 */
export async function fetchSnapshot(
  apiBase: string,
  token: string | null,
  since: string,
  mindestSince?: string,
  signal: AbortSignal | null = null,
  timeoutMs: number = SNAPSHOT_TIMEOUT_MS,
): Promise<SyncSnapshot> {
  const params = new URLSearchParams()
  if (since) params.set('since', since)
  if (mindestSince) params.set('mindestSince', mindestSince)
  const qs = params.toString()
  const url = `${apiBase}/api/sync/snapshot${qs ? `?${qs}` : ''}`
  const res = await fetchWithTimeout(
    url,
    {
      headers: {
        Accept: 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      credentials: 'include',
    },
    timeoutMs,
    signal,
  )
  if (!res.ok) {
    const body = await readErrorBody(res)
    const retryAfterMs = parseRetryAfter(res.headers.get('Retry-After'))
    throw new SyncHttpError(res.status, `Snapshot HTTP ${res.status}: ${body}`, {
      retryAfterMs,
      category: categorizeStatus(res.status),
    })
  }
  return (await res.json()) as SyncSnapshot
}

/**
 * Leichter Probe-Request fuer die Restore-Epoche (eine Zeile, kein Payload).
 * Der Worker fragt sie VOR dem Push ab — nach einem serverseitigen Restore
 * duerfte die Outbox der Vor-Restore-Welt die restaurierte Server-DB sonst
 * mit altem Stand ueberschreiben.
 */
export async function fetchRestoreEpoch(
  apiBase: string,
  token: string | null,
  signal: AbortSignal | null = null,
): Promise<string | null> {
  const res = await fetchWithTimeout(
    `${apiBase}/api/sync/restore-epoch`,
    {
      headers: {
        Accept: 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      credentials: 'include',
    },
    SNAPSHOT_TIMEOUT_MS,
    signal,
  )
  if (!res.ok) {
    const body = await readErrorBody(res)
    throw new SyncHttpError(res.status, `Restore-Epoche HTTP ${res.status}: ${body}`, {
      retryAfterMs: null,
      category: categorizeStatus(res.status),
    })
  }
  const data = (await res.json()) as { restoreEpoch?: string | null }
  return data.restoreEpoch ?? null
}

export async function pushOps(
  apiBase: string,
  token: string | null,
  ops: unknown[],
  deviceId?: string,
  signal: AbortSignal | null = null,
  timeoutMs: number = PUSH_TIMEOUT_MS,
): Promise<PushResult> {
  const res = await fetchWithTimeout(
    `${apiBase}/api/sync/push`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      credentials: 'include',
      body: JSON.stringify(deviceId ? { ops, deviceId } : { ops }),
    },
    timeoutMs,
    signal,
  )
  if (!res.ok) {
    const body = await readErrorBody(res)
    const retryAfterMs = parseRetryAfter(res.headers.get('Retry-After'))
    throw new SyncHttpError(res.status, `Push HTTP ${res.status}: ${body}`, {
      retryAfterMs,
      category: categorizeStatus(res.status),
    })
  }
  return (await res.json()) as PushResult
}

export async function fetchServerStatus(
  apiBase: string,
  token: string | null,
  signal: AbortSignal | null = null,
  timeoutMs: number = SERVER_STATUS_TIMEOUT_MS,
): Promise<ServerStatus> {
  const res = await fetchWithTimeout(
    `${apiBase}/api/sync/status`,
    {
      headers: {
        Accept: 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      credentials: 'include',
    },
    timeoutMs,
    signal,
  )
  if (!res.ok) {
    const body = await readErrorBody(res)
    const retryAfterMs = parseRetryAfter(res.headers.get('Retry-After'))
    throw new SyncHttpError(res.status, `Status HTTP ${res.status}: ${body}`, {
      retryAfterMs,
      category: categorizeStatus(res.status),
    })
  }
  return (await res.json()) as ServerStatus
}

export interface ReconcileResult {
  present: string[]
  missing: string[]
  /**
   * Echo der geprüften Entität. Fehlt sie, läuft der Client gegen einen
   * älteren Server, der nur Buchungen prüfen kann — das Ergebnis wäre dann
   * nicht interpretierbar.
   */
  entity?: string
}
