// Akkutausch resolvers: Netzteile, Projekte, Bestellungen (incl. Storno).
// Split out of sync/resolver.ts; the public API is re-exported there.

import { desc, eq } from 'drizzle-orm'
import { akkuBestellungen, akkuNetzteile, akkuProjekte } from '../../db/schema.js'
import { NichtLetzteBestellungError, ValidationError } from '../../domain/errors.js'
import { hatBerechtigung, pruefeAkkutauschRolle, pruefeBerechtigung, type Rolle } from '../../domain/rollen.js'
import type { Tx } from './stammdaten.js'
import { applyLastWriterWins, normalizeStammdatenTimestamps } from './lww.js'
import type { PushOp } from '../resolver.js'

// ---------- Akkutausch ----------

/**
 * Akkutausch-Daten (Netzteile, Projektakkus) sind Admin-only: Mitarbeiter
 * duerfen den Plan lesen, aber keine Geraete oder Projektbatterien anlegen.
 */
/**
 * Gemeinsamer Schreibpfad fuer die Akkutausch-Tabellen.
 *
 * - `create` legt an, ist aber idempotent (existiert die ID schon, gewinnt
 *   Last-Writer-Wins — aber nur mit Aenderungsrecht `darfAendern`).
 * - `update` nutzt Last-Writer-Wins auf `geaendertAm`.
 * - geloescht wird als Soft-Delete geschrieben (`geloescht = true`), damit
 *   die Loeschung auch auf anderen Geraeten ankommt.
 *
 * Die Kapazitaets-Felder sind NUMERIC in Postgres und kommen als Number
 * aus dem Client — sie werden vor dem Schreiben in Strings normalisiert
 * (Drizzle mapToDriverValue erwartet fuer numeric einen String).
 */
async function resolveAkkuDatensatz(
  tx: Tx,
  table: typeof akkuNetzteile | typeof akkuProjekte,
  op: { op: 'create' | 'update'; payload: Record<string, unknown> },
  numerischeFelder: readonly string[],
  darfAendern: boolean,
): Promise<void> {
  if (op.op === 'create' && !darfAendern) {
    const vorhanden = await tx
      .select({ id: table.id })
      .from(table)
      .where(eq(table.id, op.payload['id'] as string))
      .limit(1)
    // Retried create of an existing row: accepted, but changes nothing.
    if (vorhanden.length > 0) return
  }
  const payload: Record<string, unknown> = { ...op.payload }
  for (const feld of numerischeFelder) {
    const wert = payload[feld]
    if (typeof wert === 'number' && Number.isFinite(wert)) {
      payload[feld] = wert.toFixed(2)
    }
  }
  const id = payload['id'] as string
  if (op.op === 'create') {
    const existing = await tx.select().from(table).where(eq(table.id, id)).limit(1)
    if (existing.length > 0) {
      await applyLastWriterWins(tx, table, payload)
    } else {
      await tx.insert(table).values(normalizeStammdatenTimestamps(table, payload) as never)
    }
    return
  }
  await applyLastWriterWins(tx, table, payload)
}

export async function resolveAkkuNetzteil(
  tx: Tx,
  op: Extract<PushOp, { entity: 'akku_netzteil' }>,
  rollen: Rolle[],
): Promise<void> {
  await pruefeAkkutauschRolle(rollen)
  await resolveAkkuDatensatz(
    tx,
    akkuNetzteile,
    { op: op.op, payload: op.payload as Record<string, unknown> },
    ['kapazitaetAh'],
    true,
  )
}

export async function resolveAkkuProjekt(
  tx: Tx,
  op: Extract<PushOp, { entity: 'akku_projekt' }>,
  rollen: Rolle[],
): Promise<void> {
  // Project batteries may be ADDED by everyone who may book — editing and soft-deleting
  // (both arrive as `update`) stays reserved for admins.
  if (op.op !== 'create') {
    await pruefeAkkutauschRolle(rollen)
  } else if (!(await hatBerechtigung(rollen, 'akkutausch.verwalten'))) {
    await pruefeBerechtigung(rollen, 'buchung.erstellen', 'Projektakku anlegen')
  }
  await resolveAkkuDatensatz(
    tx,
    akkuProjekte,
    { op: op.op, payload: op.payload as Record<string, unknown> },
    ['artAh'],
    await hatBerechtigung(rollen, 'akkutausch.verwalten'),
  )
}

/**
 * Archives an order snapshot. Idempotent by UUID: a retried outbox item
 * changes nothing. The server owns `bestelltAm` so the incremental snapshot
 * query cannot miss the row because of client clock drift.
 *
 * `update` undoes the order ("rueckgaengig gemacht"). Only the last order
 * may be undone — the snapshot is kept as history and marked with
 * `storno = true`.
 */
export async function resolveAkkuBestellung(
  tx: Tx,
  op: Extract<PushOp, { entity: 'akku_bestellung' }>,
  rollen: Rolle[],
): Promise<void> {
  await pruefeAkkutauschRolle(rollen)
  const payload = op.payload as Record<string, unknown>
  const id = payload['id'] as string

  if (op.op === 'update') {
    await storniereAkkuBestellung(tx, id, payload)
    return
  }

  const existing = await tx
    .select()
    .from(akkuBestellungen)
    .where(eq(akkuBestellungen.id, id))
    .limit(1)
  if (existing.length > 0) return

  await tx.insert(akkuBestellungen).values({
    id,
    jahr: payload['jahr'] as number,
    quartal: payload['quartal'] as number,
    bestelltAm: new Date(),
    bestelltVon: payload['bestelltVon'] as string,
    bestelltVonKuerzel: payload['bestelltVonKuerzel'] as string,
    inventurDatum: (payload['inventurDatum'] as string | null) ?? null,
    inventurVonKuerzel: (payload['inventurVonKuerzel'] as string | null) ?? null,
    standortId: (payload['standortId'] as string | null) ?? null,
    storno: false,
    zeilen: payload['zeilen'],
  } as never)
}

/**
 * Undoes an order: the row stays as history and is marked with
 * `storno = true`. The server owns `stornoAm`.
 *
 * Only the newest snapshot may be undone — that keeps the archive intact
 * and matches the UI ("nur die letzte Bestellung").
 */
async function storniereAkkuBestellung(
  tx: Tx,
  id: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const existing = await tx
    .select()
    .from(akkuBestellungen)
    .where(eq(akkuBestellungen.id, id))
    .limit(1)
  const bestellung = existing[0]
  if (!bestellung) {
    throw new ValidationError('akku_bestellung', `Bestellung ${id} ist nicht vorhanden`)
  }
  // Idempotent: ein zweites Ruecknaehmen derselben Bestellung ist ein No-Op.
  if (bestellung.storno) return

  const [neueste] = await tx
    .select({ id: akkuBestellungen.id })
    .from(akkuBestellungen)
    .orderBy(desc(akkuBestellungen.bestelltAm), desc(akkuBestellungen.id))
    .limit(1)
  if (neueste?.id !== id) {
    throw new NichtLetzteBestellungError(id)
  }

  await tx
    .update(akkuBestellungen)
    .set({
      storno: true,
      stornoAm: new Date(),
      stornoVon: (payload['stornoVon'] as string | null) ?? null,
      stornoVonKuerzel: (payload['stornoVonKuerzel'] as string | null) ?? null,
    })
    .where(eq(akkuBestellungen.id, id))
}
