// Sync configuration, backoff and HTTP helpers (fetch with timeout, error classes).
// Split out of worker.ts; the public API is re-exported there.

import type { OutboxEintrag } from '../../db/types'
import type { TableCounts } from './typen'

// ---------- Konfiguration ----------

export const BATCH_SIZE = 200
/** Maximales Backoff-Intervall, wenn der Server nichts Konkreteres sagt. */
const BACKOFF_CAP_MS = 60_000
/** Hard cap für ein vom Server vorgegebenes Retry-After (Cloudflare 502: 60s). */
const RETRY_AFTER_CAP_MS = 5 * 60_000
/** Anzahl Fehlversuche, nach denen ein Outbox-Item stillgelegt wird. */
export const QUARANTINE_THRESHOLD = 5
/** Server-Codes, die ein Item sofort stilllegen (kein Retry hilft). */
export const HARD_QUARANTINE_CODES = new Set([
  'UNKNOWN_REFERENCE',
  'BEREITS_STORNIED',
  'HAS_DEPENDENCIES',
  'NICHT_LETZTE_BESTELLUNG',
  'BARCODE_DUPLIKAT',
])
/**
 * Number of consecutive completed syncs with unchanged row counts before
 * the divergence is escalated from a quiet hint to an error (banner/toast).
 * A single run can legitimately end diverged when another device is
 * mid-write; three runs (~90s) means the sync really cannot fix it.
 */
export const DIVERGENCE_ALERT_THRESHOLD = 3

export const PUSH_TIMEOUT_MS = 30_000
export const SNAPSHOT_TIMEOUT_MS = 90_000
export const SERVER_STATUS_TIMEOUT_MS = 10_000
export const RUN_TIMEOUT_MS = 120_000

// ---------- Backoff (rein, ohne Side-Effects → testbar) ----------

/**
 * Exponentielles Backoff: 1s, 2s, 4s, … mit Cap.
 * `attempts` ist die Anzahl der bisherigen Fehlversuche in Folge (≥ 0).
 */
export function computeBackoffMs(attempts: number, capMs: number = BACKOFF_CAP_MS): number {
  if (attempts <= 0) return 0
  const exp = Math.min(attempts - 1, 16)
  const ms = 1_000 * 2 ** exp
  return Math.min(ms, capMs)
}

/**
 * Zählt, in wie vielen Tabellen `lokal` von `server` abweicht. Wird vom
 * Self-Healing-Pfad in `runSync` benutzt, um zu entscheiden, ob der
 * `lastPullAt`-Marker ungültig ist und ein voller Re-Pull nötig ist.
 * Spiegel der Logik in src/App.vue (UI-Anzeige); hier dupliziert, damit
 * der Worker ohne Vue-Imports testbar bleibt.
 */
export function zaehleAbweichungen(l: TableCounts | null, s: TableCounts | null): number {
  if (!l || !s) return 0
  let n = 0
  if (l.artikel !== s.artikel) n++
  if (l.standorte !== s.standorte) n++
  if (l.commission !== s.commission) n++
  if (l.buchungen !== s.buchungen) n++
  if ((l.hersteller ?? 0) !== (s.hersteller ?? 0)) n++
  if ((l.artikelStandortMindestbestand ?? 0) !== (s.artikelStandortMindestbestand ?? 0)) {
    n++
  }
  if ((l.akkuNetzteile ?? 0) !== (s.akkuNetzteile ?? 0)) n++
  if ((l.akkuProjekte ?? 0) !== (s.akkuProjekte ?? 0)) n++
  if ((l.akkuBestellungen ?? 0) !== (s.akkuBestellungen ?? 0)) n++
  if ((l.inventurStichtage ?? 0) !== (s.inventurStichtage ?? 0)) n++
  if ((l.inventurPositionen ?? 0) !== (s.inventurPositionen ?? 0)) n++
  return n
}

/**
 * Bestimmt die Identität eines Outbox-Items innerhalb eines Push-Batches.
 * Der Server referenziert jedes Item in `result.accepted` / `result.errors`
 * / `result.conflicts` unter dieser ID, damit der Client das passende
 * Outbox-Item markieren kann.
 *
 * Stammdaten (artikel, standort, projekt) und Buchungen haben eine UUID
 * als `payload.id`. Einstellungen NICHT — dort ist die Identität der
 * Compound-Key `(key, userId)`. Wir spiegeln die Server-Logik aus
 * `server/src/sync/resolver.ts` (Zeile um 150), damit `accepted.has(...)`
 * und `errorsById.has(...)` auf beiden Seiten denselben String matchen.
 *
 * Liefert `null`, wenn weder `id` noch `key`+`userId` vorhanden sind — der
 * Aufrufer behandelt das als `MISSING_PAYLOAD_ID` (bzw. als
 * korrupten Payload, je nach Kontext).
 */
export function payloadIdFor(entity: OutboxEintrag['entity'], payload: unknown): string | null {
  if (entity === 'einstellung') {
    if (!payload || typeof payload !== 'object') return null
    const p = payload as { key?: unknown; userId?: unknown }
    if (typeof p.key !== 'string' || p.key.length === 0) return null
    const userPart = p.userId === null || p.userId === undefined ? 'global' : p.userId
    if (typeof userPart !== 'string' || userPart.length === 0) return null
    return `${p.key}#${userPart}`
  }
  if (entity === 'artikel_standort_mindestbestand') {
    if (!payload || typeof payload !== 'object') return null
    const p = payload as { artikelId?: unknown; standortId?: unknown }
    if (typeof p.artikelId !== 'string' || p.artikelId.length === 0) return null
    if (typeof p.standortId !== 'string' || p.standortId.length === 0) return null
    return `${p.artikelId}#${p.standortId}`
  }
  if (payload && typeof payload === 'object' && 'id' in payload) {
    const id = (payload as { id: unknown }).id
    if (typeof id === 'string' && id.length > 0) return id
  }
  return null
}

/**
 * Parst `Retry-After`-Header (Sekunden ODER HTTP-Datum) und cappt auf
 * `capMs`. Liefert `null`, wenn nichts Verwertbares drinsteht.
 */
export function parseRetryAfter(
  header: string | null | undefined,
  capMs: number = RETRY_AFTER_CAP_MS,
  now: number = Date.now(),
): number | null {
  if (!header) return null
  const trimmed = header.trim()
  if (!trimmed) return null
  // Sekunden (relativ)
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const sec = Number(trimmed)
    if (!Number.isFinite(sec) || sec < 0) return null
    return Math.min(sec * 1_000, capMs)
  }
  // HTTP-Datum
  const t = Date.parse(trimmed)
  if (!Number.isNaN(t)) {
    return Math.min(Math.max(0, t - now), capMs)
  }
  return null
}

// ---------- HTTP-Fehler ----------

export class SyncTimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SyncTimeoutError'
  }
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === 'AbortError' ||
      (typeof DOMException !== 'undefined' && err instanceof DOMException))
  )
}

/** Vom Server stammender Fehler mit optionalem Retry-After. */
export class SyncHttpError extends Error {
  readonly status: number
  readonly retryAfterMs: number | null
  /** Kurzer Anzeige-Code für die UI (z. B. "origin-unavailable"). */
  readonly category: 'origin-unavailable' | 'auth' | 'validation' | 'http'

  constructor(
    status: number,
    message: string,
    opts: { retryAfterMs?: number | null; category?: SyncHttpError['category'] } = {},
  ) {
    super(message)
    this.name = 'SyncHttpError'
    this.status = status
    this.retryAfterMs = opts.retryAfterMs ?? null
    this.category = opts.category ?? (status >= 500 ? 'origin-unavailable' : 'http')
  }
}

export function categorizeStatus(status: number): SyncHttpError['category'] {
  if (status === 401 || status === 403) return 'auth'
  if (status >= 400 && status < 500) return 'validation'
  if (status >= 500) return 'origin-unavailable'
  return 'http'
}

export async function readErrorBody(res: Response): Promise<string> {
  try {
    const text = await res.text()
    // Cloudflare-5xx-Fehlermeldungen sind JSON, aber für die UI reicht
    // ein kurzer Header plus der Status.
    return text.length > 240 ? `${text.slice(0, 240)}…` : text
  } catch {
    return ''
  }
}

/**
 * Fetch wrapper with a hard client-side timeout. A hung request must not
 * leave the worker in a silent `syncing` state, so the timer rejects even
 * when the fetch mock/transport ignores `signal`.
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  parentSignal: AbortSignal | null = null,
): Promise<Response> {
  const controller = new AbortController()
  let onParentAbort: (() => void) | null = null

  if (parentSignal) {
    if (parentSignal.aborted) {
      if (parentSignal.reason instanceof SyncTimeoutError) throw parentSignal.reason
      throw new SyncTimeoutError(`Sync-Fetch abgebrochen: ${url}`)
    }
    onParentAbort = () => controller.abort(parentSignal.reason)
    parentSignal.addEventListener('abort', onParentAbort, { once: true })
  }

  let timeoutHandle: ReturnType<typeof setTimeout> | null = null
  try {
    const timeout = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        const err = new SyncTimeoutError(`Sync-Timeout nach ${timeoutMs}ms: ${url}`)
        controller.abort(err)
        reject(err)
      }, timeoutMs)
    })

    try {
      return await Promise.race([fetch(url, { ...init, signal: controller.signal }), timeout])
    } catch (err) {
      if (parentSignal?.aborted && parentSignal.reason instanceof SyncTimeoutError) {
        throw parentSignal.reason
      }
      if (isAbortError(err)) {
        if (parentSignal?.aborted && parentSignal.reason instanceof SyncTimeoutError) {
          throw parentSignal.reason
        }
        throw new SyncTimeoutError(`Sync-Fetch abgebrochen: ${url}`)
      }
      throw err
    }
  } finally {
    if (timeoutHandle !== null) clearTimeout(timeoutHandle)
    if (onParentAbort) parentSignal?.removeEventListener('abort', onParentAbort)
  }
}
