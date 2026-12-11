// Bestandsformel: Σ buchungen.menge where storno=false und standortId = :s.
//
// Diese Datei hat zwei Schichten:
//   1) Pure-Funktionen (`berechneBestandPure` und Helfer) — exakt dieselbe
//      Logik wie in `src/domain/bestand.ts` der PWA. Ein Property-Test
//      (`src/domain/__tests__/bestand-paritaet.test.ts` auf PWA-Seite)
//      liest beide Quelldateien ein und verifiziert die Byte-Identität.
//   2) SQL-Layer (Drizzle) für den Server (`berechneBestand`,
//      `berechneBestaendeProArtikel`) — übersetzt dieselbe Formel in eine
//      aggregierte Query gegen Postgres. Dient dem Snapshot-Endpoint und
//      dem Negativ-Bestand-Check im Sync-Resolver.
//
// Wichtig: Der Sync-Resolver (`src/sync/resolver.ts`) importiert die
// SQL-Variante. Validierung + Schreiben bleiben im Resolver.

import { sql, eq, and } from 'drizzle-orm'
import { bestand, buchungen } from '../db/schema.js'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import * as schema from '../db/schema.js'

// ---------- Pure-Layer (byte-identisch zur PWA-Variante) ----------

/**
 * Strukturelles Minimum an Feldern, das die Pure-Funktionen brauchen.
 * Sowohl `Buchung` aus `src/db/types.ts` (PWA, Dexie) als auch die
 * Drizzle-Row aus `server/src/db/schema.ts` erfüllen diese Form.
 */
export interface BestandBuchung {
  standortId: string
  menge: number
  storno: boolean
}

/**
 * Bestand eines Artikels an einem Standort.
 * Zählt nur nicht-stornierte Buchungen. Bei umlagerung trägt die entnahme
 * die negative Menge an der Quelle, die einlagerung die positive am Ziel.
 * Inventur-Buchungen sind bereits als Differenz (soll - bestand) kodiert.
 */
export function berechneBestandPure(buchungen: BestandBuchung[], standortId: string): number {
  let summe = 0
  for (const b of buchungen) {
    if (b.storno) continue
    if (b.standortId === standortId) summe += b.menge
  }
  return summe
}

/**
 * Bestand eines Artikels aufgeschlüsselt nach Standort.
 */
export function berechneBestandProStandortPure(
  buchungen: BestandBuchung[],
): Map<string, number> {
  const map = new Map<string, number>()
  for (const b of buchungen) {
    if (b.storno) continue
    map.set(b.standortId, (map.get(b.standortId) ?? 0) + b.menge)
  }
  return map
}

/**
 * Summe aller (nicht-stornierten) Buchungen — nützlich für Inventur-Differenzen.
 */
export function summeAktiveBuchungenPure(buchungen: BestandBuchung[]): number {
  let summe = 0
  for (const b of buchungen) {
    if (!b.storno) summe += b.menge
  }
  return summe
}

// ---------- SQL-Layer (Drizzle / Postgres) ----------

export interface BestandResult {
  artikelId: string
  standortId: string
  menge: number
}

/**
 * Everything that can run a Drizzle `select` — pool connection or an open
 * transaction (`PgTransaction` extends `PgDatabase`, so both fit).
 *
 * Callers MUST pass the transaction handle they inserted into. Reading the
 * aggregate through the pool while the write is still uncommitted returns a
 * stale bestand: the freshly inserted booking is invisible on the pooled
 * connection. That bug made `mindestbestand_ereignisse.bestand_danach` store
 * values like 0 instead of the real bestand.
 */
export interface BestandQuerier {
  select: PostgresJsDatabase<typeof schema>['select']
}

/**
 * Bestand für einen Artikel an einem Standort (SQL-Layer).
 *
 * Modellierung (PLAN §4):
 *   * einlagerung / entnahme / inventur / kommission / storno
 *     → haben nur `standortId`; Menge positiv oder negativ.
 *   * umlagerung
 *     → als zwei Buchungen mit gleicher `paarId` gespeichert:
 *       - entnahme am Quellstandort mit negativer Menge (`standortId = von`)
 *       - einlagerung am Zielstandort mit positiver Menge (`standortId = nach`)
 *
 * Daher reicht die einfache Summe: alle Buchungen, deren `standortId = s`
 * (für Umlagerungen steht jede Teilbuchung bereits auf der betroffenen
 * Seite). Negativ ist erlaubt (zeigt die Konflikt-Situation nach
 * Offline-Buchungen); der Sync-Resolver lehnt das beim Push ab.
 *
 * NOTE: pass the transaction you wrote into (see `BestandQuerier`), not the
 * pool — otherwise the aggregate misses the uncommitted booking.
 */
export async function berechneBestand(
  querier: BestandQuerier,
  artikelId: string,
  standortId: string,
): Promise<number> {
  const rows = await querier
    .select({ total: sql<number>`coalesce(sum(${buchungen.menge}), 0)::int` })
    .from(buchungen)
    .where(
      and(
        eq(buchungen.artikelId, artikelId),
        eq(buchungen.storno, false),
        eq(buchungen.standortId, standortId),
      ),
    )
  return rows[0]?.total ?? 0
}

/**
 * Liste aller Bestände für einen Artikel (gruppiert nach Standort).
 * Wird im Snapshot-Endpoint und fürs Push-Audit benutzt.
 *
 * Jede Buchung trägt ihren `standortId` auf der betroffenen Seite (auch
 * Umlagerungs-Teilbuchungen), daher reicht eine einzelne gruppierte Query.
 */
export async function berechneBestaendeProArtikel(
  querier: BestandQuerier,
  artikelId: string,
): Promise<BestandResult[]> {
  const rows = await querier
    .select({
      sid: buchungen.standortId,
      total: sql<number>`coalesce(sum(${buchungen.menge}), 0)::int`,
    })
    .from(buchungen)
    .where(and(eq(buchungen.artikelId, artikelId), eq(buchungen.storno, false)))
    .groupBy(buchungen.standortId)

  const results: BestandResult[] = []
  for (const r of rows) {
    if (r.sid) results.push({ artikelId, standortId: r.sid, menge: r.total })
  }
  return results
}

/**
 * Materialisierte Bestand-Zeile für ein (Artikel, Standort)-Paar upserten.
 * Wird vom Sync-Resolver nach jeder gepuschten Buchung und vom Rebase-
 * Endpunkt geschrieben, damit die PWA den Bestand aus der `bestand`-Tabelle
 * bezieht (statt über die Summe lokaler Buchungen) und archivierte
 * Buchungen sicher aus dem Sync-Fenster herausfallen können.
 *
 * `querier` muss derselbe Transaktions-Handle sein wie der Buchungs-Insert
 * (siehe `berechneBestand`), sonst liest der Aggregate den ungecommiteten
 * Buchungswert nicht.
 */
export async function upsertBestandRow(
  querier: PostgresJsDatabase<typeof schema>,
  artikelId: string,
  standortId: string,
  menge: number,
): Promise<void> {
  // `geaendert_am` comes from the database clock at the moment of the write
  // (after the row lock), not from `new Date()` before it. Two pushes on the
  // same pair are serialised by the row lock, so the later write always
  // carries the later timestamp and wins the client-side LWW comparison.
  await querier
    .insert(bestand)
    .values({ artikelId, standortId, menge, geaendertAm: sql`clock_timestamp()` })
    .onConflictDoUpdate({
      target: [bestand.artikelId, bestand.standortId],
      set: { menge, geaendertAm: sql`clock_timestamp()` },
    })
}

/**
 * Serialises all writers of one (Artikel, Standort) pair until the end of the
 * transaction. Must be called BEFORE `berechneBestand` in a push: under READ
 * COMMITTED two concurrent pushes would otherwise each sum the journal
 * without the other's uncommitted booking, and the second `upsertBestandRow`
 * would overwrite the first with a value missing one booking. After the lock
 * the sum query sees the committed booking of the earlier transaction.
 */
export async function sperreBestandPaar(
  querier: PostgresJsDatabase<typeof schema>,
  artikelId: string,
  standortId: string,
): Promise<void> {
  await querier.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${artikelId} || '#' || ${standortId}, 0))`,
  )
}
