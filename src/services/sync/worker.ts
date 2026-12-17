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

import { getDb } from '../../db/database'
import type { OutboxEintrag, OutboxOp } from '../../db/types'
import { jetztIso, neueUuid } from '../../domain/ids'
import { setApiBaseUrl } from '../../auth/api'
import { jwtLesen, sessionLesen } from '../../auth/session'
import { erneuereToken } from '../../auth/refresh'
import { leseGerateId } from '../../auth/device'
import { prepareRoleForSync } from './preise'
import {
  DIVERGENCE_ALERT_THRESHOLD,
  HARD_QUARANTINE_CODES,
  QUARANTINE_THRESHOLD,
  RUN_TIMEOUT_MS,
  SyncHttpError,
  SyncTimeoutError,
  computeBackoffMs,
  payloadIdFor,
  zaehleAbweichungen,
} from './http'
import type {
  SyncDiagnostics,
  SyncFailureSource,
  SyncFinding,
  SyncLastFailure,
  SyncStatus,
  SyncStep,
  TableCounts,
} from './typen'
import { fetchServerStatus, fetchSnapshot, pushOps } from './api'
import { reconcileBookings, reconcileLocalOnly } from './self-healing'
import { buildDiagnostics, getLocalCounts } from './diagnose'
import {
  collectStuckItems,
  markFailed,
  markSynced,
  nextBatch,
  patchBestandNachPush,
  pendingCount,
  quarantine,
  resetOutboxAfterAuthRevoked,
  syncCountPatch,
  syncErrorFingerprint,
} from './outbox'
import { applySnapshot } from './apply-snapshot'
import {
  clearSyncErrorReports,
  handleDeviceReset,
  handleRestoreEpochMismatch,
  sendSyncErrorReport,
} from './geraet-reset'
export {
  DIVERGENCE_ALERT_THRESHOLD,
  PUSH_TIMEOUT_MS,
  SNAPSHOT_TIMEOUT_MS,
  SERVER_STATUS_TIMEOUT_MS,
  RUN_TIMEOUT_MS,
  computeBackoffMs,
  zaehleAbweichungen,
  payloadIdFor,
  parseRetryAfter,
  SyncTimeoutError,
  SyncHttpError,
  fetchWithTimeout,
} from './http'
export type {
  SyncSnapshot,
  PushResult,
  TableCounts,
  ServerStatus,
  SyncLocalOnlyRecord,
  SyncDivergenceTable,
  SyncPendingItem,
  SyncMissingBooking,
  SyncFinding,
  SyncDiagnostics,
  SyncDivergence,
  SyncFailureSource,
  SyncLastFailure,
  QuarantinedItem,
  SyncStep,
  SyncStatus,
} from './typen'
export { fetchSnapshot, fetchRestoreEpoch, fetchServerStatus } from './api'
export { reconcileLocalOnly } from './self-healing'
export type { ReconcileEntity, GhostReconcileResult } from './self-healing'
export { collectPendingItems, collectMissingBookings, buildDiagnostics } from './diagnose'
export { pendingCount, patchBestandNachPush } from './outbox'
export { applySnapshot } from './apply-snapshot'
export { RESTORE_EPOCH_MARKER, fetchDeviceHeartbeat, checkDeviceReset } from './geraet-reset'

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
/** Time of the last token renewal after a 401 — at most one per minute, so a
 *  401 that a fresh token does not cure cannot loop. */
let _letzterRefreshVersuch = 0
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

    // Expired JWT: renew it silently with the refresh cookie and run again
    // right away. Only a refused renewal ends the session (auth branch below).
    if (http?.status === 401 && Date.now() - _letzterRefreshVersuch > 60_000) {
      _letzterRefreshVersuch = Date.now()
      const erneuert = await erneuereToken(apiBase)
      if (_runToken !== runToken) return
      const neu = erneuert === 'ok' ? jwtLesen() : null
      if (neu && neu !== token) {
        _rerunRequested = true
        _rerunOpts = { token: neu, apiBase }
        return
      }
    }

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
  _letzterRefreshVersuch = 0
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
