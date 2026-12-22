// Booking resolvers: create (stock check, low-stock events), Umlagerung pairs.
// Split out of sync/resolver.ts; the public API is re-exported there.

import { and, eq } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import {
  artikel,
  artikelStandortMindestbestaende,
  buchungen,
  mindestbestandEreignisse,
  standorte,
} from '../../db/schema.js'
import {
  berechneBestand,
  type BestandQuerier,
  sperreBestandPaar,
  upsertBestandRow,
} from '../../domain/bestand.js'
import { UnbekannteReferenzError, ValidationError } from '../../domain/errors.js'
import { berechneDefizit, sollteWarnungAusloesen } from '../../domain/mindestbestand.js'
import { pruefeBerechtigung, type Rolle } from '../../domain/rollen.js'
import * as schema from '../../db/schema.js'
import type { Tx } from './stammdaten.js'
import { normalizeBuchungTimestamps } from './lww.js'
import type { PushOp } from '../resolver.js'

// ---------- Buchungs-Resolver ----------

export interface BuchungPayload {
  id: string
  artikelId: string
  standortId: string
  standortZielId?: string | null
  typ: 'einlagerung' | 'entnahme' | 'umlagerung' | 'inventur' | 'kommission' | 'storno'
  menge: number
  paarId?: string | null
  projekt?: string | null
  erstelltAm: string
  clientEingabeAm?: string | null
  erstelltVon: string
  kommentar?: string | null
  mitteilungAn?: string | null
  stornoVon?: string | null
  storno: boolean
  storniertDurch?: string | null
}

/**
 * Validiert und insertet eine einzelne Buchung in der laufenden
 * Transaktion. Wird sowohl von `resolveBuchung` (Einzelpush) als auch
 * von `resolveUmlagerungPaar` (atomic Paar-Push) aufgerufen — daher
 * die Trennung von Audit-Log.
 *
 * Trigger für Mindestbestand-Ereignisse: nach erfolgreichem Insert wird
 * der neue Bestand gegen den Mindestbestand des Paares
 * (Artikel, Standort) geprüft (`artikel_standort_mindestbestaende`). Bei
 * Unterschreitung schreibt der Resolver eine Zeile in
 * `mindestbestand_ereignisse` — INNERHALB derselben Transaktion, damit
 * Konsistenz zwischen DB und Event-Zähler gewahrt bleibt. Der
 * frisch erzeugte Datensatz wird als `MindestbestandEreignisRow`
 * zurückgegeben, damit `resolvePush` den Notification-Gateway am Ende
 * füttern kann.
 *
 * `bestandQuerier` MUST be the same transaction handle as `tx` (never the
 * pool): the aggregate read has to see the booking inserted a few lines
 * above, which is only visible inside the open transaction.
 */
export async function resolveBuchungCreate(
  tx: Tx,
  eingang: BuchungPayload,
  bestandQuerier: BestandQuerier,
  onSkip?: (reason: string) => void,
): Promise<MindestbestandEreignisRow | null> {
  let b = eingang
  // 1) Idempotenz: gleiche ID → 200 duplicate. Buchungen sind append-only,
  //    ein späterer Push derselben ID ändert nichts. Die storno-Markierung
  //    wird NICHT aus dem Payload übernommen, sondern aus der Storno-Kette
  //    abgeleitet (siehe Schritt 2) — sonst könnte ein veralteter Client
  //    einen Storno zurücksetzen.
  const existing = await tx.select().from(buchungen).where(eq(buchungen.id, b.id)).limit(1)
  if (existing.length > 0) {
    onSkip?.('DUPLICATE_ID')
    return null
  }

  // 2) Storno-Kette. Eine eingehende Storno-Buchung verweist per `stornoVon`
  //    auf ihr Ziel:
  //      a) Ziel ist eine normale Buchung X → X wird storniert
  //         (X.storno=true, X.storniertDurch=<Storno-ID>). Ist X bereits
  //         storniert, wird der Storno geschluckt (Doppel-Storno über
  //         parallele Clients — idempotent no-op). Wenn das Original noch
  //         nicht angekommen ist (race), wird der Storno vorgemerkt und
  //         landet beim Eintreffen des Originals.
  //      b) Ziel ist selbst eine Storno-Buchung S (typ='storno') → S wurde
  //         aufgehoben: das Original von S (S.stornoVon) wird wieder aktiv
  //         (storno=false, storniertDurch=null).
  //
  //    Daraus leitet der Server seinen storno-Zustand ab (Schritt 6), statt
  //    den Flag aus dem Payload zu übernehmen.
  let aufhebungVon: string | null = null
  if (b.typ === 'storno' && b.stornoVon) {
    const zielRows = await tx
      .select({
        id: buchungen.id,
        typ: buchungen.typ,
        storno: buchungen.storno,
        stornoVon: buchungen.stornoVon,
        menge: buchungen.menge,
        artikelId: buchungen.artikelId,
        standortId: buchungen.standortId,
        standortZielId: buchungen.standortZielId,
      })
      .from(buchungen)
      .where(eq(buchungen.id, b.stornoVon))
      .limit(1)
    const ziel = zielRows[0]
    if (ziel?.typ === 'storno') {
      aufhebungVon = ziel.stornoVon ?? null
    } else if (ziel?.storno === true) {
      onSkip?.('DUPLICATE_STORNO')
      return null // doppelter Storno: idempotent no-op
    }
    // Quantity, article and location follow from the target. Only a storno
    // that arrives before its original keeps the values of the client.
    if (ziel) {
      b = {
        ...b,
        menge: -ziel.menge,
        artikelId: ziel.artikelId,
        standortId: ziel.standortId,
        standortZielId: ziel.standortZielId,
      }
    }
  }

  // A storno booking never counts towards the stock itself — it only switches
  // the original off (or on again).
  if (b.typ === 'storno') b = { ...b, storno: true }

  // 3) Referenz-Check + Mindestbestand laden
  const a = await tx
    .select({ id: artikel.id })
    .from(artikel)
    .where(eq(artikel.id, b.artikelId))
    .limit(1)
  if (a.length === 0) throw new UnbekannteReferenzError('artikel', b.artikelId)
  const s = await tx
    .select({ id: standorte.id })
    .from(standorte)
    .where(eq(standorte.id, b.standortId))
    .limit(1)
  if (s.length === 0) throw new UnbekannteReferenzError('standort', b.standortId)
  if (b.standortZielId) {
    const s2 = await tx
      .select({ id: standorte.id })
      .from(standorte)
      .where(eq(standorte.id, b.standortZielId))
      .limit(1)
    if (s2.length === 0) throw new UnbekannteReferenzError('standort', b.standortZielId)
  }
  // The threshold is per (Artikel, Standort). There is deliberately NO
  // fallback to the deprecated global `artikel.mindestbestand`: a missing
  // row means "no minimum at this location".
  const mindestbestandRow = await tx
    .select({ mindestbestand: artikelStandortMindestbestaende.mindestbestand })
    .from(artikelStandortMindestbestaende)
    .where(
      and(
        eq(artikelStandortMindestbestaende.artikelId, b.artikelId),
        eq(artikelStandortMindestbestaende.standortId, b.standortId),
      ),
    )
    .limit(1)
  const mindestbestand = mindestbestandRow[0]?.mindestbestand ?? null

  // 5) Insert. Timestamp-Felder muessen als Date an Drizzle gehen (siehe
  //    normalizeBuchungTimestamps-Kommentar).
  await tx
    .insert(buchungen)
    .values(normalizeBuchungTimestamps(b as unknown as Record<string, unknown>) as never)

  // 6) Storno-Kette anwenden (siehe Schritt 2). Der Ziel-Zustand wird
  //    serverseitig gesetzt — der Client muss die Flags nicht pushen.
  if (b.typ === 'storno' && b.stornoVon) {
    if (aufhebungVon) {
      await tx
        .update(buchungen)
        .set({ storno: false, storniertDurch: null })
        .where(eq(buchungen.id, aufhebungVon))
    } else {
      await tx
        .update(buchungen)
        .set({ storno: true, storniertDurch: b.id })
        .where(eq(buchungen.id, b.stornoVon))
    }
  }

  // 7) Materialisierter Bestand für das Paar auf den aktuellen Stand bringen.
  //    Wird für jeden Buchungstyp geschrieben (auch Storno/Kommission — der
  //    Rechenweg ist idempotent und der Wert ändert sich nur, wenn sich der
  //    Bestand ändert). Der Resolver hält die PWA-seitige `bestand`-Tabelle
  //    so konsistent, auch nachdem alte Buchungen aus dem Sync-Fenster
  //    herausgefallen sind.
  await sperreBestandPaar(tx, b.artikelId, b.standortId)
  const neuerBestand = await berechneBestand(bestandQuerier, b.artikelId, b.standortId)
  await upsertBestandRow(tx, b.artikelId, b.standortId, neuerBestand)

  // 8) Mindestbestand-Trigger: nur für Buchungstypen, die den Bestand
  //    real verändern (also nicht storno, nicht kommission). Inventur
  //    zählt, weil sie als Differenz kodiert ist und der neue Bestand
  //    genau `soll` ist (= bestand_davor + differenz). Bei Umlagerung
  //    betrachten wir nur die Quell-Seite (standortId), nicht das Ziel —
  //    der Quellbestand sinkt, ein Mindestbestand-Unterschreiten am
  //    Quellstandort ist das relevante Signal.
  if (b.typ === 'storno' || b.typ === 'kommission' || b.storno) {
    return null
  }
  if (!sollteWarnungAusloesen(mindestbestand, neuerBestand)) {
    return null
  }
  // `mindestbestand` ist hier garantiert eine number (sollteWarnungAusloesen
  // gibt nur dann true zurück, wenn der Wert !== null ist). Der Cast
  // beruhigt TypeScript.
  const mindest = mindestbestand as number
  const eventId = crypto.randomUUID()
  await tx.insert(mindestbestandEreignisse).values({
    id: eventId,
    artikelId: b.artikelId,
    standortId: b.standortId,
    ausloeserBuchungId: b.id,
    bestandDanach: neuerBestand,
    mindestbestand: mindest,
    defizit: berechneDefizit(mindest, neuerBestand),
    erstelltAm: new Date(),
    zustellungAdminIds: [],
    konsumiertVonMail: false,
  })
  return {
    id: eventId,
    artikelId: b.artikelId,
    standortId: b.standortId,
    ausloeserBuchungId: b.id,
    bestandDanach: neuerBestand,
    mindestbestand: mindest,
    defizit: berechneDefizit(mindest, neuerBestand),
    erstelltAm: new Date().toISOString(),
  }
}

/**
 * Internes Row-Format für den Notification-Gateway (siehe
 * `services/notification-gateway.ts`). Wird in `resolvePush` gesammelt
 * und am Ende an `gateway.dispatchMindestbestandEvent` weitergereicht.
 * Wird auch direkt vom Snapshot-Endpoint im Resolver-Pfad erzeugt
 * (siehe `sync/routes.ts`).
 */
export interface MindestbestandEreignisRow {
  id: string
  artikelId: string
  standortId: string
  ausloeserBuchungId: string
  bestandDanach: number
  mindestbestand: number
  defizit: number
  erstelltAm: string
}

export async function resolveBuchung(
  tx: Tx,
  op: Extract<PushOp, { entity: 'buchung' }>,
  bestandQuerier: BestandQuerier,
  rollen: Rolle[],
  userId: string,
  onSkip?: (reason: string) => void,
): Promise<MindestbestandEreignisRow | null> {
  if (op.op !== 'create') {
    throw new ValidationError('buchung.op', 'nur "create" erlaubt (append-only)')
  }
  // Buchen und Stornieren sind Basisrechte — der Check haelt die
  // Berechtigungslogik an einer Stelle, falls sich das Modell aendert.
  const typ = (op.payload as { typ?: string }).typ
  await pruefeBerechtigung(
    rollen,
    typ === 'storno' ? 'buchung.storno' : 'buchung.erstellen',
    typ === 'storno' ? 'Buchung stornieren' : 'Buchung anlegen',
  )
  // The server owns attribution: `erstelltVon` is taken from the
  // authenticated user, never from the payload (SEC-006).
  return resolveBuchungCreate(
    tx,
    { ...(op.payload as BuchungPayload), erstelltVon: userId } as BuchungPayload,
    bestandQuerier,
    onSkip,
  )
}

/**
 * Pusht ein Umlagerungs-Paar atomar in EINER DB-Transaktion. Beide
 * Hälften werden gemeinsam validiert und eingefügt — entweder beide
 * oder keine. Gibt die ausgelösten Mindestbestand-Ereignisse und die
 * idempotent übersprungenen Hälften zurück.
 */
export async function resolveUmlagerungPaar(
  db: PostgresJsDatabase<typeof schema>,
  ops: ReadonlyArray<Extract<PushOp, { entity: 'buchung' }>>,
  userId: string,
  rollen: Rolle[],
): Promise<{
  events: MindestbestandEreignisRow[]
  skipped: Array<{ id: string; reason: string }>
}> {
  await pruefeBerechtigung(rollen, 'buchung.erstellen', 'Buchung anlegen')
  const events: MindestbestandEreignisRow[] = []
  const skipped: Array<{ id: string; reason: string }> = []
  await db.transaction(async (tx) => {
    for (const op of ops) {
      // The server owns attribution: `erstelltVon` is taken from the
      // authenticated user, never from the payload (SEC-006).
      const ev = await resolveBuchungCreate(
        tx,
        { ...(op.payload as BuchungPayload), erstelltVon: userId } as BuchungPayload,
        tx,
        (reason) => {
          skipped.push({ id: op.payload.id, reason })
        },
      )
      if (ev) events.push(ev)
    }
  })
  return { events, skipped }
}
