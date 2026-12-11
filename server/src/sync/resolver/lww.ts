// Last-writer-wins upsert and timestamp normalisation shared by the resolvers.
// Split out of sync/resolver.ts; the public API is re-exported there.

import { eq, getTableColumns } from 'drizzle-orm'
import { PgTimestamp } from 'drizzle-orm/pg-core'
import {
  artikel,
  akkuNetzteile,
  akkuProjekte,
  buchungen,
  hersteller,
  projekte,
  standorte,
} from '../../db/schema.js'
import { applyLastWriterWinsMock } from '../__test-helpers__.js'
import type { Tx } from './stammdaten.js'

// ---------- Last-Writer-Wins ----------

export async function applyLastWriterWins(
  tx: Tx,
  table:
    | typeof artikel
    | typeof standorte
    | typeof projekte
    | typeof hersteller
    | typeof akkuNetzteile
    | typeof akkuProjekte,
  payload: Record<string, unknown>,
): Promise<void> {
  const id = payload['id'] as string
  const incomingGeaendertAm = toDateOrNow(payload['geaendertAm'])

  const existing = await tx.select().from(table).where(eq(table.id, id)).limit(1)
  const current = existing[0]
  if (!current) {
    // Server hat es nicht (kann bei create passieren, wenn race-condition) — insert
    await tx.insert(table).values(normalizeStammdatenTimestamps(table, payload) as never)
    return
  }
  // Drizzle's postgres-js-Driver liefert `timestamp with timezone` als ISO-String,
  // nicht als Date. Wir normalisieren auf Date, weil der Test-Helper (und jede
  // andere Logik) `.toISOString()` darauf aufruft.
  const serverGeaendertAm = toDateOrThrow(current.geaendertAm)
  // Reine Logik in Test-Helper extrahiert
  applyLastWriterWinsMock({
    serverGeaendertAm,
    incomingGeaendertAm,
    id,
  })
  await tx
    .update(table)
    .set(normalizeStammdatenTimestamps(table, payload) as never)
    .where(eq(table.id, id))
}

/**
 * Konvertiert Timestamp-Felder im Push-Payload von ISO-Strings auf
 * `Date`-Instanzen. Drizzle's `PgTimestamp.mapToDriverValue` ruft
 * naemlich `value.toISOString()` auf den Wert, der an `insert()`/
 * `update()` uebergeben wird — Strings haben diese Methode nicht und
 * der Push bricht mit `value.toISOString is not a function` ab. Die PWA
 * schickt timestamps als ISO-Strings (per zod-Schema validiert, nicht
 * transformiert), also muessen wir die Konvertierung hier serverseitig
 * machen. Werte, die bereits `Date` sind, bleiben unveraendert.
 *
 * `keys` ist die Liste der Timestamp-Felder, die konvertiert werden
 * sollen. Unterschiedliche Entitaeten haben unterschiedliche Felder:
 * - Stammdaten (artikel/standort/projekt): `geaendertAm`, `erstelltAm`
 * - Buchungen: `erstelltAm`, `clientEingabeAm`
 */
function normalizeTimestampFields(
  payload: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...payload }
  for (const key of keys) {
    const v = out[key]
    if (typeof v === 'string') {
      // Future timestamps are clamped to the server clock (SEC-009).
      out[key] = toDateOrNow(v)
    }
  }
  return out
}

/**
 * JS-Property-Namen (nicht die DB-Spaltennamen) aller TIMESTAMPTZ-Spalten
 * einer Drizzle-Tabelle. Die Keys werden aus dem Schema abgeleitet statt
 * hartkodiert: ein neues Timestamp-Feld (z. B. `artikel.bestelltAm`) ist
 * damit automatisch abgedeckt. Genau dieser Fall hat den Sync-Push mit
 * `value.toISOString is not a function` craschen lassen, weil die
 * Normalize-Liste nur `geaendertAm`/`erstelltAm` kannte.
 *
 * `date`-Spalten mit `mode: 'string'` (z. B. `akku_netzteile.einbaudatum`)
 * sind bewusst keine `PgTimestamp` und bleiben Strings.
 */
const timestampKeysCache = new WeakMap<object, readonly string[]>()

function timestampKeysOf(table: object): readonly string[] {
  const cached = timestampKeysCache.get(table)
  if (cached) return cached
  const columns = getTableColumns(table as never) as Record<string, unknown>
  const keys = Object.keys(columns).filter((key) => columns[key] instanceof PgTimestamp)
  timestampKeysCache.set(table, keys)
  return keys
}

/**
 * Entitaets-spezifischer Wrapper: normalisiert alle Timestamp-Felder, die
 * die Tabelle laut Schema hat. Logik liegt in `normalizeTimestampFields`.
 */
function normalizeEntityTimestamps(
  table: object,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  return normalizeTimestampFields(payload, timestampKeysOf(table))
}

/**
 * Stammdaten-spezifischer Wrapper (artikel/standorte/projekte/hersteller/
 * akku_*). Wird explizit mit der jeweiligen Tabelle aufgerufen, damit der
 * Aufruf-Code sprechend benannt ist.
 */
export function normalizeStammdatenTimestamps(
  table: object,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  return normalizeEntityTimestamps(table, payload)
}

/**
 * Buchungs-spezifischer Wrapper. Buchungen haben `erstelltAm` (Server-
 * Spaltenname) und `clientEingabeAm` (optional, UI-Erfassungszeit).
 * Beide muessen als `Date` an Drizzle uebergeben werden, sonst knallt
 * `mapToDriverValue` mit `value.toISOString is not a function`. Vorher
 * wurde das Feld nicht normalisiert — Bug, der jetzt symmetrisch zu
 * Stammdaten behoben ist.
 */
export function normalizeBuchungTimestamps(payload: Record<string, unknown>): Record<string, unknown> {
  return normalizeEntityTimestamps(buchungen, payload)
}

/**
 * Normalisiert einen Drizzle-Timestamp-Wert auf `Date`. Akzeptiert Date,
 * ISO-String oder numerische Epochen-Millisekunden. Wirft, wenn keines davon
 * vorliegt, weil ein nicht-erkannter Timestamp ein Bug wäre, den wir nicht
 * stillschweigend uebergehen wollen.
 */
export function toDateOrThrow(v: unknown): Date {
  if (v instanceof Date) return v
  if (typeof v === 'string') {
    const d = new Date(v)
    if (!Number.isNaN(d.getTime())) return d
  }
  if (typeof v === 'number') {
    const d = new Date(v)
    if (!Number.isNaN(d.getTime())) return d
  }
  throw new TypeError(`toDateOrThrow: nicht-erkannter Timestamp-Wert (${typeof v}): ${String(v)}`)
}

/**
 * Same as toDateOrThrow but clamps timestamps that lie in the future to
 * `now`. A future `geaendertAm` would otherwise beat every later write in
 * the LWW comparison (future-squatting, SEC-009). Clock skew of clients
 * stays tolerated — we only refuse timestamps ahead of the server clock.
 */
export function toDateOrNow(v: unknown): Date {
  const d = toDateOrThrow(v)
  const now = Date.now()
  return d.getTime() > now ? new Date(now) : d
}
