// Types shared by the sync worker and its UI.
// Split out of worker.ts; the public API is re-exported there.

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
  Projekt,
  Projektakku,
  Standort,
} from '../../db/types'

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
