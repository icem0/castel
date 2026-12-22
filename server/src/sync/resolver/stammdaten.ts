// Master data resolvers: Artikel (incl. barcode guard), Hersteller, Standort, Mindestbestand je Standort, Projekt.
// Split out of sync/resolver.ts; the public API is re-exported there.

import { and, count, eq, ne } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import {
  artikel,
  artikelStandortMindestbestaende,
  buchungen,
  hersteller,
  mindestbestandEreignisse,
  projekte,
  standorte,
} from '../../db/schema.js'
import {
  BarcodeDuplikatError,
  ProtectedStandortError,
  UnbekannteReferenzError,
  ValidationError,
} from '../../domain/errors.js'
import { hatBerechtigung, pruefeBerechtigung, type Rolle } from '../../domain/rollen.js'
import { applyLastWriterWinsMock } from '../__test-helpers__.js'
import * as schema from '../../db/schema.js'
import { assertKeineAbhaengigkeiten } from './konflikt.js'
import {
  applyLastWriterWins,
  normalizeStammdatenTimestamps,
  toDateOrNow,
  toDateOrThrow,
} from './lww.js'
import type { PushOp } from '../resolver.js'

// ---------- Stammdaten-Resolver ----------

export type Tx = Parameters<Parameters<PostgresJsDatabase<typeof schema>['transaction']>[0]>[0]

/**
 * Stellt sicher, dass die im Artikel referenzierte Hersteller-ID existiert.
 * Der Outbox-Batch kann Hersteller- und Artikel-Op trennen (500er-Grenze);
 * dann kaeme der Artikel zuerst an und der FK wuerde knallen. Der
 * Platzhalter traegt einen Epoch-Zeitstempel, damit der echte (neuere)
 * Hersteller-Push ihn per LWW spaeter ueberschreiben darf.
 */
async function stelleHerstellerReferenzSicher(
  tx: Tx,
  payload: Record<string, unknown>,
): Promise<void> {
  const herstellerId = payload['herstellerId']
  if (typeof herstellerId !== 'string' || herstellerId === '') return
  const existing = await tx
    .select({ id: hersteller.id })
    .from(hersteller)
    .where(eq(hersteller.id, herstellerId))
    .limit(1)
  if (existing.length > 0) return
  await tx.insert(hersteller).values({
    id: herstellerId,
    name: '',
    geaendertAm: new Date(0),
    erstelltAm: new Date(0),
  })
}

export async function resolveArtikel(
  tx: Tx,
  op: Extract<PushOp, { entity: 'artikel' }>,
  rollen: Rolle[],
): Promise<void> {
  // Schreibzugriff: anlegen/bearbeiten braucht 'artikel.schreiben'
  // (user + lagerist + admin), loeschen zusaetzlich 'artikel.loeschen'.
  if (op.op === 'delete') {
    await pruefeBerechtigung(rollen, 'artikel.loeschen', 'Artikel loeschen')
  } else {
    await pruefeBerechtigung(rollen, 'artikel.schreiben', 'Artikel anlegen/bearbeiten')
  }
  // Kopie, damit der urspruengliche Push-Payload fuer Diagnose/Tests
  // unangetastet bleibt. Wer kein 'einkaufspreis' hat, darf den
  // vertraulichen Einkaufspreis weder setzen noch ueberschreiben:
  //   * create: explizit null (neue Artikel starten ohne Preis)
  //   * update: Feld entfernen -> der bestehende Server-Wert bleibt stehen
  //     (gilt auch fuer ein wiederholtes create auf eine vorhandene ID)
  const payload: Record<string, unknown> = { ...op.payload }
  const artikelId = payload['id'] as string
  const vorhanden =
    op.op === 'create' &&
    (await tx.select().from(artikel).where(eq(artikel.id, artikelId)).limit(1)).length > 0
  if (!await hatBerechtigung(rollen, 'einkaufspreis')) {
    if (op.op === 'create' && !vorhanden) {
      payload['einkaufspreis'] = null
    } else {
      delete payload['einkaufspreis']
    }
  }
  if (op.op !== 'delete') {
    await stelleHerstellerReferenzSicher(tx, payload)
    normalisiereBarcode(payload)
    await pruefeBarcodeEindeutig(tx, payload, artikelId)
  }

  if (op.op === 'create') {
    if (vorhanden) {
      // Idempotent: bereits vorhanden, einfach akzeptieren (Update-Fall)
      await schreibeArtikelMitBarcodeSchutz(payload, () =>
        applyLastWriterWins(tx, artikel, payload),
      )
    } else {
      await schreibeArtikelMitBarcodeSchutz(payload, () =>
        tx.insert(artikel).values(normalizeStammdatenTimestamps(artikel, payload) as never),
      )
    }
  } else if (op.op === 'update') {
    await schreibeArtikelMitBarcodeSchutz(payload, () =>
      applyLastWriterWins(tx, artikel, payload),
    )
  } else if (op.op === 'delete') {
    // Löschen ist nur erlaubt, solange keine referenzierenden Zeilen mehr
    // existieren. `buchungen.artikel_id` und `mindestbestand_ereignisse.
    // artikel_id` referenzieren `artikel.id` ohne ON DELETE CASCADE —
    // Postgres würde den DELETE sonst mit FK-Fehler abbrechen. Wir
    // prüfen vorab und werfen `HAS_DEPENDENCIES`, damit der Client
    // den Outbox-Eintrag quarantinieren und den User informieren kann.
    // Fotos hängen mit `ON DELETE CASCADE` an `artikel` und werden
    // automatisch mit aufgeräumt.
    const [bRes, eRes] = await Promise.all([
      tx.select({ c: count() }).from(buchungen).where(eq(buchungen.artikelId, artikelId)),
      tx
        .select({ c: count() })
        .from(mindestbestandEreignisse)
        .where(eq(mindestbestandEreignisse.artikelId, artikelId)),
    ])
    assertKeineAbhaengigkeiten('artikel', artikelId, [
      { entity: 'buchungen', anzahl: Number(bRes[0]?.c ?? 0) },
      { entity: 'mindestbestand_ereignisse', anzahl: Number(eRes[0]?.c ?? 0) },
    ])
    await tx.delete(artikel).where(eq(artikel.id, artikelId))
  }
}

/** Name des partiellen UNIQUE-Index aus Migration 0031 — race guard. */
const BARCODE_UNIQUE_INDEX = 'artikel_barcode_uniq_idx'

/** The barcode currently in an article payload ('' = no code). */
function barcodeAusPayload(payload: Record<string, unknown>): string {
  const wert = payload['barcode']
  return typeof wert === 'string' ? wert : ''
}

/**
 * Normalizes `barcode`: trims, and maps an empty string to `null`.
 *
 * Older clients and the v1 agent API accepted `barcode: ''`. The partial
 * unique index treats `''` as a real value, so two articles that simply have
 * no code would collide with each other. `null` is excluded from the index.
 */
function normalisiereBarcode(payload: Record<string, unknown>): void {
  if (!('barcode' in payload)) return
  const roh = payload['barcode']
  if (typeof roh !== 'string') return // null stays null
  const barcode = roh.trim()
  payload['barcode'] = barcode === '' ? null : barcode
}

/**
 * Rejects a barcode that already belongs to another article.
 *
 * The scanner picks an article by its code and takes the first hit, so a
 * duplicate silently moves stock on the wrong article. Runs before the write;
 * `schreibeArtikelMitBarcodeSchutz` covers the parallel case the SELECT
 * cannot see.
 */
async function pruefeBarcodeEindeutig(
  tx: Tx,
  payload: Record<string, unknown>,
  artikelId: string,
): Promise<void> {
  if (!('barcode' in payload)) return // update without the field: unchanged
  const barcode = barcodeAusPayload(payload)
  if (barcode === '') return
  const treffer = await tx
    .select({ id: artikel.id })
    .from(artikel)
    .where(and(eq(artikel.barcode, barcode), ne(artikel.id, artikelId)))
    .limit(1)
  if (treffer.length > 0) throw new BarcodeDuplikatError(barcode, treffer[0]!.id)
}

/**
 * Runs an article write and translates a unique violation on the barcode
 * index into the same domain error the pre-check throws.
 *
 * Two devices can push the same code in parallel — neither SELECT sees the
 * other's uncommitted row. The index is the authority; after its violation
 * the transaction is already aborted, so the conflicting id cannot be looked
 * up anymore.
 */
async function schreibeArtikelMitBarcodeSchutz(
  payload: Record<string, unknown>,
  schreiben: () => Promise<unknown>,
): Promise<void> {
  try {
    await schreiben()
  } catch (err) {
    if (istBarcodeIndexVerletzung(err)) throw new BarcodeDuplikatError(barcodeAusPayload(payload))
    throw err
  }
}

/** SQLSTATE 23505 caused by `artikel_barcode_uniq_idx` — not any other index. */
function istBarcodeIndexVerletzung(err: unknown): boolean {
  const e = err as { code?: string; constraint?: string; message?: string }
  if (e?.code !== '23505') return false
  return `${e.constraint ?? ''} ${e.message ?? ''}`.includes(BARCODE_UNIQUE_INDEX)
}

export async function resolveHersteller(
  tx: Tx,
  op: Extract<PushOp, { entity: 'hersteller' }>,
  rollen: Rolle[],
): Promise<void> {
  // Lieferanten sind Stammdaten — die pflegt nur, wer auch die Preise
  // (Rabattsatz) sehen darf.
  await pruefeBerechtigung(rollen, 'stammdaten.verwalten', 'Lieferanten pflegen')
  // Der Rabattsatz ist vertraulich (derselbe Inhalt wie der
  // Einkaufspreis): Wer kein 'einkaufspreis' hat, darf ihn weder setzen
  // noch ueberschreiben.
  //   * create: explizit 0 (kein Rabatt bekannt)
  //   * update: Feld entfernen -> der bestehende Server-Wert bleibt stehen
  //     (gilt auch fuer ein wiederholtes create auf eine vorhandene ID)
  const payload: Record<string, unknown> = { ...op.payload }
  const herstellerId = op.payload.id as string
  const vorhanden =
    op.op === 'create' &&
    (
      await tx
        .select({ id: hersteller.id })
        .from(hersteller)
        .where(eq(hersteller.id, herstellerId))
        .limit(1)
    ).length > 0
  if (!await hatBerechtigung(rollen, 'einkaufspreis')) {
    if (op.op === 'create' && !vorhanden) {
      payload['rabattsatz'] = 0
    } else {
      delete payload['rabattsatz']
    }
  } else {
    // NUMERIC erwartet einen String (Drizzle mapToDriverValue) — der
    // Client schickt eine Zahl.
    const rabattsatz = payload['rabattsatz']
    if (typeof rabattsatz === 'number' && Number.isFinite(rabattsatz)) {
      payload['rabattsatz'] = rabattsatz.toFixed(2)
    }
  }
  if (op.op === 'create') {
    if (vorhanden) {
      await applyLastWriterWins(tx, hersteller, payload)
    } else {
      await tx
        .insert(hersteller)
        .values(normalizeStammdatenTimestamps(hersteller, payload) as never)
    }
  } else if (op.op === 'update') {
    await applyLastWriterWins(tx, hersteller, payload)
  } else if (op.op === 'delete') {
    // Hersteller duerfen nur geloescht werden, solange kein Artikel mehr
    // darauf verweist. Der FK ist ON DELETE SET NULL, aber ein stilles
    // Entkoppeln aller Artikel waere Datenverlust — deshalb explizit
    // HAS_DEPENDENCIES (Client deaktiviert den Button vorab).
    const [aRes] = await Promise.all([
      tx.select({ c: count() }).from(artikel).where(eq(artikel.herstellerId, herstellerId)),
    ])
    assertKeineAbhaengigkeiten('hersteller', herstellerId, [
      { entity: 'artikel', anzahl: Number(aRes[0]?.c ?? 0) },
    ])
    await tx.delete(hersteller).where(eq(hersteller.id, herstellerId))
  }
}

export async function resolveStandort(
  tx: Tx,
  op: Extract<PushOp, { entity: 'standort' }>,
  rollen: Rolle[],
): Promise<void> {
  // Anlegen/umbenennen/archivieren: 'standort.schreiben' (user + lagerist +
  // admin). Loeschen bleibt Admin-Sache ('standort.loeschen').
  if (op.op === 'delete') {
    await pruefeBerechtigung(rollen, 'standort.loeschen', 'Standort loeschen')
  } else {
    await pruefeBerechtigung(rollen, 'standort.schreiben', 'Standort anlegen/bearbeiten')
  }
  // Den Standard-Standort legt nur fest, wer globale Einstellungen pflegt.
  // Alle anderen schicken das Feld beim Umbenennen nur mit — es wird
  // ignoriert, der Server-Wert bleibt stehen.
  const payload: Record<string, unknown> = { ...op.payload }
  const vorhanden =
    op.op === 'create' &&
    (await tx.select().from(standorte).where(eq(standorte.id, op.payload.id)).limit(1)).length > 0
  if (!(await hatBerechtigung(rollen, 'globalEinstellung'))) {
    if (op.op === 'create' && !vorhanden) {
      payload['standard'] = false
    } else {
      delete payload['standard']
    }
  }
  if (op.op === 'create' && !vorhanden) {
    await tx
      .insert(standorte)
      .values(normalizeStammdatenTimestamps(standorte, payload) as never)
  } else if (op.op === 'create' || op.op === 'update') {
    // Das Hauptlagers (Standard-Standort) darf nicht archiviert werden.
    // Sonst gaebe es keinen Standard mehr, obwohl die App fest davon
    // ausgeht ("es gibt immer ein Hauptlager").
    if (op.payload.archiviert === true) {
      const existing = await tx
        .select({ standard: standorte.standard })
        .from(standorte)
        .where(eq(standorte.id, op.payload.id))
        .limit(1)
      if (existing[0]?.standard === true) throw new ProtectedStandortError(op.payload.id)
    }
    await applyLastWriterWins(tx, standorte, payload)
  } else if (op.op === 'delete') {
    // Das Hauptlager ist unloeschbar. Der Standard-Flag wird aus der DB
    // gelesen (nicht aus dem Payload) — ein alter oder manipulierter
    // Client darf den Schutz nicht umgehen koennen.
    const current = await tx
      .select({ standard: standorte.standard })
      .from(standorte)
      .where(eq(standorte.id, op.payload.id))
      .limit(1)
    if (current[0]?.standard === true) throw new ProtectedStandortError(op.payload.id)
    // `buchungen.standort_id`, `buchungen.standort_ziel_id` und
    // `mindestbestand_ereignisse.standort_id` referenzieren `standorte.id`
    // ohne ON DELETE CASCADE — vorher prüfen. Die Mindestbestand-
    // Konfigurationen haengen dagegen mit CASCADE am Standort und werden
    // beim Loeschen mitentfernt (bewusst kein Blockieren).
    const [qRes, zRes, eRes] = await Promise.all([
      tx.select({ c: count() }).from(buchungen).where(eq(buchungen.standortId, op.payload.id)),
      tx.select({ c: count() }).from(buchungen).where(eq(buchungen.standortZielId, op.payload.id)),
      tx
        .select({ c: count() })
        .from(mindestbestandEreignisse)
        .where(eq(mindestbestandEreignisse.standortId, op.payload.id)),
    ])
    assertKeineAbhaengigkeiten('standort', op.payload.id, [
      { entity: 'buchungen', anzahl: Number(qRes[0]?.c ?? 0) + Number(zRes[0]?.c ?? 0) },
      { entity: 'mindestbestand_ereignisse', anzahl: Number(eRes[0]?.c ?? 0) },
    ])
    await tx.delete(standorte).where(eq(standorte.id, op.payload.id))
  }
}

/**
 * Mindestbestand je (Artikel, Standort). Last-Writer-Wins auf
 * `geaendertAm`, Identitaet ist das Paar (keine eigene UUID). Der
 * Resolver prueft die Referenzen vorab, damit ein fehlender Artikel oder
 * Standort als `UNKNOWN_REFERENCE` in der Quarantaene landet statt als
 * Postgres-FK-Fehler.
 */
export async function resolveArtikelStandortMindestbestand(
  tx: Tx,
  op: Extract<PushOp, { entity: 'artikel_standort_mindestbestand' }>,
  rollen: Rolle[],
): Promise<void> {
  // Die Mindestbestand-Konfiguration ist Lager-Sache: 'mindestbestand.
  // schreiben' (user + lagerist + admin).
  await pruefeBerechtigung(rollen, 'mindestbestand.schreiben', 'Mindestbestand pflegen')
  const payload = op.payload as {
    artikelId: string
    standortId: string
    mindestbestand: number
    geaendertAm: string
    erstelltAm: string
  }
  if (op.op === 'delete') {
    await tx
      .delete(artikelStandortMindestbestaende)
      .where(
        and(
          eq(artikelStandortMindestbestaende.artikelId, payload.artikelId),
          eq(artikelStandortMindestbestaende.standortId, payload.standortId),
        ),
      )
    return
  }

  const [aRes, sRes] = await Promise.all([
    tx.select({ id: artikel.id }).from(artikel).where(eq(artikel.id, payload.artikelId)).limit(1),
    tx
      .select({ id: standorte.id })
      .from(standorte)
      .where(eq(standorte.id, payload.standortId))
      .limit(1),
  ])
  if (aRes.length === 0) throw new UnbekannteReferenzError('artikel', payload.artikelId)
  if (sRes.length === 0) throw new UnbekannteReferenzError('standort', payload.standortId)

  const incomingGeaendertAm = toDateOrNow(payload.geaendertAm)
  const existing = await tx
    .select()
    .from(artikelStandortMindestbestaende)
    .where(
      and(
        eq(artikelStandortMindestbestaende.artikelId, payload.artikelId),
        eq(artikelStandortMindestbestaende.standortId, payload.standortId),
      ),
    )
    .limit(1)
  const current = existing[0]
  if (!current) {
    await tx.insert(artikelStandortMindestbestaende).values({
      artikelId: payload.artikelId,
      standortId: payload.standortId,
      mindestbestand: payload.mindestbestand,
      geaendertAm: incomingGeaendertAm,
      erstelltAm: toDateOrNow(payload.erstelltAm),
    })
    return
  }
  const serverGeaendertAm = toDateOrThrow(current.geaendertAm)
  applyLastWriterWinsMock({
    serverGeaendertAm,
    incomingGeaendertAm,
    id: `${payload.artikelId}#${payload.standortId}`,
  })
  await tx
    .update(artikelStandortMindestbestaende)
    .set({
      mindestbestand: payload.mindestbestand,
      geaendertAm: incomingGeaendertAm,
    })
    .where(
      and(
        eq(artikelStandortMindestbestaende.artikelId, payload.artikelId),
        eq(artikelStandortMindestbestaende.standortId, payload.standortId),
      ),
    )
}

export async function resolveProjekt(
  tx: Tx,
  op: Extract<PushOp, { entity: 'kommission' }>,
  rollen: Rolle[],
): Promise<void> {
  // Kommissionen duerfen von allen Rollen beigetragen werden — die globale
  // Liste ist add-only fuer Non-Admins (siehe resolveEinstellung). Rename
  // and delete of a commission row stays admin-only (stammdaten.verwalten),
  // otherwise a plain user could alter the global picker list (SEC-005).
  await pruefeBerechtigung(rollen, 'kommission.beitragen', 'Kommission beitragen')
  const darfAendern = await hatBerechtigung(rollen, 'stammdaten.verwalten')
  if (op.op === 'update' || op.op === 'delete') {
    if (!darfAendern) {
      throw new ValidationError(
        'kommission',
        'Renaming or deleting a commission row requires the stammdaten.verwalten permission',
      )
    }
  }
  if (op.op === 'create') {
    const existing = await tx.select().from(projekte).where(eq(projekte.id, op.payload.id)).limit(1)
    if (existing.length > 0) {
      // Retried create of an existing row: accepted, but only an update for
      // users who may edit commissions.
      if (darfAendern) await applyLastWriterWins(tx, projekte, op.payload)
    } else {
      await tx.insert(projekte).values(normalizeStammdatenTimestamps(projekte, op.payload) as never)
    }
  } else if (op.op === 'update') {
    await applyLastWriterWins(tx, projekte, op.payload)
  } else if (op.op === 'delete') {
    // Projekte sind reine Bezeichnung in Buchungen (TEXT-Spalte `projekt`),
    // keine FK. Löschen ist immer erlaubt, sobald der Datensatz existiert.
    await tx.delete(projekte).where(eq(projekte.id, op.payload.id))
  }
}
