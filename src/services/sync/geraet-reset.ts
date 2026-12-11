// Restore epoch, device heartbeat, sync error reports and device reset.
// Split out of worker.ts; the public API is re-exported there.

import { getDb, deleteDatabase, resetDbForTests } from '../../db/database'
import { jetztIso } from '../../domain/ids'
import {
  leseGerateId,
  leseZuletztAngewendeterReset,
  schreibeZuletztAngewendeterReset,
} from '../../auth/device'
import { version } from '../../version'
import {
  SNAPSHOT_TIMEOUT_MS,
  SyncHttpError,
  categorizeStatus,
  fetchWithTimeout,
  readErrorBody,
} from './http'
import type { SyncDiagnostics, SyncFailureSource, SyncLastFailure } from './typen'
import { fetchRestoreEpoch, fetchSnapshot } from './api'
import { applySnapshot } from './apply-snapshot'
// Cycle with worker.ts is intentional and only used at call time, never at
// module evaluation.
import { suspendSyncWorker } from './worker'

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
export async function handleRestoreEpochMismatch(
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
export async function sendSyncErrorReport(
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
export async function clearSyncErrorReports(apiBase: string, token: string | null): Promise<void> {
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
export async function handleDeviceReset(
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
