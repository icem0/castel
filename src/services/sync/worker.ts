// Sync-Worker: pusht die lokale Outbox zum Server und holt den aktuellen
// Snapshot.
//
// Strategie (PLAN §9b):
//   1. Push (POST /api/sync/push): alle Outbox-Einträge mit syncedAt=null
//   2. Pull (GET /api/sync/snapshot?since=<lastPull>): aktualisiert lokale DB
//   3. Conflict-Resolution: Server hat Vorrang (Last-Writer-Wins auf
//      geaendertAm), Client sieht Server-Version in der nächsten Pull
//
// Backoff bei Server-Fehlern (5xx, Network, Origin-unavailable):
//   - Cloudflare / Fastify können `Retry-After` setzen — wir respektieren
//     ihn (cap 5 Min) und pausieren den Worker entsprechend.
//   - Sonst: 1s, 2s, 4s, 8s, 16s, 32s, 60s (Cap), gesteuert über
//     `computeBackoffMs(attempts)`.
// Wir laufen in einem setInterval + bei `online`-Event + bei `visibilitychange`.

import { getDb, deleteDatabase, resetDbForTests } from '../../db/database'
import type {
  AkkuBestellung,
  Artikel,
  ArtikelStandortMindestbestand,
  Buchung,
  BestandZeile,
  Einstellung,
  EtikettenBogenLayout,
  Hersteller,
  InventurPosition,
  InventurStichtag,
  MindestbestandEreignis,
  Netzteil,
  OutboxEintrag,
  OutboxOp,
  Projekt,
  Projektakku,
  Standort,
} from '../../db/types'
import { jetztIso, neueUuid } from '../../domain/ids'
import { normalisiereRabattsatz } from '../../domain/rabatt'
import { setApiBaseUrl } from '../../auth/api'
import { sessionLesen } from '../../auth/session'
import {
  leseGerateId,
  leseZuletztAngewendeterReset,
  schreibeZuletztAngewendeterReset,
} from '../../auth/device'
import { prepareRoleForSync } from './preise'
import { version } from '../../version'

// ---------- Konfiguration ----------

const BATCH_SIZE = 200
/** Maximales Backoff-Intervall, wenn der Server nichts Konkreteres sagt. */
const BACKOFF_CAP_MS = 60_000
/** Hard cap für ein vom Server vorgegebenes Retry-After (Cloudflare 502: 60s). */
const RETRY_AFTER_CAP_MS = 5 * 60_000
/** Anzahl Fehlversuche, nach denen ein Outbox-Item stillgelegt wird. */
const QUARANTINE_THRESHOLD = 5
/** Server-Codes, die ein Item sofort stilllegen (kein Retry hilft). */
const HARD_QUARANTINE_CODES = new Set([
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

function categorizeStatus(status: number): SyncHttpError['category'] {
  if (status === 401 || status === 403) return 'auth'
  if (status >= 400 && status < 500) return 'validation'
  if (status >= 500) return 'origin-unavailable'
  return 'http'
}

async function readErrorBody(res: Response): Promise<string> {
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

// ---------- Typen ----------

export interface SyncSnapshot {
  serverTime: string
  since: string
  artikel: Artikel[]
  standorte: Standort[]
  commission: Projekt[]
  buchungen: Buchung[]
  /** Hersteller-Stammdaten (Bestellkontakt), LWW wie die uebrigen Stammdaten.
   *  Optional, damit aeltere Server-Antworten und Test-Fixtures weiter laden. */
  hersteller?: Hersteller[]
  /** Mindestbestand je (Artikel, Standort), sparse. Optional, damit
   *  aeltere Server-Antworten und Test-Fixtures weiter laden. */
  artikelStandortMindestbestaende?: ArtikelStandortMindestbestand[]
  /** Akkutausch: eingebaute Netzteile. Optional (aeltere Server-Versionen
   *  kennen die Tabelle nicht). */
  akkuNetzteile?: Netzteil[]
  /** Akkutausch: Projektbatterien je Quartal. Optional. */
  akkuProjekte?: Projektakku[]
  /** Akkutausch: archivierte Bestellungen (immutable snapshots). Optional. */
  akkuBestellungen?: AkkuBestellung[]
  /** Benutzerdefiniertes Bogen-Layout pro User (optional, aeltere Server-Versionen kennen es nicht). */
  etikettenBogenLayout?: EtikettenBogenLayout[]
  /** Cross-Device-synchronisierte Einstellungen. Pro User gefiltert. */
  einstellungen: Einstellung[]
  /**
   * Mindestbestand-Ereignisse, die der Server-Resolver seit
   * `mindestSince` ausgelöst hat. Append-only, getrieben vom
   * Marker `mindestbestand.lastPullAt` in `einstellungen`.
   */
  mindestbestandEreignisse: MindestbestandEreignis[]
  /**
   * Inventur-Stichtage: eingefrorene Bestands-Snapshots für die Buchhaltung.
   * Optional, damit ältere Server-Antworten und Test-Fixtures weiter laden.
   */
  inventurStichtage?: InventurStichtag[]
  /**
   * Inventur-Positionen: die einzelnen Positionen der Stichtage.
   * Optional, damit ältere Server-Antworten und Test-Fixtures weiter laden.
   */
  inventurPositionen?: InventurPosition[]
  /**
   * Materialisierter Bestand je (Artikel, Standort) — LWW auf `geaendertAm`,
   * Identität ist das Paar. Optional, damit ältere Server-Versionen (vor dem
   * Rebase / Materialisierten Bestand) weiter laden.
   */
  bestand?: BestandZeile[]
  /** Server-Zeitstempel, an dem `mindestbestandEreignisse` gefiltert
   *  wurde. Wir spiegeln den Wert zurück, damit der Client den
   *  Marker aktualisieren kann (Pagination-Support). */
  mindestSince?: string
  /** Epoche des letzten serverseitigen Restore (pg_restore), null wenn
   *  nie restauriert. Optional: aeltere Server liefern das Feld nicht —
   *  dann bleibt der normale inkrementelle Pfad aktiv. */
  restoreEpoch?: string | null
}

export interface PushResult {
  accepted: string[]
  /** Valid ops that changed nothing on the server (idempotent no-ops). */
  skipped?: Array<{ id: string; reason: string }>
  conflicts: Array<{ id: string; reason: string }>
  errors: Array<{
    id: string
    code: string
    message: string
    currentBestand?: number
    /** Nur bei code === 'INTERNAL' — Server-Stack + eingegangenes Payload,
     *  damit die PWA-Diagnose den Bug sichtbar macht. */
    stack?: string
    payload?: unknown
  }>
}

export interface TableCounts {
  artikel: number
  standorte: number
  commission: number
  buchungen: number
  /** Optional, damit aeltere Server-/Test-Fixtures ohne Hersteller-Zaehler laden. */
  hersteller?: number
  /** Optional, damit aeltere Server-/Test-Fixtures ohne den Zaehler laden. */
  artikelStandortMindestbestand?: number
  /** Optional, damit aeltere Server-/Test-Fixtures ohne die Zaehler laden. */
  akkuNetzteile?: number
  /** Optional, damit aeltere Server-/Test-Fixtures ohne die Zaehler laden. */
  akkuProjekte?: number
  /** Optional, damit aeltere Server-/Test-Fixtures ohne die Zaehler laden. */
  akkuBestellungen?: number
  /** Optional: Zaehler für Inventur-Stichtage. */
  inventurStichtage?: number
  /** Optional: Zaehler für Inventur-Positionen. */
  inventurPositionen?: number
  /** Optional: Zaehler für materialisierte Bestand-Zeilen. */
  bestand?: number
}

export interface ServerStatus {
  serverTime: string
  counts: TableCounts
}

/** Ein lokal vorhandener Datensatz, den der Server nicht kennt. */
export interface SyncLocalOnlyRecord {
  entity: 'artikel' | 'standort' | 'kommission' | 'hersteller'
  id: string
  /** Human-readable label (title/name/number) for the UI. */
  label: string
}

/** Per-table row counts that differ between IndexedDB and Postgres. */
export interface SyncDivergenceTable {
  table: string
  local: number
  server: number | null
}

/** Ein noch nicht zum Server übertragener Outbox-Eintrag. */
export interface SyncPendingItem {
  outboxId: string
  entity: string
  op: string
  payloadId: string
  /** Human-readable label of the payload (Titel/Name/Buchungsart). */
  label: string
  attempts: number
  lastError: string | null
  createdAt: string
}

/** Eine Buchung, die der Server nicht kennt (lokal als "nicht gespeichert" markiert). */
export interface SyncMissingBooking {
  id: string
  label: string
  createdAt: string
  reason: string | null
}

/** Ein Befund der Fehleranalyse — die eigentliche "Warum"-Ausgabe. */
export interface SyncFinding {
  level: 'error' | 'warn' | 'info'
  text: string
}

/**
 * Vollständige Fehleranalyse des Sync-Zustands. Wird nach jedem Sync-Lauf
 * neu berechnet und kann im Sync-Panel über "Fehleranalyse ausführen" auch
 * jederzeit manuell angestoßen werden.
 */
export interface SyncDiagnostics {
  /** Zeitpunkt der Analyse (ISO). */
  at: string
  /** Row-Counts aller Tabellen (lokal vs. Server). */
  tables: SyncDivergenceTable[]
  /** True, wenn mindestens eine Tabelle abweicht. */
  divergent: boolean
  /** Lokal vorhandene Datensätze, die der Server nicht kennt. */
  localOnly: SyncLocalOnlyRecord[]
  /** Gesamtzahl der local-only Datensätze (kann > localOnly.length sein). */
  localOnlyTotal: number
  /** Ausstehende Outbox-Einträge (noch nicht gepusht). */
  pendingItems: SyncPendingItem[]
  pendingTotal: number
  /** Buchungen, die der Server nicht übernommen hat. */
  missingBookings: SyncMissingBooking[]
  missingBookingsTotal: number
  /** Stillgelegte Outbox-Einträge. */
  quarantinedItems: QuarantinedItem[]
  /** Die Befunde — Klartext, was das Problem ist. */
  findings: SyncFinding[]
  /**
   * True, wenn der Server die Entitäts-Prüfung nicht unterstützt (alte
   * Server-Version). Dann sind die local-only-Aussagen nicht belastbar.
   */
  idCheckUnsupported: boolean
  /** False, wenn der Server-Status nicht abrufbar war. */
  serverReachable: boolean
}

/**
 * Result of the divergence diagnosis. Populated after a successful sync
 * when the row counts still differ and no local writes are pending.
 */
export interface SyncDivergence {
  tables: SyncDivergenceTable[]
  /** Up to 20 examples of locally present rows missing on the server. */
  localOnly: SyncLocalOnlyRecord[]
  /** Total number of local-only rows (may exceed `localOnly.length`). */
  localOnlyTotal: number
  /** Consecutive sync runs that ended with the same unresolved divergence. */
  streak: number
}

/** Wo der letzte Server-Fehler aufgetreten ist. */
export type SyncFailureSource = 'push' | 'snapshot' | 'status' | 'counts' | 'network' | null

/** Strukturierte Diagnose-Info für den letzten Fehler. */
export interface SyncLastFailure {
  /** Wann der Fehler aufgetreten ist (ISO). */
  at: string
  /** Welcher Sync-Schritt hat versagt. */
  source: SyncFailureSource
  /** HTTP-Status, falls zutreffend. */
  status: number | null
  /** Kurzer Code aus der Server-Antwort (z. B. "VALIDATION", "NEGATIVE_BESTAND"). */
  code: string | null
  /** Menschenlesbare Message. */
  message: string
  /** Vom Server gesetztes Retry-After (ms), falls vorhanden. */
  retryAfterMs: number | null
  /** Anzahl Outbox-Items, die im letzten Push abgelehnt wurden (errors+conflicts). */
  rejectedItems: number
  /** Erste paar Beispiele aus `result.errors` für Diagnose. `stack` und
   *  `payload` werden nur vom Server geliefert, wenn der Fehler
   *  unerwartet war (code === 'INTERNAL'). Die UI zeigt beides an —
   *  ohne diese Felder war der Bug "value.toISOString is not a function"
   *  nicht greifbar, weil nur die nackte Message sichtbar war. */
  sampleErrors: Array<{
    id: string
    code: string
    message: string
    stack?: string
    payload?: unknown
    currentBestand?: number
  }>
  /** Erste paar Outbox-Items mit lastError (sichtbar in der UI). */
  stuckItems: Array<{
    outboxId: string
    entity: string
    op: string
    payloadId: string
    attempts: number
    lastError: string | null
    createdAt: string
  }>
  /**
   * Details when the counts still differ after a completed sync run.
   * Present for code `UNRESOLVED_DIVERGENCE` (and only then).
   */
  divergence?: SyncDivergence
}

/**
 * Ein manuell stillgelegtes Outbox-Item. Erscheint im Sync-Panel
 * separat von "Stuck Items" — diese sind absichtlich gestoppt und
 * warten auf eine Entscheidung des Users.
 */
export interface QuarantinedItem {
  outboxId: string
  entity: string
  op: string
  payloadId: string
  attempts: number
  lastError: string | null
  quarantinedAt: string
  quarantineReason: string
  createdAt: string
}

export type SyncStep =
  | 'prepare'
  | 'push'
  | 'snapshot'
  | 'serverStatus'
  | 'counts'
  | 'reconcile'
  | 'done'
  | 'timeout'
  | null

export interface SyncStatus {
  status: 'idle' | 'syncing' | 'offline' | 'error' | 'origin-unavailable'
  pending: number
  /** Pending + quarantined items that still need an explicit user action. */
  unresolved: number
  /** Anzahl manuell stillgelegter Outbox-Items (Quarantäne). */
  quarantined: number
  /** Erste paar quarantinierte Items für die UI. */
  quarantinedItems: QuarantinedItem[]
  lastSyncAt: string | null
  lastError: string | null
  /** Counts pro Tabelle, zuletzt vom Server gemeldet. */
  serverCounts: TableCounts | null
  /** Counts pro Tabelle in der lokalen IndexedDB. */
  localCounts: TableCounts | null
  /** Server-Zeitpunkt der letzten Counts-Abfrage (ISO). */
  serverTime: string | null
  /** Wann der nächste Sync-Versuch starten soll (ISO). `null` = sofort erlaubt. */
  nextRetryAt: string | null
  /** Strukturierte Diagnose-Info für den letzten Fehler (oder `null`). */
  lastFailure: SyncLastFailure | null
  /** Vollständige Fehleranalyse (Findings, Details). Immer sichtbar. */
  diagnostics: SyncDiagnostics | null
  /** Last worker phase for UI/diagnostics. */
  lastStep: SyncStep
  lastStepAt: string | null
  lastErrorCode: string | null
  lastErrorAt: string | null
  lastErrorFingerprint: string | null
}

const LISTENERS = new Set<(s: SyncStatus) => void>()
let _status: SyncStatus = {
  status: 'idle',
  pending: 0,
  unresolved: 0,
  quarantined: 0,
  quarantinedItems: [],
  lastSyncAt: null,
  lastError: null,
  serverCounts: null,
  localCounts: null,
  serverTime: null,
  nextRetryAt: null,
  lastFailure: null,
  diagnostics: null,
  lastStep: null,
  lastStepAt: null,
  lastErrorCode: null,
  lastErrorAt: null,
  lastErrorFingerprint: null,
}
let _intervalHandle: ReturnType<typeof setInterval> | null = null
/**
 * Refs to the event listeners registered by `startSyncWorker`. Null before
 * `start`, null again after `stop` — prevents double registration when
 * `startSyncWorker` is called repeatedly (App.vue's `watchEffect`).
 */
let _onlineHandler: (() => void) | null = null
let _visibilityHandler: (() => void) | null = null
/** Handle of the boot tick (`setTimeout(tick, 2_000)`) from startSyncWorker. */
let _bootHandle: ReturnType<typeof setTimeout> | null = null
/**
 * `true` while the worker is stopped. `tick` checks this flag so an
 * `online`/`visibilitychange` event that is still queued after
 * `stopSyncWorker()` cannot start a sync. Critical for the "delete local
 * DB" flow: a sync there would immediately reopen and refill the database
 * that was just wiped.
 */
let _paused = false
/**
 * Hard latch: while set, `startSyncWorker()` ignores every call. Required
 * for the admin "delete local DB" flow — App.vue's `watchEffect` calls
 * `sync.start()` on every reactivity change and would otherwise revive
 * the worker in the middle of the reset. Cleared by a page reload (or by
 * `_resetSyncForTests()`).
 */
let _suspended = false
let _running = false
/** Anzahl der aufeinanderfolgenden Fehlversuche (für Backoff). */
let _consecutiveFailures = 0
/** Aufeinanderfolgende abgeschlossene Syncs mit unveränderter Divergenz. */
let _divergenceStreak = 0
/** Callback, der bei 401 einmalig aufgerufen wird, damit die App den
 *  Auth-Store zurücksetzen und zur Login-View navigieren kann. */
let _onAuthRevoked: (() => void) | null = null
/** Latch: verhindert mehrfaches Feuern von onAuthRevoked, bis ein
 *  erfolgreicher Push die Auth-Validität wieder bestätigt. */
let _authRevokedNotified = false
/**
 * Set when a caller asks for a sync while one is already running. The
 * pending run is started immediately after the current one finishes, so a
 * booking created mid-sync is not delayed until the next 30s tick.
 */
let _rerunRequested = false
let _rerunOpts: { token: string | null; apiBase: string } | null = null
let _runToken = 0
let _runAbort: AbortController | null = null
let _watchdogHandle: ReturnType<typeof setTimeout> | null = null

export function getSyncStatus(): SyncStatus {
  return _status
}

export function onSyncStatus(fn: (s: SyncStatus) => void): () => void {
  LISTENERS.add(fn)
  return () => LISTENERS.delete(fn)
}

function updateStatus(patch: Partial<SyncStatus>): void {
  _status = { ..._status, ...patch }
  for (const l of LISTENERS) l(_status)
}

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

async function pushOps(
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

interface ReconcileResult {
  present: string[]
  missing: string[]
  /**
   * Echo der geprüften Entität. Fehlt sie, läuft der Client gegen einen
   * älteren Server, der nur Buchungen prüfen kann — das Ergebnis wäre dann
   * nicht interpretierbar.
   */
  entity?: string
}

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
async function reconcileBookings(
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
async function collectMissingIds(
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
async function pendingPayloadIds(): Promise<Map<string, Set<string>>> {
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
async function missingBookingsTotal(): Promise<number> {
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

/**
 * Fuehrt die Fehleranalyse auf Abruf aus (Button im Sync-Panel) und
 * schreibt das Ergebnis in den Sync-Status. Aktualisiert zusaetzlich die
 * Counts, damit die Tabelle im Panel frisch ist.
 */
export async function runDiagnostics(opts: {
  token: string | null
  apiBase: string
}): Promise<SyncDiagnostics> {
  let serverCounts: TableCounts | null = null
  let serverTime: string | null = null
  try {
    const st = await fetchServerStatus(opts.apiBase, opts.token)
    serverCounts = st.counts
    serverTime = st.serverTime
  } catch {
    // offline / Server nicht erreichbar — die Findings sagen das.
  }
  const localCounts = await getLocalCounts()
  const diagnostics = await buildDiagnostics({
    apiBase: opts.apiBase,
    token: opts.token,
    localCounts,
    serverCounts,
  })
  updateStatus({
    diagnostics,
    localCounts,
    serverCounts,
    serverTime,
    ...(await syncCountPatch()),
  })
  return diagnostics
}

async function getLocalCounts(): Promise<TableCounts> {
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

async function nextBatch(): Promise<OutboxEintrag[]> {
  // WICHTIG: niemals `limit(BATCH_SIZE)` direkt auf die Outbox-Tabelle
  // setzen — sonst übersehen wir pending Items, wenn die ersten 200
  // bereits synced sind (Bug 2025-12). Stattdessen alle pending lesen
  // und die ersten BATCH_SIZE nehmen.
  const all = await getDb().outbox.orderBy('createdAt').toArray()
  return all.filter((o) => o.syncedAt == null && o.quarantinedAt == null).slice(0, BATCH_SIZE)
}

async function markSynced(id: string): Promise<void> {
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

async function markFailed(id: string, error: string): Promise<void> {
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
async function quarantine(id: string, reason: string): Promise<void> {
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

async function collectQuarantinedItems(limit: number): Promise<QuarantinedItem[]> {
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

async function syncCountPatch(): Promise<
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
async function resetOutboxAfterAuthRevoked(): Promise<void> {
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
async function collectStuckItems(limit = 5): Promise<SyncLastFailure['stuckItems']> {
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

function syncErrorFingerprint(
  source: SyncFailureSource,
  code: string,
  status: number | null,
  message: string,
): string {
  const normalized = message.replace(/\s+/g, ' ').trim().slice(0, 180)
  return `${source ?? 'unknown'}:${code}:${status ?? 0}:${normalized}`
}

// ---------- Snapshot-Merge ----------

export async function applySnapshot(snap: SyncSnapshot): Promise<void> {
  const db = getDb()
  await db.transaction(
    'rw',
    [
      db.artikel,
      db.hersteller,
      db.artikelStandortMindestbestaende,
      db.standorte,
      db.commission,
      db.buchungen,
      db.einstellungen,
      db.mindestbestandEreignisse,
      db.akkuNetzteile,
      db.akkuProjekte,
      db.akkuBestellungen,
      db.etikettenBogenLayout,
      db.inventurStichtage,
      db.inventurPositionen,
      db.bestand,
    ],
    async () => {
      // Artikel
      for (const a of snap.artikel) {
        const existing = await db.artikel.get(a.id)
        if (!existing) {
          await db.artikel.add(a)
        } else if ((a.geaendertAm ?? '') > (existing.geaendertAm ?? '')) {
          await db.artikel.put(a)
        }
      }
      // Hersteller — LWW wie die uebrigen Stammdaten.
      for (const h of snap.hersteller ?? []) {
        // Aelteres Server-Format ohne Rabattsatz -> 0 ("kein Rabatt bekannt").
        const row = { ...h, rabattsatz: normalisiereRabattsatz(h.rabattsatz) }
        const existing = await db.hersteller.get(row.id)
        if (!existing) {
          await db.hersteller.add(row)
        } else if ((row.geaendertAm ?? '') > (existing.geaendertAm ?? '')) {
          await db.hersteller.put(row)
        }
      }
      // Mindestbestand je (Artikel, Standort) — LWW auf geaendertAm,
      // Identitaet ist das Paar. Sparse: es gibt keine Loeschungen im
      // Snapshot (Cross-Device-Delete wird bewusst nicht propagiert; der
      // Server bleibt Source of Truth fuer die Ereignisse).
      for (const m of snap.artikelStandortMindestbestaende ?? []) {
        const existing = await db.artikelStandortMindestbestaende.get([m.artikelId, m.standortId])
        if (!existing) {
          await db.artikelStandortMindestbestaende.add(m)
        } else if (m.geaendertAm > existing.geaendertAm) {
          await db.artikelStandortMindestbestaende.put(m)
        }
      }
      // Akkutausch: Netzteile — LWW auf geaendertAm.
      for (const n of snap.akkuNetzteile ?? []) {
        const existing = await db.akkuNetzteile.get(n.id)
        if (!existing) {
          await db.akkuNetzteile.add(n)
        } else if (n.geaendertAm > existing.geaendertAm) {
          await db.akkuNetzteile.put(n)
        }
      }
      // Akkutausch: Projektakkus — LWW auf geaendertAm.
      for (const p of snap.akkuProjekte ?? []) {
        const existing = await db.akkuProjekte.get(p.id)
        if (!existing) {
          await db.akkuProjekte.add(p)
        } else if (p.geaendertAm > existing.geaendertAm) {
          await db.akkuProjekte.put(p)
        }
      }
      // Akkutausch: Bestell-Snapshots — immutable, the server timestamp wins.
      // A snapshot that was undone comes back with the storno flag; an older
      // server does not know the flag, then the local state is kept.
      for (const b of snap.akkuBestellungen ?? []) {
        const existing = await db.akkuBestellungen.get(b.id)
        if (existing?.storno && (b as { storno?: boolean }).storno === undefined) {
          await db.akkuBestellungen.put({
            ...b,
            storno: true,
            stornoAm: existing.stornoAm,
            stornoVon: existing.stornoVon,
            stornoVonKuerzel: existing.stornoVonKuerzel,
          })
          continue
        }
        await db.akkuBestellungen.put(b)
      }
      // Benutzerdefiniertes Bogen-Layout — LWW auf geaendertAm, Identität = id.
      for (const e of snap.etikettenBogenLayout ?? []) {
        const existing = await db.etikettenBogenLayout.get(e.id)
        if (!existing) {
          await db.etikettenBogenLayout.add(e)
        } else if ((e.geaendertAm ?? '') > (existing.geaendertAm ?? '')) {
          await db.etikettenBogenLayout.put(e)
        }
      }
      // Standorte
      for (const s of snap.standorte) {
        const existing = await db.standorte.get(s.id)
        if (!existing) {
          await db.standorte.add(s)
        } else if ((s.geaendertAm ?? '') > (existing.geaendertAm ?? '')) {
          await db.standorte.put(s)
        }
      }
      // Projekte
      for (const p of snap.commission) {
        const existing = await db.commission.get(p.id)
        if (!existing) {
          await db.commission.add(p)
        } else if ((p.geaendertAm ?? '') > (existing.geaendertAm ?? '')) {
          await db.commission.put(p)
        }
      }
      // Buchungen — append-only, nur insert wenn unbekannt
      for (const b of snap.buchungen) {
        const existing = await db.buchungen.get(b.id)
        if (!existing) await db.buchungen.add(b)
      }
      // Einstellungen — LWW auf geaendertAm, Identität = (key, userId).
      // IndexedDB-Konvention: null in userId wird als '' indexiert.
      for (const e of snap.einstellungen) {
        const indexedUserId = e.userId === null ? '' : e.userId
        const existing = await db.einstellungen.get([e.key, indexedUserId])
        if (!existing) {
          await db.einstellungen.add({ ...e, userId: indexedUserId })
        } else if (e.geaendertAm > existing.geaendertAm) {
          await db.einstellungen.put({ ...e, userId: indexedUserId })
        }
      }
      // Mindestbestand-Ereignisse — append-only, kein LWW.
      // Identität = `id` (UUID). Wenn der Server die gleiche UUID nochmal
      // schickt (z. B. nach `clearLocalDbAndPull`), wird der Eintrag
      // einfach überschrieben — id-basiertes `put` ist hier ok.
      for (const e of snap.mindestbestandEreignisse ?? []) {
        await db.mindestbestandEreignisse.put(e)
      }
      // Inventur-Stichtage — append-only, nie geändert. Identität = id.
      for (const s of snap.inventurStichtage ?? []) {
        const existing = await db.inventurStichtage.get(s.id)
        if (!existing) await db.inventurStichtage.add(s)
        else await db.inventurStichtage.put(s)
      }
      // Inventur-Positionen — append-only, nie geändert. Identität = id.
      for (const p of snap.inventurPositionen ?? []) {
        const existing = await db.inventurPositionen.get(p.id)
        if (!existing) await db.inventurPositionen.add(p)
        else await db.inventurPositionen.put(p)
      }
      // Bestand — materialisiert, LWW auf geaendertAm, Identität = Paar.
      for (const z of snap.bestand ?? []) {
        const existing = await db.bestand.get([z.artikelId, z.standortId])
        if (!existing) {
          await db.bestand.add(z)
        } else if (z.geaendertAm > existing.geaendertAm) {
          await db.bestand.put(z)
        }
      }
    },
  )

  // serverTime als lastPull speichern (für nächste Inkremental-Sync).
  // Diese beiden Marker sind global (userId=null) und nur Client-lokal —
  // sie werden NICHT zum Server gepusht.
  const now = jetztIso()
  await getDb().einstellungen.put({
    key: 'sync.lastPullAt',
    userId: '',
    value: snap.serverTime,
    geaendertAm: now,
  })
  await getDb().einstellungen.put({
    key: 'sync.lastPushAt',
    userId: '',
    value: snap.serverTime,
    geaendertAm: now,
  })
  // Marker für Mindestbestand-Ereignis-Snapshot: nur setzen, wenn der
  // Snapshot auch Events geliefert hat. Sonst würden wir einen
  // `mindestSince` vom Default-Wert auf den Server-Time setzen, obwohl
  // wir gar nicht wissen, ob alle bis dahin ausgelösten Events
  // enthalten waren. Wenn `mindestSince` vom Server nicht
  // zurückgespielt wird, fallen wir auf `serverTime` zurück — der
  // Server-Time ist die "sichere" Wahl, weil der Server bei einem
  // späteren Pull garantiert alle Events >= `serverTime` liefert.
  if ((snap.mindestbestandEreignisse?.length ?? 0) > 0) {
    await getDb().einstellungen.put({
      key: 'mindestbestand.lastPullAt',
      userId: '',
      value: snap.mindestSince ?? snap.serverTime,
      geaendertAm: now,
    })
  }
}

// ---------- Restore-Epoche ----------

/**
 * Client-lokaler Marker fuer die zuletzt gesehene serverseitige
 * Restore-Epoche (Dexie `einstellungen`, userId ''). Wird nie gepusht —
 * der Server filtert den Key aus Snapshot und Push (server-interne Keys).
 */
export const RESTORE_EPOCH_MARKER = 'server.restoreEpoch'

/**
 * Vergleicht die serverseitige Restore-Epoche mit dem lokalen Marker und
 * baut bei Abweichung die komplette lokale IndexedDB neu auf.
 *
 * Hintergrund: ein `pg_restore` ersetzt die Server-DB komplett durch einen
 * alten Stand. Der inkrementelle Sync kann dazu nie konvergieren:
 *   * restaurierte Zeilen tragen alte `geaendert_am` — vor `lastPullAt`
 *     liegend werden sie nie wieder ausgeliefert,
 *   * per Restore geloeschte Zeilen blieben lokal als Geister erhalten,
 *   * Outbox und Einstellungen der Vor-Restore-Welt wuerden alten Stand
 *     zurueck in die restaurierte Server-DB schreiben.
 *
 * Deshalb VOR dem Push-Check vorgehen (sonst ist die Kontamination langst
 * passiert):
 * Worker komplett stilllegen, IndexedDB hart loschen (Outbox inklusive),
 * vollen Snapshot ziehen, Epoche lokal speichern, Seite neu laden — damit
 * saemtliche Singletons (Pinia-Stores, Dexie) wieder auf einer frischen DB
 * arbeiten. Das ist derselbe Flow wie der manuelle Reset-Knopf in der
 * Entwicklungsansicht, nur automatisch und auf ALLEN Geraeten.
 *
 * Liefert true, wenn ein Reset durchgefuehrt wurde — der aufrufende
 * Sync-Lauf darf dann nicht weiterarbeiten.
 */
async function handleRestoreEpochMismatch(
  apiBase: string,
  token: string | null,
  signal: AbortSignal | null,
): Promise<boolean> {
  let serverEpoch: string | null
  try {
    serverEpoch = await fetchRestoreEpoch(apiBase, token, signal)
  } catch (e) {
    // Netzwerkfehler oder Server ohne Unterstuetzung (404 vor der
    // Epoch-Einfuehrung): normale inkrementelle Sync weiterfuehren.
    // Andere HTTP-Fehler (401/5xx) meldet der nachfolgende Sync ohnehin —
    // sie sollen hier kein Log-Feuer erzeugen.
    const http = e instanceof SyncHttpError ? e.status : null
    if (http === null) console.warn('[sync] Restore-Epoche-Check fehlgeschlagen:', e)
    return false
  }
  if (serverEpoch === null) return false
  const localEpoch = (await getDb().einstellungen.get([RESTORE_EPOCH_MARKER, '']))?.value ?? null
  if (serverEpoch === localEpoch) return false

  console.warn(
    '[sync] Restore-Epoche geaendert — lokale IndexedDB wird geloescht und vollstaendig neu aufgebaut',
  )
  try {
    // 1) Worker stilllegen (Suspend-Latch bis Reload): kein Tick und kein
    //    online/visibility-Trigger darf die frisch geloeschte DB wieder
    //    oeffnen oder teilbefuellen.
    suspendSyncWorker()

    // 2) Hartes Wischen: Verbindung schliessen, DB loeschen, frische
    //    Instanz. Damit ist auch die Outbox der Vor-Restore-Welt weg.
    const oldDb = getDb()
    oldDb.close()
    await deleteDatabase(oldDb)
    resetDbForTests()

    // 3) Vollstandiger Snapshot (kein `since`) in die frische DB.
    //    applySnapshot setzt dabei die lastPullAt-/mindestbestand-Marker.
    const full = await fetchSnapshot(apiBase, token, '', '1970-01-01T00:00:00.000Z')
    await applySnapshot(full)

    // 4) Epoche lokal merken (userId '' — wie die uebrigen Sync-Marker).
    await getDb().einstellungen.put({
      key: RESTORE_EPOCH_MARKER,
      userId: '',
      value: serverEpoch,
      geaendertAm: jetztIso(),
    })
  } finally {
    // Reload auch bei Fehlern des Pulls: die DB ist moeglicherweise schon
    // geloescht — ein Neustart laesst den Worker von vorn ziehen. Im
    // Test (jsdom) gibt es keine Navigation.
    if (!import.meta.env.TEST && typeof window !== 'undefined') {
      window.location.reload()
    }
  }
  return true
}

// ---------- Geraete-Reset-Flag ----------

/**
 * Leichter Probe-Request fuer das Geraete-Reset-Flag. Der Sync-Worker ruft
 * ihn pro Lauf auf; der Server antwortet mit `needsReset`, wenn das
 * Endgeraet seine lokale IndexedDB loeschen und neu vom Server aufbauen
 * soll (Flag `geraete.reset_am` neuer als der letzte lokal angewendete
 * Reset). Analog zur Restore-Epoche, aber pro Endgeraet statt global.
 */
export async function fetchDeviceHeartbeat(
  apiBase: string,
  token: string | null,
  deviceId: string,
  signal: AbortSignal | null = null,
): Promise<{ needsReset: boolean; resetAm: string | null }> {
  const lastApplied = leseZuletztAngewendeterReset()
  const res = await fetchWithTimeout(
    `${apiBase}/api/sync/device-heartbeat`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      credentials: 'include',
      body: JSON.stringify({
        deviceId,
        appVersion: version,
        lastAppliedResetAt: lastApplied ?? undefined,
      }),
    },
    SNAPSHOT_TIMEOUT_MS,
    signal,
  )
  if (!res.ok) {
    const body = await readErrorBody(res)
    throw new SyncHttpError(res.status, `Device-Heartbeat HTTP ${res.status}: ${body}`, {
      retryAfterMs: null,
      category: categorizeStatus(res.status),
    })
  }
  return (await res.json()) as { needsReset: boolean; resetAm: string | null }
}

/**
 * Merker: auf diesem Geraet liegt mindestens ein Sync-Fehler-Report auf dem
 * Server. Steht im localStorage (ausserhalb der IndexedDB), damit der
 * Merker einen Page-Reload und einen IndexedDB-Reset ueberlebt.
 * Nur wenn gesetzt, wird beim naechsten erfolgreichen Sync ein Loesch-Request
 * an den Server geschickt — sonst gaebe es bei jedem Sync-Tick (30 s) einen
 * nutzlosen Request.
 */
const LS_ERROR_REPORT_OFFEN = 'castel.sync.errorReportOffen'

function fehlerReportOffen(): boolean {
  try {
    return localStorage.getItem(LS_ERROR_REPORT_OFFEN) === '1'
  } catch {
    return false
  }
}

function setzeFehlerReportOffen(offen: boolean): void {
  try {
    if (offen) localStorage.setItem(LS_ERROR_REPORT_OFFEN, '1')
    else localStorage.removeItem(LS_ERROR_REPORT_OFFEN)
  } catch {
    // localStorage nicht verfuegbar — dann wird beim naechsten Fehler
    // erneut gemeldet. Unkritisch.
  }
}

/**
 * Sendet einen Sync-Fehler-Report an den Server. Der Report wird per
 * POST /api/sync/sync-error-report uebermittelt und ist fuer Admins in
 * der Entwicklungs-Ansicht (Geräteverwaltung) einsehbar.
 * Der Versand darf den Sync-Lauf nicht blockieren (Fehler werden still
 * ignoriert).
 */
async function sendSyncErrorReport(
  apiBase: string,
  token: string | null,
  failure: {
    source: SyncFailureSource
    code: string | null
    message: string
    status: number | null
    sampleErrors?: SyncLastFailure['sampleErrors']
  },
  diagnostics: SyncDiagnostics | null,
): Promise<void> {
  let deviceId: string
  try {
    deviceId = leseGerateId()
  } catch {
    return
  }
  const sample = failure.sampleErrors?.[0]
  try {
    const res = await fetchWithTimeout(
      `${apiBase}/api/sync/sync-error-report`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        credentials: 'include',
        body: JSON.stringify({
          deviceId,
          occurredAt: jetztIso(),
          source: failure.source ?? 'network',
          code: failure.code ?? 'UNKNOWN',
          message: failure.message,
          httpStatus: failure.status ?? null,
          stack: sample?.stack ?? null,
          payload: sample?.payload ?? null,
          diagnostics: diagnostics ?? null,
        }),
      },
      SNAPSHOT_TIMEOUT_MS,
    )
    if (!res.ok) {
      // Non-2xx (z. B. 400 VALIDATION) darf nicht als "gemeldet" gelten.
      console.warn(`[sync] Fehler-Report abgelehnt: HTTP ${res.status}`)
      return
    }
    // Der Server hat den Report gespeichert — er muss bei einem wieder
    // erfolgreichen Sync wieder geloescht werden.
    setzeFehlerReportOffen(true)
  } catch (e) {
    // Report-Versand darf den Sync nicht blockieren.
    console.warn('[sync] Fehler-Report konnte nicht gesendet werden:', e)
  }
}

/**
 * Loescht die Sync-Fehler-Reports dieses Geraets auf dem Server. Wird
 * aufgerufen, wenn der Sync wieder erfolgreich war — der Fehlerspeicher
 * soll dann wieder leer sein.
 * Sendet nur einen Request, wenn ueberhaupt ein Report existiert
 * (Merker im localStorage).
 */
async function clearSyncErrorReports(apiBase: string, token: string | null): Promise<void> {
  if (!fehlerReportOffen()) return
  let deviceId: string
  try {
    deviceId = leseGerateId()
  } catch {
    return
  }
  try {
    await fetchWithTimeout(
      `${apiBase}/api/sync/sync-error-report?deviceId=${encodeURIComponent(deviceId)}`,
      {
        method: 'DELETE',
        headers: {
          Accept: 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        credentials: 'include',
      },
      SNAPSHOT_TIMEOUT_MS,
    )
    setzeFehlerReportOffen(false)
  } catch (e) {
    // Der Merker bleibt gesetzt — beim naechsten erfolgreichen Sync wird
    // erneut geloescht.
    console.warn('[sync] Fehler-Reports konnten nicht geloescht werden:', e)
  }
}

/**
 * Pruft das Geraete-Reset-Flag und baut bei Bedarf die komplette lokale
 * IndexedDB neu auf. Analog `handleRestoreEpochMismatch`, aber pro
 * Endgeraet statt global: das Flag gilt nur fuer dieses eine Geraet.
 *
 * Liefert true, wenn ein Reset durchgefuehrt wurde — der aufrufende
 * Sync-Lauf darf dann nicht weiterarbeiten.
 */
async function handleDeviceReset(
  apiBase: string,
  token: string | null,
  signal: AbortSignal | null,
): Promise<boolean> {
  let deviceId: string
  try {
    deviceId = leseGerateId()
  } catch {
    // localStorage nicht verfuegbar: Flag nicht prüfbar.
    return false
  }
  let data: { needsReset: boolean; resetAm: string | null }
  try {
    data = await fetchDeviceHeartbeat(apiBase, token, deviceId, signal)
  } catch (e) {
    const http = e instanceof SyncHttpError ? e.status : null
    if (http === null) console.warn('[sync] Device-Heartbeat fehlgeschlagen:', e)
    return false
  }
  if (!data.needsReset) return false

  console.warn(
    '[sync] Geraete-Reset-Flag gesetzt — lokale IndexedDB wird geloescht und neu aufgebaut',
  )
  try {
    suspendSyncWorker()

    const oldDb = getDb()
    oldDb.close()
    await deleteDatabase(oldDb)
    resetDbForTests()

    const full = await fetchSnapshot(apiBase, token, '', '1970-01-01T00:00:00.000Z')
    await applySnapshot(full)

    // Merken, dass der Flag-Zeitstempel angewendet wurde. Das Merkmal
    // ueberlebt den harten IndexedDB-Loesche nicht (der wird gerade
    // durchgefuehrt) — deshalb im localStorage ausserhalb der DB.
    schreibeZuletztAngewendeterReset(data.resetAm ?? null)
  } finally {
    if (!import.meta.env.TEST && typeof window !== 'undefined') {
      window.location.reload()
    }
  }
  return true
}

/**
 * Einmaliger Geraete-Reset-Check ausserhalb des regulären Sync-Ticks
 * (z. B. direkt nach dem Login). Fehler werden intern geloggt und nicht
 * weitergereicht — der naechste Tick versucht es erneut.
 */
export async function checkDeviceReset(apiBase: string, token: string | null): Promise<void> {
  if (!token) return
  try {
    await handleDeviceReset(apiBase, token, null)
  } catch {
    // Intern geloggt; der naechste Tick versucht es erneut.
  }
}

// ---------- Sync-Hauptaufruf ----------

/**
 * Stillgelegt ein Outbox-Item, wenn der Server es dauerhaft ablehnt.
 * Bedingungen:
 *  - Fehler-Code in HARD_QUARANTINE_CODES (z. B. unbekannte Referenz)
 *  - ODER attempts hat QUARANTINE_THRESHOLD erreicht
 * Idempotent: bereits quarantinierte Items werden nicht doppelt markiert.
 */
async function maybeQuarantine(
  outboxId: string,
  row: OutboxEintrag | undefined,
  errorCode: string,
): Promise<void> {
  if (!row || row.quarantinedAt !== null) return
  const hard = HARD_QUARANTINE_CODES.has(errorCode)
  const exhausted = row.attempts >= QUARANTINE_THRESHOLD
  if (hard || exhausted) {
    const reason = hard
      ? `Server lehnt dauerhaft ab (${errorCode})`
      : `Nach ${row.attempts} Fehlversuchen stillgelegt`
    await quarantine(outboxId, reason)
  }
}

export async function runSync(opts: { token: string | null; apiBase: string }): Promise<void> {
  // While the worker is stopped (e.g. during the admin local-DB reset) NO
  // sync may run — it would immediately reopen the freshly wiped IndexedDB
  // and partly refill it.
  if (_paused) return
  if (_running) return

  const runToken = ++_runToken
  const timeoutToken = runToken + 1
  _running = true
  _runAbort = new AbortController()
  const signal = _runAbort.signal

  const safeUpdate = (patch: Partial<SyncStatus>): void => {
    if (_runToken === runToken) updateStatus(patch)
  }
  const setStep = (step: SyncStep): void => {
    safeUpdate({ lastStep: step, lastStepAt: jetztIso() })
  }

  _watchdogHandle = setTimeout(() => {
    if (_runToken !== runToken || !_running) return
    const err = new SyncTimeoutError(`Sync-Lauf nach ${RUN_TIMEOUT_MS}ms abgebrochen`)
    const at = jetztIso()
    const backoffMs = computeBackoffMs(_consecutiveFailures + 1)
    const nextRetryAt = backoffMs > 0 ? new Date(Date.now() + backoffMs).toISOString() : null

    _runToken = timeoutToken
    _running = false
    if (_watchdogHandle) {
      clearTimeout(_watchdogHandle)
      _watchdogHandle = null
    }
    _runAbort?.abort(err)
    _runAbort = null
    console.error('[sync]', err)
    _consecutiveFailures += 1
    updateStatus({
      status: 'error',
      lastError: err.message,
      lastFailure: {
        at,
        source: 'network',
        status: null,
        code: 'SYNC_TIMEOUT',
        message: err.message,
        retryAfterMs: null,
        rejectedItems: 0,
        sampleErrors: [],
        stuckItems: [],
      },
      lastStep: 'timeout',
      lastStepAt: at,
      lastErrorCode: 'SYNC_TIMEOUT',
      lastErrorAt: at,
      lastErrorFingerprint: syncErrorFingerprint('network', 'SYNC_TIMEOUT', null, err.message),
      nextRetryAt,
    })
    void sendSyncErrorReport(
      apiBase,
      token,
      {
        source: 'network',
        code: 'SYNC_TIMEOUT',
        message: err.message,
        status: null,
        sampleErrors: [],
      },
      null,
    )
    void Promise.all([
      syncCountPatch().catch(() => ({
        pending: _status.pending,
        unresolved: _status.unresolved,
        quarantined: _status.quarantined,
        quarantinedItems: _status.quarantinedItems,
      })),
      getLocalCounts().catch(() => _status.localCounts),
      collectStuckItems(5).catch(() => []),
    ]).then(([counts, localCounts, stuckItems]) => {
      if (_runToken !== timeoutToken) return
      updateStatus({
        ...counts,
        localCounts,
        lastFailure: {
          at,
          source: 'network',
          status: null,
          code: 'SYNC_TIMEOUT',
          message: err.message,
          retryAfterMs: null,
          rejectedItems: 0,
          sampleErrors: [],
          stuckItems,
        },
      })
    })
  }, RUN_TIMEOUT_MS)

  const { token, apiBase } = opts
  const session = sessionLesen()
  const currentUserId = session?.userId ?? null

  // Must run before `lastPull` is read: a promotion to a role with price
  // rights clears the marker so this run fetches a full snapshot
  // (including prices). Sessions aus aelteren Versionen kennen die
  // Berechtigungsliste noch nicht — dann zaehlt die Admin-Rolle.
  try {
    const hatEinkaufspreis = session
      ? session.berechtigungen
        ? session.berechtigungen.includes('einkaufspreis')
        : session.rollen
          ? session.rollen.includes('admin')
          : session.rolle === 'admin'
      : false
    await prepareRoleForSync(hatEinkaufspreis)
  } catch (e) {
    console.warn('[sync] role preparation failed:', e)
  }

  // 0) Restore-Epoche VOR dem Push pruefen: ein serverseitiger pg_restore
  //    hat die komplette DB ersetzt. Die Outbox der Vor-Restore-Welt duerfen
  //    wir nicht in die restaurierte Server-DB schreiben — bei Mismatch
  //    wird die lokale IndexedDB geloescht und vollstaendig neu gezogen.
  if (await handleRestoreEpochMismatch(apiBase, token, _runAbort?.signal ?? null)) {
    return
  }

  // 1) Geraete-Reset-Flag VOR dem Push pruefen: hat der Server fuer dieses
  //    Endgeraet einen lokalen DB-Reset angeordnet, duerfte die Outbox der
  //    Vor-Reset-Welt nicht mehr geschrieben werden — bei gesetztem Flag
  //    wird die lokale IndexedDB geloescht und vollstaendig neu gezogen.
  if (await handleDeviceReset(apiBase, token, _runAbort?.signal ?? null)) {
    return
  }

  const lastPull = (await getDb().einstellungen.get(['sync.lastPullAt', '']))?.value ?? null

  try {
    safeUpdate({ status: 'syncing', lastStep: 'prepare', lastStepAt: jetztIso() })
    // Latch: merkt, ob der Push-Handler Items abgelehnt hat.
    // Wird im success-Pfad genutzt, um den Status auf 'error' zu
    // belassen und die Diagnose nicht wegzuschmeißen.
    let hadPartialRejection = false

    // 1) Push
    setStep('push')
    const batch = await nextBatch()
    if (batch.length > 0) {
      // Wir behalten für jedes Item den Outbox-Eintrag, damit wir hinterher
      // die richtige outbox.id markieren können. Der Server antwortet mit
      // `op.payload.id` (Domain-UUID) — nicht mit der Outbox-UUID.
      const items: Array<{ outboxId: string; payloadId: string; entity: string }> = []
      const ops: Array<{ op: OutboxOp; entity: OutboxEintrag['entity']; payload: unknown }> = []
      for (const o of batch) {
        let payload: unknown
        try {
          payload = JSON.parse(o.payload)
        } catch (e) {
          // Korrupte Outbox-Zeile — markieren und überspringen.
          await markFailed(o.id, `CORRUPT_PAYLOAD: ${e instanceof Error ? e.message : String(e)}`)
          continue
        }
        const payloadId = payloadIdFor(o.entity, payload)
        if (payloadId === null) {
          await markFailed(o.id, 'MISSING_PAYLOAD_ID')
          continue
        }
        // Einstellungen pro User dürfen nur vom authentifizierten User
        // gepusht werden. Eine fremde userId würde vom Server mit
        // "Eine fremde User-ID ist nicht erlaubt" abgelehnt
        // (server/src/sync/resolver.ts:resolveEinstellung).
        //
        // Wir pushen solche Items nicht (vermeidet PARTIAL_REJECTED +
        // Endlos-Retry). Sind wir als *anderer* User angemeldet, gehören
        // sie zu einer fremden Sitzung und können in dieser Sitzung
        // nie gepusht werden — sie werden dann verworfen. Sonst (keine
        // Session) bleiben sie unangetastet, damit der passende User
        // sie beim nächsten Login nachholen kann.
        if (o.entity === 'einstellung') {
          const p = payload as { key?: unknown; userId?: unknown }
          const puid = p.userId
          const fremdeUserId =
            puid !== null && puid !== undefined && puid !== '' && String(puid) !== currentUserId
          if (fremdeUserId && currentUserId !== null) {
            // Fremde per-User-Einstellung: aus der Outbox entfernen. Sie
            // gehört zu einer anderen Anmeldung und würde jeden Sync als
            // "vom Server abgelehnt" melden — für den angemeldeten User
            // ist das eine irreführende Fehlermeldung (UNRESOLVED_DIVERGENCE).
            await getDb().outbox.delete(o.id)
            console.warn(
              `[sync] Fremde per-User-Einstellung verworfen (key=${String(p.key)}, user=${String(puid)})`,
            )
            continue
          }
          if (fremdeUserId) {
            // Keine Session: pushen wäre verboten, verwerfen wäre Datenverlust.
            continue
          }
        }
        items.push({ outboxId: o.id, payloadId, entity: o.entity })
        ops.push({ op: o.op, entity: o.entity, payload })
      }
      if (ops.length > 0) {
        let pushDeviceId: string | undefined
        try {
          pushDeviceId = leseGerateId()
        } catch {
          // Ohne Geräte-ID kann der Server den Fehler nicht einem Endgerät
          // zuordnen — der Push funktioniert trotzdem, der serverseitige
          // sync_error_reports-Fallback greift dann nicht.
        }
        try {
          const result = await pushOps(apiBase, token, ops, pushDeviceId, signal)
          if (_runToken !== runToken) return
          const acceptedIds = new Set(result.accepted)
          const skippedIds = new Set((result.skipped ?? []).map((s) => s.id))
          const conflictsById = new Map(result.conflicts.map((c) => [c.id, c.reason]))
          const errorsById = new Map(
            result.errors.map((e) => [e.id, { code: e.code, msg: `${e.code}: ${e.message}` }]),
          )
          // Diagnose: sammle die ersten paar Server-Fehler, damit die UI
          // zeigen kann, WARUM der Server das Item abgelehnt hat. Bei
          // INTERNAL-Fehlern reichen wir `stack` und `payload` 1:1
          // durch — das ist der einzige Weg, einen serverseitigen Bug
          // aus der PWA-Diagnose heraus zu debuggen.
          const sampleErrors: SyncLastFailure['sampleErrors'] = result.errors
            .slice(0, 3)
            .map((e) => ({
              id: e.id,
              code: e.code,
              message: e.message,
              ...(e.code === 'INTERNAL' ? { stack: e.stack, payload: e.payload } : {}),
              ...(typeof e.currentBestand === 'number' ? { currentBestand: e.currentBestand } : {}),
            }))
          const lastPushDiagnosis: Pick<SyncLastFailure, 'rejectedItems' | 'sampleErrors'> = {
            rejectedItems: result.conflicts.length + result.errors.length,
            sampleErrors,
          }
          for (const it of items) {
            const outboxRow = await getDb().outbox.get(it.outboxId)
            if (acceptedIds.has(it.payloadId) || skippedIds.has(it.payloadId)) {
              await markSynced(it.outboxId)
              // Erfolgreich gepushte Buchung: den lokalen materialisierten
              // Bestand des Paares fortführen und den pendingSync-Marker
              // entfernen. Skipped-Items (Duplikate etc.) verändern den
              // Server-Bestand nicht und werden nicht korrigiert.
              if (it.entity === 'buchung' && acceptedIds.has(it.payloadId)) {
                const b = await getDb().buchungen.get(it.payloadId)
                if (b && b.pendingSync === true) await patchBestandNachPush(b)
              }
            } else if (conflictsById.has(it.payloadId)) {
              // Quarantäne VOR markFailed — wenn das Item quarantiniert
              // wird, überschreibt das nachfolgende markFailed sonst die
              // quarantinedAt-Felder (Dexie's `update` würde das eigentlich
              // behalten, aber sicherheitshalber so rum).
              await maybeQuarantine(it.outboxId, outboxRow, 'CONFLICT')
              await markFailed(it.outboxId, `CONFLICT: ${conflictsById.get(it.payloadId)}`)
            } else if (errorsById.has(it.payloadId)) {
              const err = errorsById.get(it.payloadId)
              await maybeQuarantine(it.outboxId, outboxRow, err?.code ?? 'ERROR')
              await markFailed(it.outboxId, err?.msg ?? 'ERROR')
            }
            // Wenn der Server das Item weder in accepted noch in conflicts/errors
            // erwähnt, lassen wir es unangetastet — kein Hinweis auf Erfolg oder
            // Misserfolg, also besser nicht voreilig markieren.
          }
          // Wenn der Server einige Items abgelehnt hat, aber der Push insgesamt
          // 200 war, ist das ein "partieller Erfolg". Das ist KEIN fataler
          // Fehler — der Worker läuft normal weiter. Wir hängen die Diagnose
          // aber an den Status, damit die UI sie sehen kann.
          if (lastPushDiagnosis.rejectedItems > 0) {
            hadPartialRejection = true
            const msg = `Server hat ${lastPushDiagnosis.rejectedItems} von ${items.length} Items abgelehnt`
            const at = jetztIso()
            const stuckItems = await collectStuckItems(5)
            const counts = await syncCountPatch()
            safeUpdate({
              lastError: msg,
              lastFailure: {
                at,
                source: 'push',
                status: 200,
                code: 'PARTIAL_REJECTED',
                message: msg,
                retryAfterMs: null,
                ...lastPushDiagnosis,
                stuckItems,
              },
              ...counts,
              lastStep: 'push',
              lastStepAt: at,
              lastErrorCode: 'PARTIAL_REJECTED',
              lastErrorAt: at,
              lastErrorFingerprint: syncErrorFingerprint('push', 'PARTIAL_REJECTED', 200, msg),
            })
            void sendSyncErrorReport(
              apiBase,
              token,
              {
                source: 'push',
                code: 'PARTIAL_REJECTED',
                message: msg,
                status: 200,
                sampleErrors: lastPushDiagnosis.sampleErrors,
              },
              null,
            )
          }
        } catch (e) {
          if (_runToken !== runToken) return
          // Gesamter Push fehlgeschlagen (z. B. Netzwerk oder HTTP-Fehler).
          const http = e instanceof SyncHttpError ? e : null
          const timeout = e instanceof SyncTimeoutError ? e : null
          const msg = e instanceof Error ? e.message : String(e)
          const at = jetztIso()
          const source: SyncFailureSource = http ? 'push' : 'network'
          const code = timeout ? 'SYNC_TIMEOUT' : (http?.category ?? 'NETWORK')
          for (const it of items) await markFailed(it.outboxId, msg)
          const stuckItems = await collectStuckItems(5)
          const counts = await syncCountPatch()
          safeUpdate({
            lastError: msg,
            lastFailure: {
              at,
              source,
              status: http?.status ?? null,
              code,
              message: msg,
              retryAfterMs: http?.retryAfterMs ?? null,
              rejectedItems: 0,
              sampleErrors: [],
              stuckItems,
            },
            ...counts,
            lastErrorCode: code,
            lastErrorAt: at,
            lastErrorFingerprint: syncErrorFingerprint(source, code, http?.status ?? null, msg),
          })
          void sendSyncErrorReport(
            apiBase,
            token,
            {
              source,
              code,
              message: msg,
              status: http?.status ?? null,
              sampleErrors: [],
            },
            null,
          )
          throw e
        }
      }
    }

    // 2) Pull
    // Mindestbestand-Marker lesen: Default = "Anbeginn der Zeit" =
    //    komplettes Event-Set. Der Client schickt seinen letzten
    //    Event-Timestamp, um nur die Änderungen zu ziehen.
    setStep('snapshot')
    const lastMindestPull =
      (await getDb().einstellungen.get(['mindestbestand.lastPullAt', '']))?.value ?? null
    const snap = await fetchSnapshot(
      apiBase,
      token,
      lastPull ?? '1970-01-01T00:00:00.000Z',
      lastMindestPull ?? '1970-01-01T00:00:00.000Z',
      signal,
    )
    if (_runToken !== runToken) return
    await applySnapshot(snap)
    if (_runToken !== runToken) return

    // 3) Server-Status für Divergenz-Anzeige holen
    let serverCounts: TableCounts | null = _status.serverCounts
    let serverTime: string | null = _status.serverTime
    setStep('serverStatus')
    try {
      const st = await fetchServerStatus(apiBase, token, signal)
      if (_runToken !== runToken) return
      serverCounts = st.counts
      serverTime = st.serverTime
    } catch {
      // Counts sind nur Anzeige – Fehler hier sind nicht kritisch.
    }

    setStep('counts')
    let localCounts: TableCounts = await getLocalCounts()
    if (_runToken !== runToken) return

    // 4) Self-Healing: Wenn der inkrementelle Pull nichts brachte, aber
    //    der Server in mindestens einer Tabelle mehr Zeilen hat als
    //    lokal, ist der `lastPullAt`-Marker falsch (z. B. Client/Server-
    //    Clock-Drift, Artikel mit `geaendertAm` vor dem ersten Pull,
    //    oder eine Race-Condition zwischen Push und Pull). Wir löschen
    //    den Marker und holen den vollen Snapshot. Einmaliger Vorgang pro
    //    Sync-Lauf, damit wir nicht in einer Endlosschleife landen, falls
    //    der Server tatsächlich konsistent leer ist (lokal=server=0).
    if (
      lastPull !== null &&
      serverCounts !== null &&
      zaehleAbweichungen(localCounts, serverCounts) > 0 &&
      // Nur heilen, wenn der gerade ausgeführte Pull nichts geliefert
      // hat. Wenn der Pull Daten brachte und es trotzdem noch Lücken
      // gibt, ist das ein echter Konflikt (LWW) — kein Marker-Problem.
      snap.artikel.length === 0 &&
      snap.standorte.length === 0 &&
      snap.commission.length === 0 &&
      snap.buchungen.length === 0 &&
      snap.einstellungen.length === 0
    ) {
      console.warn(
        '[sync] self-healing: lastPullAt ungültig — Server hat mehr Zeilen als lokal, ' +
          'Pull lieferte nichts. Setze Marker zurück und hole vollen Snapshot.',
        { lastPull, localCounts, serverCounts },
      )
      if (_runToken !== runToken) return
      // Marker zurücksetzen: `value = ''` lässt runSync beim nächsten Lauf
      // `lastPull` als `null` lesen (siehe `?? null` weiter oben) und damit
      // den vollen Snapshot ziehen. Wir löschen NICHT die Zeile, weil
      // applySnapshot die Zeile sowieso neu schreibt — und `put` mit
      // leerem value ist robuster als `delete` (kein 404, kein Schema-Drift).
      await getDb().einstellungen.put({
        key: 'sync.lastPullAt',
        userId: '',
        value: '',
        geaendertAm: jetztIso(),
      })
      if (_runToken !== runToken) return
      const fullSnap = await fetchSnapshot(apiBase, token, '', '1970-01-01T00:00:00.000Z', signal)
      if (_runToken !== runToken) return
      await applySnapshot(fullSnap)
      if (_runToken !== runToken) return
      // Counts nach Heilung neu holen.
      try {
        const st = await fetchServerStatus(apiBase, token, signal)
        if (_runToken !== runToken) return
        serverCounts = st.counts
        serverTime = st.serverTime
      } catch {
        // Counts sind nur Anzeige.
      }
      // localCounts neu holen, sonst zeigt das Sync-Panel weiter die
      // alten (zu niedrigen) Werte, bis der nächste Tick läuft.
      try {
        localCounts = await getLocalCounts()
      } catch {
        // Counts sind nur Anzeige.
      }
    }

    if (_runToken !== runToken) return
    const notSavedRows = await getDb()
      .buchungen.filter((b) => b.nichtGespeichert === true)
      .count()
    const stillPending = await pendingCount()
    // Never reconcile while own writes are still queued: those bookings are
    // legitimately absent from the server yet and must not be flagged.
    const needsFullReconcile =
      stillPending === 0 &&
      serverCounts !== null &&
      localCounts !== null &&
      serverCounts.buchungen < localCounts.buchungen - notSavedRows
    if (stillPending === 0 && (needsFullReconcile || notSavedRows > 0)) {
      setStep('reconcile')
      await reconcileBookings(apiBase, token, signal, needsFullReconcile)
      if (_runToken !== runToken) return
    }

    // Bookings that were already flagged as "not saved" explain their own
    // divergence (and have a dedicated banner). Do not escalate them as an
    // unknown divergence, otherwise every sync would cry wolf.
    const notSavedAfterReconcile = await getDb()
      .buchungen.filter((b) => b.nichtGespeichert === true)
      .count()
    let unexplainedLocalCounts: TableCounts = {
      ...localCounts,
      buchungen: localCounts.buchungen - notSavedAfterReconcile,
    }

    // 5) Geister bereinigen: lokale Zeilen, die der Server nicht (mehr)
    //    kennt (z. B. auf einem anderen Gerät dort gelöscht). Ohne diesen
    //    Schritt bleibt die Divergenz dauerhaft bestehen — der inkrementelle
    //    Snapshot kann eine serverseitige Löschung nicht ausdrücken.
    if (serverCounts !== null) {
      try {
        const ghosts = await reconcileLocalOnly({
          apiBase,
          token,
          localCounts,
          serverCounts,
          signal,
        })
        if (ghosts.removed > 0) {
          console.warn(
            `[sync] ${ghosts.removed} lokale Zeile(n) entfernt — der Server kennt sie nicht mehr: ` +
              ghosts.details.join(', '),
          )
          // Counts neu holen, damit die Diagnose den bereinigten Stand sieht.
          try {
            localCounts = await getLocalCounts()
          } catch {
            // Counts sind nur Anzeige.
          }
          unexplainedLocalCounts = {
            ...localCounts,
            buchungen: localCounts.buchungen - notSavedAfterReconcile,
          }
        }
      } catch (e) {
        // Die Bereinigung ist optional — der Sync selbst war erfolgreich.
        console.warn('[sync] Geister-Bereinigung fehlgeschlagen:', e)
      }
    }

    // Fehleranalyse: Der Sync ist formal durchgelaufen, aber die Counts
    // passen weiterhin nicht. Die Analyse liefert Klartext-Befunde und
    // benennt die betroffenen Datensätze. Nach DIVERGENCE_ALERT_THRESHOLD
    // Laeufen eskaliert sie zu einem echten Fehler (Banner/Toast).
    let diagnostics: SyncDiagnostics | null = null
    let divergenceFailure: SyncLastFailure | null = null
    let divergenceEscalated = false
    try {
      diagnostics = await buildDiagnostics({
        apiBase,
        token,
        localCounts,
        serverCounts,
        signal,
      })
      if (_runToken !== runToken) return
      const divergent = zaehleAbweichungen(unexplainedLocalCounts, serverCounts) > 0
      if (divergent && !hadPartialRejection) {
        _divergenceStreak += 1
        divergenceEscalated = _divergenceStreak >= DIVERGENCE_ALERT_THRESHOLD
        const message =
          diagnostics.findings
            .filter((f) => f.level === 'error' || f.level === 'warn')
            .map((f) => f.text)
            .join(' ') || 'Sync konnte die Abweichung nicht beheben.'
        const at = jetztIso()
        divergenceFailure = {
          at,
          source: 'counts',
          status: null,
          code: 'UNRESOLVED_DIVERGENCE',
          message,
          retryAfterMs: null,
          rejectedItems: 0,
          sampleErrors: [],
          stuckItems: await collectStuckItems(5),
          divergence: {
            tables: diagnostics.tables.filter((t) => t.server !== null && t.local !== t.server),
            localOnly: diagnostics.localOnly,
            localOnlyTotal: diagnostics.localOnlyTotal,
            streak: _divergenceStreak,
          },
        }
      } else {
        _divergenceStreak = 0
      }
    } catch (e) {
      // Die Diagnose ist optional — der Sync selbst war erfolgreich.
      console.warn('[sync] diagnosis failed:', e)
      _divergenceStreak = 0
    }

    const counts = await syncCountPatch()
    if (_runToken !== runToken) return
    const finishedAt = jetztIso()
    const keepPartial = hadPartialRejection
    safeUpdate({
      status: keepPartial || divergenceEscalated ? 'error' : 'idle',
      lastSyncAt: finishedAt,
      // lastError/lastFailure nur zurücksetzen, wenn der aktuelle
      // Zyklus weder eine Ablehnung noch eine ungelöste Divergenz hatte
      // (und der catch-Block sie nicht schon überschrieben hat).
      lastError: keepPartial ? _status.lastError : (divergenceFailure?.message ?? null),
      lastFailure: keepPartial ? _status.lastFailure : divergenceFailure,
      ...counts,
      serverCounts,
      serverTime,
      localCounts,
      diagnostics,
      nextRetryAt: null,
      lastStep: 'done',
      lastStepAt: finishedAt,
      lastErrorCode: keepPartial ? _status.lastErrorCode : (divergenceFailure?.code ?? null),
      lastErrorAt: keepPartial ? _status.lastErrorAt : (divergenceFailure?.at ?? null),
      lastErrorFingerprint: keepPartial
        ? _status.lastErrorFingerprint
        : divergenceEscalated && divergenceFailure
          ? syncErrorFingerprint('counts', 'UNRESOLVED_DIVERGENCE', null, divergenceFailure.message)
          : null,
    })
    // Eine eskalierte Divergenz ist ein echter Sync-Fehler, der auch auf dem
    // Server landen muss — sonst sieht der Admin ihn nie. Die anderen
    // Fehlerpfade melden via sendSyncErrorReport; dieser Erfolgs-Pfad tat es
    // bisher nicht.
    if (divergenceEscalated && divergenceFailure) {
      void sendSyncErrorReport(apiBase, token, divergenceFailure, diagnostics)
    }
    _consecutiveFailures = 0
    // Erfolgreicher Push beweist: Token ist wieder gültig (oder war es die
    // ganze Zeit, z. B. nach manuellem Re-Login). Latch lösen.
    _authRevokedNotified = false
    // Sync läuft wieder — die Sync-Fehler-Reports auf dem Server loeschen,
    // damit der Fehlerspeicher nicht alte Fehler anzeigt.
    if (!keepPartial && !divergenceEscalated) {
      void clearSyncErrorReports(apiBase, token)
    }
  } catch (e) {
    if (_runToken !== runToken) return
    const msg = e instanceof Error ? e.message : String(e)
    let localCounts: TableCounts | null = _status.localCounts
    try {
      localCounts = await getLocalCounts()
    } catch {
      // Counts sind nur Anzeige – Fehler hier sind nicht kritisch.
    }
    if (_runToken !== runToken) return

    const isNetwork = /Failed to fetch|NetworkError|fetch|load failed/i.test(msg)
    const http = e instanceof SyncHttpError ? e : null
    const timeout = e instanceof SyncTimeoutError ? e : null

    _consecutiveFailures++
    const backoffMs = computeBackoffMs(_consecutiveFailures)
    // Retry-After hat Vorrang, wenn der Server ihn gesetzt hat.
    const waitMs = http?.retryAfterMs ?? backoffMs
    const nextRetryAt = waitMs > 0 ? new Date(Date.now() + waitMs).toISOString() : null

    // Diagnose: nur übernehmen, wenn der innere Push-Handler in DIESEM Lauf
    // einen partiellen Reject gemeldet hat. Eine alte Divergenz-Diagnose aus
    // dem vorherigen Lauf darf einen echten Netzwerk-/Snapshot-Fehler nicht
    // als 'counts' etikettieren.
    const existingFailure = _status.lastFailure
    const keepPushFailure = existingFailure?.source === 'push'
    const at = jetztIso()
    const source: SyncFailureSource =
      keepPushFailure && existingFailure
        ? existingFailure.source
        : timeout || isNetwork
          ? 'network'
          : 'snapshot'
    const code = timeout ? 'SYNC_TIMEOUT' : (http?.category ?? (isNetwork ? 'NETWORK' : 'UNKNOWN'))
    const newFailure: SyncLastFailure = {
      at,
      source,
      status: http?.status ?? null,
      code,
      message: msg,
      retryAfterMs: http?.retryAfterMs ?? null,
      rejectedItems: keepPushFailure ? (existingFailure?.rejectedItems ?? 0) : 0,
      sampleErrors: keepPushFailure ? (existingFailure?.sampleErrors ?? []) : [],
      stuckItems: await collectStuckItems(5),
    }
    if (_runToken !== runToken) return
    const counts = await syncCountPatch()
    if (_runToken !== runToken) return
    console.error('[sync]', code, msg, {
      source,
      status: newFailure.status,
      step: _status.lastStep,
    })
    const failurePatch: Partial<SyncStatus> = {
      lastError: msg,
      ...counts,
      localCounts,
      lastFailure: newFailure,
      lastErrorCode: code,
      lastErrorAt: at,
      lastErrorFingerprint: syncErrorFingerprint(source, code, newFailure.status, msg),
    }

    // Auch im Fehlerfall eine Analyse liefern: der User soll sofort sehen,
    // was gerade klemmt (Netzwerk, Auth, abgelehnte Ops, Warteschlange).
    try {
      const diagnostics = await buildDiagnostics({
        apiBase,
        token,
        localCounts: localCounts ?? (await getLocalCounts()),
        serverCounts: _status.serverCounts,
        signal,
      })
      if (_runToken !== runToken) return
      const withError: SyncFinding = {
        level: 'error',
        text: `Sync abgebrochen (${code}): ${msg}`,
      }
      failurePatch.diagnostics = {
        ...diagnostics,
        findings: [withError, ...diagnostics.findings],
      }
    } catch {
      // Analyse ist optional.
    }

    void sendSyncErrorReport(apiBase, token, newFailure, failurePatch.diagnostics ?? null)

    if (isNetwork) {
      safeUpdate({
        ...failurePatch,
        status: 'offline',
        nextRetryAt,
      })
    } else if (http?.category === 'origin-unavailable') {
      // 5xx: Server/Origin ist down — kein Punkt, alle 30s zu hämmern.
      safeUpdate({
        ...failurePatch,
        status: 'origin-unavailable',
        nextRetryAt,
      })
    } else if (http?.category === 'auth') {
      // Token abgelaufen o. ä. — User muss sich neu einloggen.
      // Outbox-Items NICHT weiter hochzählen, sonst rennt die Loop
      // endlos mit attempts=200+. Wir setzen den nextRetryAt auf null
      // (Worker pausiert, bis der User manuell re-synct), schicken
      // einen Auth-Reset-Callback an die App, und resetten lastError/
      // attempts/lastError der Outbox-Items (sie sind nicht wirklich
      // kaputt — der Token ist es).
      await resetOutboxAfterAuthRevoked()
      if (_runToken !== runToken) return
      safeUpdate({
        ...failurePatch,
        status: 'error',
        lastError: 'Sitzung abgelaufen — bitte neu anmelden.',
        nextRetryAt: null,
      })
      // Callback NUR aufrufen, wenn er noch nicht im aktuellen
      // Auth-Invalid-Zyklus gefeuert wurde. Verhindert Endlos-Trigger,
      // falls die App den Worker nicht stoppt.
      if (!_authRevokedNotified) {
        _authRevokedNotified = true
        // Schutz: bei erfolgreichem Push zurücksetzen.
        try {
          _onAuthRevoked?.()
        } catch (e) {
          console.error('onAuthRevoked callback failed:', e)
        }
      }
    } else {
      safeUpdate({
        ...failurePatch,
        status: 'error',
        nextRetryAt,
      })
    }
  } finally {
    if (_runToken === runToken) {
      if (_watchdogHandle !== null) {
        clearTimeout(_watchdogHandle)
        _watchdogHandle = null
      }
      _runAbort = null
      _running = false
      if (_rerunRequested) {
        const opts = _rerunOpts
        _rerunRequested = false
        _rerunOpts = null
        if (opts) void runSync(opts)
      }
    }
  }
}

// ---------- Manueller Sync + Status-Refresh ----------

/**
 * Triggert einen Sync-Lauf sofort (Push + Pull + Server-Status).
 * Kein Effekt, wenn gerade schon ein Sync läuft.
 * Backoff wird ignoriert — der User hat explizit geklickt.
 */
export async function triggerSyncNow(opts: {
  token: string | null
  apiBase: string
}): Promise<void> {
  _consecutiveFailures = 0
  updateStatus({ nextRetryAt: null })
  if (_running) {
    _rerunRequested = true
    _rerunOpts = opts
    return
  }
  await runSync(opts)
}

/**
 * Holt frische Server-Counts, ohne einen vollen Sync zu fahren.
 * Aktualisiert auch die lokalen Counts.
 */
export async function refreshStatus(opts: {
  token: string | null
  apiBase: string
}): Promise<void> {
  let localCounts: TableCounts | null = _status.localCounts
  let serverCounts: TableCounts | null = _status.serverCounts
  let serverTime: string | null = _status.serverTime
  // This is a lightweight count refresh, not a sync run. A successful
  // status probe must not wipe the diagnosis of the last failed sync.
  let lastError: string | null = _status.lastError

  try {
    localCounts = await getLocalCounts()
  } catch {
    // s. o.
  }

  try {
    const st = await fetchServerStatus(opts.apiBase, opts.token)
    serverCounts = st.counts
    serverTime = st.serverTime
  } catch (e) {
    lastError = e instanceof Error ? e.message : String(e)
  }

  // Fehleranalyse mit aktualisieren — das Panel soll beim Öffnen immer
  // den aktuellen Stand zeigen, nicht nur Zählerstände.
  let diagnostics: SyncDiagnostics | null = null
  if (localCounts) {
    try {
      diagnostics = await buildDiagnostics({
        apiBase: opts.apiBase,
        token: opts.token,
        localCounts,
        serverCounts,
      })
    } catch (e) {
      console.warn('[sync] diagnostics failed:', e)
    }
  }

  updateStatus({
    localCounts,
    serverCounts,
    serverTime,
    lastError,
    diagnostics,
    ...(await syncCountPatch()),
  })
}

// ---------- Worker-Lifecycle ----------

export interface WorkerOptions {
  apiBase: string
  /** Funktion, die das aktuelle JWT liefert (z. B. aus Pinia-Store). */
  getToken: () => string | null
  /** Sync-Intervall in Sekunden. */
  intervalSek?: number
  /**
   * Wird aufgerufen, wenn der Server einen 401 liefert — Token ist abgelaufen
   * oder ungültig. Hier sollte der Auth-Store zurückgesetzt und ggf. zur
   * Login-View navigiert werden. Wird maximal einmal pro Auth-Invalid-Zyklus
   * gefeuert, damit sich der Sync-Worker nicht selbst verstrickt.
   */
  onAuthRevoked?: () => void
}

export function startSyncWorker(opts: WorkerOptions): void {
  if (_intervalHandle) return
  if (_suspended) return
  _paused = false
  setApiBaseUrl(opts.apiBase)
  _onAuthRevoked = opts.onAuthRevoked ?? null
  const intervalMs = (opts.intervalSek ?? 30) * 1000

  const tick = () => {
    if (_paused) return
    if (_running) return
    // Respektiere Backoff: wenn der letzte Lauf ein `nextRetryAt` gesetzt
    // hat, das in der Zukunft liegt, überspringen wir den Tick.
    if (_status.nextRetryAt) {
      const next = Date.parse(_status.nextRetryAt)
      if (Number.isFinite(next) && next > Date.now()) return
    }
    void runSync({ token: opts.getToken(), apiBase: opts.apiBase })
  }
  _intervalHandle = setInterval(tick, intervalMs)

  // Online-Event: Retry sofort versuchen, wenn der Origin wieder da ist.
  _onlineHandler = () => {
    if (_status.status === 'offline' || _status.status === 'origin-unavailable') {
      // Backoff zurücksetzen, damit wir nicht erst auf den nächsten Tick warten.
      _consecutiveFailures = 0
      updateStatus({ nextRetryAt: null })
    }
    tick()
  }
  window.addEventListener('online', _onlineHandler)
  _visibilityHandler = () => {
    if (document.visibilityState === 'visible') tick()
  }
  document.addEventListener('visibilitychange', _visibilityHandler)

  // Initial-Push nach kurzer Verzögerung (App-Boot)
  _bootHandle = setTimeout(tick, 2_000)
}

/**
 * Stops the worker completely: interval, boot timer AND the
 * `online`/`visibilitychange` listeners are removed.
 *
 * Removing the listeners is essential — a lingering `visibilitychange`
 * (tab switch during an admin reset) would otherwise start a sync that
 * immediately reopens and refills the database that was just wiped.
 * `_paused` is the additional hard latch: even an already-queued event can
 * no longer trigger a sync.
 */
export function stopSyncWorker(): void {
  if (_intervalHandle) {
    clearInterval(_intervalHandle)
    _intervalHandle = null
  }
  if (_bootHandle !== null) {
    clearTimeout(_bootHandle)
    _bootHandle = null
  }
  if (_onlineHandler) {
    window.removeEventListener('online', _onlineHandler)
    _onlineHandler = null
  }
  if (_visibilityHandler) {
    document.removeEventListener('visibilitychange', _visibilityHandler)
    _visibilityHandler = null
  }
  abortRunningSync('Sync-Worker gestoppt')
  _paused = true
}

/**
 * Invalidates the current run token and aborts its signal so an in-flight
 * sync stops at the next guard instead of continuing against a stopped /
 * suspended worker.
 */
function abortRunningSync(reason: string): void {
  if (!_runAbort) return
  _runToken += 1
  _running = false
  _rerunRequested = false
  _rerunOpts = null
  if (_watchdogHandle !== null) {
    clearTimeout(_watchdogHandle)
    _watchdogHandle = null
  }
  const controller = _runAbort
  _runAbort = null
  controller.abort(new SyncTimeoutError(reason))
}

/**
 * Same as `stopSyncWorker()`, plus a latch that blocks
 * `startSyncWorker()`. Meant for operations that need the local DB
 * exclusively (admin local-database reset): while the latch is set the
 * worker does not restart even if the app kicks it again. The latch is
 * only released by a page reload.
 */
export function suspendSyncWorker(): void {
  stopSyncWorker()
  _suspended = true
}

// ---------- Outbox-Append ----------

export async function queueOp(
  entity: OutboxEintrag['entity'],
  op: OutboxOp,
  payload: unknown,
  /**
   * Optional explicit creation timestamp (ISO). The worker pushes pending
   * items ordered by `createdAt`, and items created in the same millisecond
   * fall back to random primary-key order. The reseed flow needs a
   * deterministic order (master data before bookings, umlagerung halves
   * adjacent), so it may pass strictly increasing timestamps. Default: now.
   */
  createdAtIso?: string,
): Promise<void> {
  await getDb().outbox.add({
    id: neueUuid(),
    entity,
    op,
    payload: JSON.stringify(payload),
    createdAt: createdAtIso ?? jetztIso(),
    syncedAt: null,
    attempts: 0,
    lastError: null,
    quarantinedAt: null,
    quarantineReason: null,
  })
}

/**
 * Drops queued `einstellung` ops that the new write supersedes.
 *
 * A setting is a last-writer-wins upsert identified by `(key, userId)`, so an
 * older queued op for the same identity can never win against the value that
 * is queued now. Keeping it is not harmless either: a value the server
 * rejects (an incomplete inventory cut-off date such as `00.11.2026` written by an
 * older build) retried on every tick and finally sat in the quarantine, so the
 * user kept seeing a sync error long after fixing the field.
 *
 * Only unsynced items are touched — synced history stays. Quarantined items
 * are dropped too: once the local value has been corrected, re-enabling them
 * would push the rejected value again.
 *
 * Returns the number of dropped items.
 */
export async function verdraengeAeltereEinstellungsOps(
  key: string,
  userId: string | null,
  geaendertAm: string,
): Promise<number> {
  const db = getDb()
  const identitaet = payloadIdFor('einstellung', { key, userId })
  if (identitaet === null) return 0
  const kandidaten = await db.outbox.where('entity').equals('einstellung').toArray()
  const ids: string[] = []
  for (const o of kandidaten) {
    if (o.syncedAt != null) continue
    let payload: unknown
    try {
      payload = JSON.parse(o.payload)
    } catch {
      continue
    }
    if (payloadIdFor('einstellung', payload) !== identitaet) continue
    const bisherigeAm = (payload as { geaendertAm?: unknown }).geaendertAm
    if (typeof bisherigeAm === 'string') {
      const alt = Date.parse(bisherigeAm)
      const neu = Date.parse(geaendertAm)
      // A queued op that is strictly newer than the incoming write is not
      // superseded — keep it so the newer value still wins.
      if (!Number.isNaN(alt) && !Number.isNaN(neu) && alt > neu) continue
    }
    ids.push(o.id)
  }
  if (ids.length === 0) return 0
  await db.outbox.bulkDelete(ids)
  updateStatus(await syncCountPatch())
  console.warn(
    `[sync] ${ids.length} ältere Outbox-Op(s) für Einstellung "${key}" durch den aktuellen Wert ersetzt`,
  )
  return ids.length
}

/**
 * Gibt ein quarantiniertes Outbox-Item frei. Setzt attempts/lastError
 * zurück und entfernt quarantinedAt. Der Worker pusht es beim nächsten
 * Tick wieder.
 */
export async function releaseQuarantine(outboxId: string): Promise<void> {
  await getDb().outbox.update(outboxId, {
    attempts: 0,
    lastError: null,
    quarantinedAt: null,
    quarantineReason: null,
  })
  updateStatus(await syncCountPatch())
}

/**
 * Verwirft ein quarantiniertes Outbox-Item endgültig. Es wird aus der
 * Outbox entfernt; die zugehörige Domain-Zeile bleibt in der Regel
 * unverändert (der nächste Pull bringt den Server-Stand).
 *
 * Exception: a rejected booking (`buchung/create`) never reached the
 * server. Its local row still carries `pendingSync` and would keep
 * correcting the local stock forever. It is deleted together with the op,
 * and for a transfer (`paarId`) the other half and its op as well, so the
 * local stock matches the server again.
 */
export async function discardQuarantine(outboxId: string): Promise<void> {
  const db = getDb()
  await db.transaction('rw', db.outbox, db.buchungen, async () => {
    const e = await db.outbox.get(outboxId)
    if (!e) return
    await db.outbox.delete(outboxId)
    if (e.entity !== 'buchung' || e.op !== 'create') return
    let id: string | null = null
    try {
      id = payloadIdFor(e.entity, JSON.parse(e.payload) as unknown)
    } catch {
      return
    }
    const b = id ? await db.buchungen.get(id) : undefined
    if (!b || b.pendingSync !== true) return
    const weg = [b]
    if (b.paarId) {
      const partner = await db.buchungen.where('paarId').equals(b.paarId).toArray()
      weg.push(...partner.filter((x) => x.id !== b.id && x.pendingSync === true))
    }
    const ids = new Set(weg.map((x) => x.id))
    await db.buchungen.bulkDelete([...ids])
    const ops = await db.outbox
      .where('entity')
      .equals('buchung')
      .filter((o) => {
        if (o.syncedAt !== null) return false
        try {
          return ids.has(payloadIdFor(o.entity, JSON.parse(o.payload) as unknown) ?? '')
        } catch {
          return false
        }
      })
      .toArray()
    await db.outbox.bulkDelete(ops.map((o) => o.id))
  })
  updateStatus(await syncCountPatch())
}

// ---------- Test-Helfer ----------

/**
 * Setzt den internen Sync-State (Counter, Status, lastError) zurück.
 * Nur in Tests verwenden.
 */
export function _resetSyncForTests(): void {
  _status = {
    status: 'idle',
    pending: 0,
    unresolved: 0,
    quarantined: 0,
    quarantinedItems: [],
    lastSyncAt: null,
    lastError: null,
    serverCounts: null,
    localCounts: null,
    serverTime: null,
    nextRetryAt: null,
    lastFailure: null,
    diagnostics: null,
    lastStep: null,
    lastStepAt: null,
    lastErrorCode: null,
    lastErrorAt: null,
    lastErrorFingerprint: null,
  }
  _consecutiveFailures = 0
  _divergenceStreak = 0
  _authRevokedNotified = false
  _onAuthRevoked = null
  _rerunRequested = false
  _rerunOpts = null
  _paused = false
  _suspended = false
  _runToken = 0
  _running = false
  if (_watchdogHandle !== null) {
    clearTimeout(_watchdogHandle)
    _watchdogHandle = null
  }
  if (_runAbort) {
    _runAbort.abort(new SyncTimeoutError('Sync reset for tests'))
    _runAbort = null
  }
  if (_intervalHandle) {
    clearInterval(_intervalHandle)
    _intervalHandle = null
  }
  if (_bootHandle !== null) {
    clearTimeout(_bootHandle)
    _bootHandle = null
  }
  if (_onlineHandler) {
    window.removeEventListener('online', _onlineHandler)
    _onlineHandler = null
  }
  if (_visibilityHandler) {
    document.removeEventListener('visibilitychange', _visibilityHandler)
    _visibilityHandler = null
  }
}

// Hilfsimporte (noUnusedLocals)
