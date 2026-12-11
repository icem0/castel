// Sync-Resolver: verarbeitet eine Liste von Outbox-Items.
//
// Strategie:
//   * Buchungen sind append-only — keine Konflikte. Wir prüfen Negativ-Bestand
//     (für 'entnahme' UND 'umlagerung') und unbekannte Referenzen.
//     Storno ist idempotent: zweimal inserten derselben Storno-Buchung ist
//     No-Op; ein zweiter Storno aufs gleiche Original wird ebenfalls
//     geschluckt.
//   * Umlagerungen werden atomar gepusht: beide Hälften mit gleicher
//     paarId werden in EINER DB-Transaktion angelegt. Fehlt die Hälfte,
//     schlägt der Push fehl und der Client pusht beim nächsten Tick
//     erneut.
//   * Artikel/Standort/Projekte: Last-Writer-Wins auf `geaendertAm`.
//     Wenn die Server-Version neuer ist als die eingehende, wird die Server-
//     Version beibehalten (Conflict-Response).
//
// Alles in einer DB-Transaktion pro Push-Batch.

import { and, count, desc, eq, getTableColumns, isNull, ne } from 'drizzle-orm'
import { PgTimestamp } from 'drizzle-orm/pg-core'
import { z } from 'zod'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import * as schema from '../db/schema.js'
import {
  artikel,
  artikelStandortMindestbestaende,
  akkuBestellungen,
  akkuNetzteile,
  akkuProjekte,
  buchungen,
  etikettenBogenLayout,
  einstellungen,
  hersteller,
  mindestbestandEreignisse,
  projekte,
  standorte,
  auditLog,
} from '../db/schema.js'
import {
  berechneBestand,
  type BestandQuerier,
  sperreBestandPaar,
  upsertBestandRow,
} from '../domain/bestand.js'
import {
  BarcodeDuplikatError,
  HatAbhaengigkeitenError,
  NegativerBestandError,
  NichtLetzteBestellungError,
  ProtectedStandortError,
  UnbekannteReferenzError,
  ValidationError,
} from '../domain/errors.js'
import { berechneDefizit, sollteWarnungAusloesen } from '../domain/mindestbestand.js'
import { parseAkkuTypenWert } from '../domain/akkutausch.js'
import { pruefeInventurStichtag, pruefeInventurVorlaufTage } from '../domain/inventur.js'
import { pruefeErscheinung } from '../domain/erscheinung.js'
import {
  hatBerechtigung,
  normalisiereRollen,
  pruefeBerechtigung,
  pruefeAkkutauschRolle,
  type Permission,
  type Rolle,
} from '../domain/rollen.js'
import {
  mergeKommissionen,
  parseGespeicherteKommissionen,
  parseKommissionenWert,
} from '../domain/kommissionen.js'
import { applyLastWriterWinsMock } from './__test-helpers__.js'
import { istInterneEinstellung } from './einstellungen-intern.js'
import type { NotificationGateway } from '../services/notification-gateway.js'

// ---------- Push-Payload-Type (siehe validierung.ts) ----------

/** Minimale Logger-Schnittstelle für den Resolver (kompatibel mit pino). */
interface SyncLogger {
  warn(obj: Record<string, unknown>, msg: string): void
  error(obj: Record<string, unknown>, msg: string): void
  info(obj: Record<string, unknown>, msg: string): void
}

export type PushOp = z.infer<typeof pushSchema>

// Schema nur für den Resolver (leichtgewichtige Variante)
// Only used to derive the PushOp type above.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const pushSchema = z.discriminatedUnion('entity', [
  z.object({
    op: z.enum(['create', 'update', 'delete']),
    entity: z.literal('artikel'),
    payload: z.any(),
  }),
  z.object({
    op: z.enum(['create', 'update', 'delete']),
    entity: z.literal('hersteller'),
    payload: z.any(),
  }),
  z.object({
    op: z.enum(['create', 'update', 'delete']),
    entity: z.literal('standort'),
    payload: z.any(),
  }),
  z.object({
    op: z.enum(['create', 'update', 'delete']),
    entity: z.literal('artikel_standort_mindestbestand'),
    payload: z.any(),
  }),
  z.object({
    op: z.enum(['create', 'update', 'delete']),
    entity: z.literal('kommission'),
    payload: z.any(),
  }),
  z.object({
    op: z.enum(['create', 'update']),
    entity: z.literal('akku_netzteil'),
    payload: z.any(),
  }),
  z.object({
    op: z.enum(['create', 'update']),
    entity: z.literal('akku_projekt'),
    payload: z.any(),
  }),
  z.object({
    op: z.enum(['create', 'update']),
    entity: z.literal('akku_bestellung'),
    payload: z.any(),
  }),
  z.object({
    op: z.literal('create'),
    entity: z.literal('buchung'),
    payload: z.any(),
  }),
  z.object({
    op: z.literal('upsert'),
    entity: z.literal('einstellung'),
    payload: z.any(),
  }),
  z.object({
    // Insert-or-update on `user_id` (unique) — the PWA always sends 'upsert',
    // because it cannot know whether the server already has a row for it.
    op: z.enum(['create', 'update', 'delete', 'upsert']),
    entity: z.literal('etiketten_bogen_layout'),
    payload: z.any(),
  }),
])

export interface ResolverResult {
  accepted: string[] // op-IDs (payload.id)
  /** Ops that were valid but intentionally changed nothing (idempotent no-op). */
  skipped: Array<{
    id: string
    reason: string
  }>
  conflicts: Array<{
    id: string
    reason: string
  }>
  errors: Array<{
    id: string
    code: string
    message: string
    currentBestand?: number
    /** Server-seitiger Stack, nur bei code === 'INTERNAL'. PWA zeigt ihn
     *  in der Diagnose an — ohne Stack sind solche Fehler nicht debuggbar. */
    stack?: string
    /** Das eingegangene Payload (saniert, ohne user-spezifische Secrets),
     *  nur bei code === 'INTERNAL'. Hilft zu sehen, WAS der Client geschickt
     *  hat, als der Server ausgestiegen ist. */
    payload?: unknown
  }>
}

export async function resolvePush(
  db: PostgresJsDatabase<typeof schema>,
  ops: ReadonlyArray<PushOp>,
  benutzerId: string,
  /**
   * Rollen-Stack des Users. Erlaubt sind ein Array (`['user','lagerist']`)
   * oder — als Kompatibilitaetsform — der Legacy-Einzelwert
   * (`'admin'` / `'user'`).
   */
  benutzerRollen: Rolle[] | 'admin' | 'user' = ['user'],
  /**
   * Optionaler Notification-Gateway. Wird am Ende des Resolver-Laufs
   * mit allen ausgelösten Mindestbestand-Ereignissen gefüttert.
   * `undefined` ist erlaubt (Default in den meisten Tests): dann wird
   * nur die DB-Zeile geschrieben, der Gateway wird nicht aufgerufen.
   */
  gateway?: NotificationGateway,
  /**
   * Optionaler Logger für serverseitige Fehlermeldungen. Wenn nicht übergeben,
   * werden Fehler nur in `result.errors` zurückgegeben (kein serverseitiges Log).
   */
  log?: SyncLogger,
): Promise<ResolverResult> {
  const rollen = normalisiereRollen(benutzerRollen)
  const result: ResolverResult = { accepted: [], skipped: [], conflicts: [], errors: [] }
  /** Sammelt alle in diesem Resolver-Lauf erzeugten Mindestbestand-
   *  Events. Wird am Ende an `gateway.dispatchMindestbestandEvent`
   *  durchgereicht (fire-and-forget, damit die Antwort-Latenz nicht
   *  von externem Versand abhängt). */
  const events: MindestbestandEreignisRow[] = []

  // Phase 1: Umlagerungs-Paare (gleiche paarId) atomar in EINER Transaktion.
  // Einzelne Hälften werden als Conflict markiert (Retry beim nächsten
  // Sync, wenn die andere Hälfte angekommen ist).
  const paarBuckets = new Map<string, Array<Extract<PushOp, { entity: 'buchung' }>>>()
  const seenIndices = new Set<number>()
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]
    if (
      op &&
      op.entity === 'buchung' &&
      (op.payload as { typ?: unknown }).typ === 'umlagerung' &&
      typeof (op.payload as { paarId?: unknown }).paarId === 'string'
    ) {
      const b = op as Extract<PushOp, { entity: 'buchung' }>
      const list = paarBuckets.get(b.payload.paarId as string) ?? []
      list.push(b)
      paarBuckets.set(b.payload.paarId as string, list)
      seenIndices.add(i)
    }
  }
  for (const [paarId, list] of paarBuckets) {
    if (list.length === 1) {
      if (list[0]?.payload.id !== undefined) {
        result.conflicts.push({
          id: list[0].payload.id,
          reason: `Umlagerungspartner mit paarId ${paarId} fehlt — erneuter Sync erforderlich`,
        })
      }
    } else {
      try {
        const paar = await resolveUmlagerungPaar(db, list, benutzerId)
        result.skipped.push(...paar.skipped)
        const skippedIds = new Set(paar.skipped.map((s) => s.id))
        for (const op of list) {
          if (!skippedIds.has(op.payload.id)) result.accepted.push(op.payload.id)
        }
        events.push(...paar.events)
      } catch (err) {
        for (const op of list) pushBuchungsError(result, op.payload.id, err, op, log, benutzerId)
      }
    }
  }

  // Phase 2: Restliche ops sequenziell. Hersteller zuerst, damit Artikel,
  // die im selben Batch auf einen neuen Hersteller verweisen, den
  // Fremdschluessel erfuellen koennen (der 500er-Batch kann die beiden
  // Ops sonst trennen). Innerhalb der Gruppen bleibt die Reihenfolge stabil.
  const restIndices: number[] = []
  for (let i = 0; i < ops.length; i++) {
    if (!seenIndices.has(i)) restIndices.push(i)
  }
  restIndices.sort((a, b) => {
    const pa = ops[a]!.entity === 'hersteller' ? 0 : 1
    const pb = ops[b]!.entity === 'hersteller' ? 0 : 1
    return pa - pb || a - b
  })
  for (const i of restIndices) {
    const op = ops[i]!
    try {
      let buchungsEvent: MindestbestandEreignisRow | null = null
      let skipReason: string | null = null
      await db.transaction(async (tx) => {
        switch (op.entity) {
          case 'artikel':
            await resolveArtikel(tx, op, rollen)
            break
          case 'hersteller':
            await resolveHersteller(tx, op, rollen)
            break
          case 'standort':
            await resolveStandort(tx, op, rollen)
            break
          case 'artikel_standort_mindestbestand':
            await resolveArtikelStandortMindestbestand(tx, op, rollen)
            break
          case 'kommission':
            await resolveProjekt(tx, op, rollen)
            break
          case 'akku_netzteil':
            await resolveAkkuNetzteil(tx, op, rollen)
            break
          case 'akku_projekt':
            await resolveAkkuProjekt(tx, op, rollen)
            break
          case 'akku_bestellung':
            await resolveAkkuBestellung(tx, op, rollen)
            break
          case 'buchung':
            // IMPORTANT: the bestand read inside must run on `tx`, not on the
            // pool (`db`). The booking was just inserted in this transaction
            // and is invisible to any other pooled connection — reading via
            // `db` stored stale values (e.g. 0) in
            // `mindestbestand_ereignisse.bestand_danach`.
            buchungsEvent = await resolveBuchung(tx, op, tx, rollen, benutzerId, (reason) => {
              skipReason = reason
            })
            break
          case 'einstellung': {
            const applied = await resolveEinstellung(tx, op, benutzerId, rollen)
            if (!applied) skipReason = 'STALE_SETTING'
            break
          }
          case 'etiketten_bogen_layout': {
            await resolveEtikettenBogenLayout(tx, op, benutzerId)
            break
          }
        }

        const entitaetId = entitaetIdFor(op)
        if (skipReason) {
          result.skipped.push({ id: entitaetId, reason: skipReason })
          return
        }
        await tx.insert(auditLog).values({
          id: crypto.randomUUID(),
          aktion: op.op,
          entitaet: op.entity,
          entitaetId,
          benutzerId,
          daten: { op: op.op, entity: op.entity },
          zeit: new Date(),
        })

        result.accepted.push(entitaetId)
      })
      if (buchungsEvent) events.push(buchungsEvent)
    } catch (err) {
      // Fehler-ID muss mit dem IDENTIFIERS übereinstimmen, den der Client
      // zum Matchen benutzt (Stammdaten: `payload.id`, Einstellungen:
      // `key#userId`). Vorher war das hart `op.payload.id`, was bei
      // Einstellungen `undefined` ergab — der Client hätte den Fehler
      // dann nicht dem Outbox-Item zuordnen können und es endlos neu
      // gepusht bis zur Quarantäne.
      pushBuchungsError(result, entitaetIdFor(op), err, op, log, benutzerId)
    }
  }

  // Notification-Gateway: am Ende alle gesammelten Events durchreichen.
  // Fire-and-forget — wenn der Gateway hängt oder fehlschlägt, darf der
  // Push-Response nicht blockiert werden. Fehler werden im Gateway selbst
  // geloggt (siehe `LogNotificationGateway`).
  if (gateway && events.length > 0) {
    void Promise.all(events.map((e) => gateway.dispatchMindestbestandEvent(e)))
  }

  return result
}

/**
 * Liefert die ID, unter der der Client dieses Op in `result.accepted` /
 * `result.errors` / `result.conflicts` wiederfindet. Spiegel der
 * `payloadIdFor`-Logik im Worker.
 */
function entitaetIdFor(op: PushOp): string {
  if (op.entity === 'einstellung') {
    const p = op.payload as { key?: unknown; userId?: unknown }
    const userPart = p.userId === null || p.userId === undefined ? 'global' : p.userId
    return `${String(p.key)}#${String(userPart)}`
  }
  if (op.entity === 'artikel_standort_mindestbestand') {
    const p = op.payload as { artikelId?: unknown; standortId?: unknown }
    return `${String(p.artikelId)}#${String(p.standortId)}`
  }
  return (op.payload as { id: string }).id
}

/**
 * Klassifiziert einen Resolver-Wurf und ordnet ihn der passenden
 * `ResolverResult`-Liste zu.
 */
/**
 * Klassifiziert einen Resolver-Wurf und ordnet ihn der passenden
 * `ResolverResult`-Liste zu. Bei unerwarteten Fehlern reichern wir die
 * Antwort um Stack + Payload an, damit die PWA-Diagnose den Bug
 * sichtbar macht (sonst steht dort nur eine kryptische `message`,
 * mit der niemand etwas anfangen kann).
 */
function pushBuchungsError(
  result: ResolverResult,
  id: string,
  err: unknown,
  op?: PushOp,
  log?: SyncLogger,
  benutzerId?: string,
): void {
  const base = { id, entity: op?.entity, op: op?.op, benutzerId }
  if (err instanceof ConflictError) {
    result.conflicts.push({ id, reason: err.message })
    log?.warn({ ...base, code: 'CONFLICT', message: err.message }, '[sync/push] CONFLICT')
  } else if (err instanceof NegativerBestandError) {
    result.errors.push({
      id,
      code: err.code,
      message: err.message,
      currentBestand: err.aktuellerBestand,
    })
    log?.warn({ ...base, code: err.code, message: err.message, currentBestand: err.aktuellerBestand }, '[sync/push] NEGATIVER_BESTAND')
  } else if (
    err instanceof UnbekannteReferenzError ||
    err instanceof ValidationError ||
    err instanceof HatAbhaengigkeitenError ||
    err instanceof ProtectedStandortError ||
    err instanceof NichtLetzteBestellungError ||
    err instanceof BarcodeDuplikatError
  ) {
    const code = err.code
    result.errors.push({
      id,
      code,
      message: err.message,
    })
    log?.warn({ ...base, code, message: err.message }, `[sync/push] ${code}`)
  } else {
    // Unerwarteter Fehler: voll diagnostizieren. Wir loggen den Fehler
    // außerdem serverseitig mit Stack — falls die PWA-Diagnose leer ist,
    // weil z. B. der Fehler beim JSON-Serialisieren passiert, hilft das
    // Container-Log beim Eingrenzen.
    const message = err instanceof Error ? err.message : String(err)
    const stack = err instanceof Error ? err.stack : undefined
    log?.error({ ...base, code: 'INTERNAL', message, stack }, '[sync/push] INTERNAL')
    result.errors.push({
      id,
      code: 'INTERNAL',
      message,
      stack,
      payload: op?.payload,
    })
  }
}

// ---------- Conflict ----------

export class ConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConflictError'
  }
}

/**
 * Pure-Funktion: prüft eine Liste von FK-Counts und wirft
 * `HatAbhaengigkeitenError`, wenn mindestens ein Eintrag > 0 ist.
 * Wird sowohl von `resolveArtikel` als auch `resolveStandort` benutzt,
 * um die Delete-Logik (vor und nach einem SELECT-Block) identisch zu
 * halten — und damit sie ohne DB in Unit-Tests prüfbar ist.
 */
export interface AbhaengigkeitCount {
  entity: string
  anzahl: number
}

export function assertKeineAbhaengigkeiten(
  resource: string,
  id: string,
  counts: ReadonlyArray<AbhaengigkeitCount>,
): void {
  const vorhandene = counts.filter((c) => c.anzahl > 0)
  if (vorhandene.length === 0) return
  throw new HatAbhaengigkeitenError(resource, id, vorhandene)
}

// ---------- Stammdaten-Resolver ----------

type Tx = Parameters<Parameters<PostgresJsDatabase<typeof schema>['transaction']>[0]>[0]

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

async function resolveArtikel(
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
  const payload: Record<string, unknown> = { ...op.payload }
  if (!await hatBerechtigung(rollen, 'einkaufspreis')) {
    if (op.op === 'create') {
      payload['einkaufspreis'] = null
    } else {
      delete payload['einkaufspreis']
    }
  }
  const artikelId = payload['id'] as string
  if (op.op !== 'delete') {
    await stelleHerstellerReferenzSicher(tx, payload)
    normalisiereBarcode(payload)
    await pruefeBarcodeEindeutig(tx, payload, artikelId)
  }

  if (op.op === 'create') {
    const existing = await tx.select().from(artikel).where(eq(artikel.id, artikelId)).limit(1)
    if (existing.length > 0) {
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

async function resolveHersteller(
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
  const payload: Record<string, unknown> = { ...op.payload }
  if (!await hatBerechtigung(rollen, 'einkaufspreis')) {
    if (op.op === 'create') {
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
  const herstellerId = op.payload.id as string
  if (op.op === 'create') {
    const existing = await tx
      .select({ id: hersteller.id })
      .from(hersteller)
      .where(eq(hersteller.id, herstellerId))
      .limit(1)
    if (existing.length > 0) {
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

async function resolveStandort(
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
  if (op.op === 'create') {
    const existing = await tx
      .select()
      .from(standorte)
      .where(eq(standorte.id, op.payload.id))
      .limit(1)
    if (existing.length > 0) {
      await applyLastWriterWins(tx, standorte, op.payload)
    } else {
      await tx
        .insert(standorte)
        .values(normalizeStammdatenTimestamps(standorte, op.payload) as never)
    }
  } else if (op.op === 'update') {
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
    await applyLastWriterWins(tx, standorte, op.payload)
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
async function resolveArtikelStandortMindestbestand(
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

async function resolveProjekt(
  tx: Tx,
  op: Extract<PushOp, { entity: 'kommission' }>,
  rollen: Rolle[],
): Promise<void> {
  // Kommissionen duerfen von allen Rollen beigetragen werden — die globale
  // Liste ist add-only fuer Non-Admins (siehe resolveEinstellung). Rename
  // and delete of a commission row stays admin-only (stammdaten.verwalten),
  // otherwise a plain user could alter the global picker list (SEC-005).
  await pruefeBerechtigung(rollen, 'kommission.beitragen', 'Kommission beitragen')
  if (op.op === 'update' || op.op === 'delete') {
    if (!(await hatBerechtigung(rollen, 'stammdaten.verwalten'))) {
      throw new ValidationError(
        'kommission',
        'Renaming or deleting a commission row requires the stammdaten.verwalten permission',
      )
    }
  }
  if (op.op === 'create') {
    const existing = await tx.select().from(projekte).where(eq(projekte.id, op.payload.id)).limit(1)
    if (existing.length > 0) {
      await applyLastWriterWins(tx, projekte, op.payload)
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

// ---------- Akkutausch ----------

/**
 * Akkutausch-Daten (Netzteile, Projektakkus) sind Admin-only: Mitarbeiter
 * duerfen den Plan lesen, aber keine Geraete oder Projektbatterien anlegen.
 */
/**
 * Gemeinsamer Schreibpfad fuer die Akkutausch-Tabellen.
 *
 * - `create` legt an, ist aber idempotent (existiert die ID schon, gewinnt
 *   Last-Writer-Wins).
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
): Promise<void> {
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

async function resolveAkkuNetzteil(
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
  )
}

async function resolveAkkuProjekt(
  tx: Tx,
  op: Extract<PushOp, { entity: 'akku_projekt' }>,
  rollen: Rolle[],
): Promise<void> {
  // Project batteries may be ADDED by every role — editing and soft-deleting
  // (both arrive as `update`) stays reserved for admins.
  if (op.op !== 'create') {
    await pruefeAkkutauschRolle(rollen)
  }
  await resolveAkkuDatensatz(
    tx,
    akkuProjekte,
    { op: op.op, payload: op.payload as Record<string, unknown> },
    ['artAh'],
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
async function resolveAkkuBestellung(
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

// ---------- Last-Writer-Wins ----------

async function applyLastWriterWins(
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
function normalizeStammdatenTimestamps(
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
function normalizeBuchungTimestamps(payload: Record<string, unknown>): Record<string, unknown> {
  return normalizeEntityTimestamps(buchungen, payload)
}

/**
 * Normalisiert einen Drizzle-Timestamp-Wert auf `Date`. Akzeptiert Date,
 * ISO-String oder numerische Epochen-Millisekunden. Wirft, wenn keines davon
 * vorliegt, weil ein nicht-erkannter Timestamp ein Bug wäre, den wir nicht
 * stillschweigend uebergehen wollen.
 */
function toDateOrThrow(v: unknown): Date {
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
function toDateOrNow(v: unknown): Date {
  const d = toDateOrThrow(v)
  const now = Date.now()
  return d.getTime() > now ? new Date(now) : d
}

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
  b: BuchungPayload,
  bestandQuerier: BestandQuerier,
  onSkip?: (reason: string) => void,
): Promise<MindestbestandEreignisRow | null> {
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
  }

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

async function resolveBuchung(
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
async function resolveUmlagerungPaar(
  db: PostgresJsDatabase<typeof schema>,
  ops: ReadonlyArray<Extract<PushOp, { entity: 'buchung' }>>,
  userId: string,
): Promise<{
  events: MindestbestandEreignisRow[]
  skipped: Array<{ id: string; reason: string }>
}> {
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

// ---------- Einstellungs-Resolver ----------
// Whitelist der erlaubten Keys. artikelTypen ist global und nur von
// Admins pflegbar. sprache ist pro User.
const ADMIN_ONLY_KEYS = new Set<string>([
  'artikelTypen',
  'akkuTypen',
  'akkutauschAktiv',
  'companyName',
  'barcodeTyp',
  // Server-wide appearance (accent, background, gradient) — "Darstellung".
  'erscheinung',
])

// Per-User keys that only admins may write (the value is stored with the
// user's id, but the setting itself is an admin privilege).
const ADMIN_ONLY_PER_USER_KEYS = new Set<string>(['standardStandortId'])

// Global keys that every user may ADD to (never remove). The server merges
// the incoming value with the stored state (union) — see resolveEinstellung.
// `kommissionen` is the commission/project list: it is offered as a dropdown
// in the booking form, and every user should be able to create a new
// commission there.
const ADD_ONLY_KEYS = new Set<string>(['kommissionen'])

// Global keys that require a dedicated, granular permission instead of the
// blanket `globalEinstellung`. The value is the permission string the user
// must hold to write this key.
const KEY_PERMISSION: Record<string, Permission> = {
  'inventur.stichtag': 'inventur.stichtag',
  'inventur.vorlaufTage': 'inventur.stichtag',
}

async function resolveEinstellung(
  tx: Tx,
  op: Extract<PushOp, { entity: 'einstellung' }>,
  benutzerId: string,
  rollen: Rolle[],
): Promise<boolean> {
  const p = op.payload as {
    key: string
    userId: string | null
    value: string
    geaendertAm: string
  }

  // 0) Server-interne Marker (`sync.*`, `backup.*`, `server.restoreEpoch`)
  //    sind schreibgeschuetzt gegen Clients. Alte Client-Staende koennen
  //    solche Keys noch in der Outbox haben — stillschweigend ignorieren
  //    (kein Quarantine), sonst blockiert ein einziger Alt-Client seinen
  //    eigenen Sync.
  if (istInterneEinstellung(p.key)) return false

  // 1) Admin-only keys: Admins only — and those only ever in the global
  //    slot. Writing them into the own per-user slot would bypass the gate
  //    for the user's own clients (SEC-007).
  if (ADMIN_ONLY_KEYS.has(p.key) && p.userId !== null) {
    throw new ValidationError(
      'einstellung.userId',
      `Key "${p.key}" is global and must not have a user slot`,
    )
  }
  if (
    ADMIN_ONLY_KEYS.has(p.key) &&
    !(await hatBerechtigung(rollen, 'globalEinstellung'))
  ) {
    throw new ValidationError(
      'einstellung.userId',
      `Key "${p.key}" ist global und darf nur von Admins geschrieben werden`,
    )
  }

  // 1b) Per-User-Keys mit Admin-Recht (z. B. standardStandortId): nur Admins
  //     dürfen schreiben — auch nicht für ihre eigene User-ID.
  if (
    ADMIN_ONLY_PER_USER_KEYS.has(p.key) &&
    !await hatBerechtigung(rollen, 'globalEinstellung')
  ) {
    throw new ValidationError(
      'einstellung.userId',
      `Key "${p.key}" darf nur von Admins geschrieben werden`,
    )
  }

  // 1c) Schlüssel mit einer eigenen, granularen Berechtigung (z. B.
  //     `inventur.stichtag` für Lageristen). Der Schlüssel ist nicht in
  //     `ADMIN_ONLY_KEYS` — deshalb wird hier die zugeordnete
  //     Berechtigung geprüft statt `globalEinstellung`.
  const requiredPerm = KEY_PERMISSION[p.key]
  if (requiredPerm !== undefined && !(await hatBerechtigung(rollen, requiredPerm))) {
    throw new ValidationError(
      'einstellung.userId',
      `Key "${p.key}" erfordert die Berechtigung "${requiredPerm}"`,
    )
  }

  // 2) If userId set: must match the JWT-Sub
  if (p.userId !== null && p.userId !== benutzerId) {
    throw new ValidationError('einstellung.userId', 'Eine fremde User-ID ist nicht erlaubt')
  }

  // 2b) Global slot (userId NULL): Admins only — unless the key is
  //     explicitly whitelisted for other roles: add-only commissions
  //     (`kommissionen`) and keys with a dedicated permission in
  //     KEY_PERMISSION (SEC-008).
  if (
    p.userId === null &&
    !ADMIN_ONLY_KEYS.has(p.key) &&
    KEY_PERMISSION[p.key] === undefined &&
    !ADD_ONLY_KEYS.has(p.key) &&
    !(await hatBerechtigung(rollen, 'globalEinstellung'))
  ) {
    throw new ValidationError(
      'einstellung.userId',
      'A global setting requires the globalEinstellung permission',
    )
  }

  // 3) `akkuTypen` ist ein JSON-Array mit den Akku-Groessen. Der Server
  //    validiert den Wert, bevor er gespeichert wird — ein kaputter Wert
  //    wuerde bei jedem Client die Planung unbrauchbar machen.
  if (p.key === 'akkuTypen') {
    const geprueft = parseAkkuTypenWert(p.value)
    if (geprueft.fehler.length > 0) {
      throw new ValidationError('einstellung.value', geprueft.fehler.join('; '))
    }
  }

  // 4) `kommissionen` ist ein JSON-Array der Kommission-Namen. Auch dieser
  //    Wert wird validiert — ein kaputter Wert wuerde die Auswahl in jedem
  //    Client leeren.
  if (p.key === 'kommissionen') {
    const geprueft = parseKommissionenWert(p.value)
    if (geprueft.fehler.length > 0) {
      throw new ValidationError('einstellung.value', geprueft.fehler.join('; '))
    }
  }

  // 5) `inventur.stichtag` is a concrete calendar date `DD.MM.YYYY`
  //    (empty = not set), `inventur.vorlaufTage` a whole number 0..365. The
  //    rules live in the domain module so the PWA can mirror them exactly and
  //    never queue an op the server would reject.
  if (p.key === 'inventur.stichtag') {
    const geprueft = pruefeInventurStichtag(p.value)
    if (geprueft !== null) {
      throw new ValidationError('einstellung.value', geprueft)
    }
  }
  if (p.key === 'inventur.vorlaufTage') {
    const geprueft = pruefeInventurVorlaufTage(p.value)
    if (geprueft !== null) {
      throw new ValidationError('einstellung.value', geprueft)
    }
  }

  // 5b) `erscheinung` ends up in CSS custom properties on every client:
  //     only strict `#rrggbb` colours and bounded numbers are accepted.
  if (p.key === 'erscheinung') {
    const geprueft = pruefeErscheinung(p.value)
    if (geprueft !== null) {
      throw new ValidationError('einstellung.value', geprueft)
    }
  }

  // 6) LWW-Upsert auf (key, userId)
  const incomingGeaendertAmRoh = new Date(p.geaendertAm)
  const einstellungNow = Date.now()
  const incomingGeaendertAm =
    incomingGeaendertAmRoh.getTime() > einstellungNow ? new Date(einstellungNow) : incomingGeaendertAmRoh
  const where = and(
    eq(einstellungen.key, p.key),
    p.userId === null ? isNull(einstellungen.userId) : eq(einstellungen.userId, p.userId),
  )
  const existing = await tx.select().from(einstellungen).where(where).limit(1)
  if (existing.length === 0) {
    await tx.insert(einstellungen).values({
      key: p.key,
      userId: p.userId,
      value: p.value,
      geaendertAm: incomingGeaendertAm,
    })
    return true
  }
  // Nur überschreiben, wenn die eingehende Version neuer ist.
  // Auch hier: Drizzle-string-vs-Date normalisieren.
  const existingRow = existing[0]
  if (!existingRow) return true
  const existingGeaendertAm = toDateOrThrow(existingRow.geaendertAm)

  // 6) Add-only keys: non-admins may only ADD entries. The server merges
  //    the incoming list with the stored one (union) and stores the result
  //    with a timestamp that is newer than both versions — so the client
  //    picks up the merged list on the next pull. A stale client can thus
  //    never empty the list. Admins keep the plain replace semantics.
  if (ADD_ONLY_KEYS.has(p.key) && !await hatBerechtigung(rollen, 'stammdaten.verwalten')) {
    const bestehend = parseGespeicherteKommissionen(existingRow.value)
    const eingehend = parseKommissionenWert(p.value).kommissionen
    const vereinigt = mergeKommissionen(bestehend, eingehend)
    const mergedValue = JSON.stringify(vereinigt)
    if (mergedValue === existingRow.value) return false
    const mergedGeaendertAm = new Date(
      Math.max(existingGeaendertAm.getTime(), incomingGeaendertAm.getTime()) + 1,
    )
    await tx
      .update(einstellungen)
      .set({ value: mergedValue, geaendertAm: mergedGeaendertAm })
      .where(where)
    return true
  }

  if (incomingGeaendertAm.getTime() <= existingGeaendertAm.getTime()) {
    return false
  }
  await tx
    .update(einstellungen)
    .set({ value: p.value, geaendertAm: incomingGeaendertAm })
    .where(where)
  return true
}

/**
 * Benutzerdefiniertes Bogen-Layout fuer den Barcode-Druck.
 * Es existiert genau eine Zeile pro User (unique auf user_id).
 * LWW auf `geaendert_am`; der User darf nur sein eigenes Layout schreiben.
 */
async function resolveEtikettenBogenLayout(
  tx: Tx,
  op: Extract<PushOp, { entity: 'etiketten_bogen_layout' }>,
  benutzerId: string,
): Promise<void> {
  const p = op.payload as {
    id: string
    userId: string
    layout?: {
      id: string
      layout: 'raster' | 'liste'
      cols: number
      rows: number
      labelW: number
      labelH: number
      gapX: number
      gapY: number
      marginX: number | null
      marginY: number | null
    }
    geaendertAm?: string
    erstelltAm?: string
  }

  // User darf nur sein eigenes Layout schreiben.
  if (p.userId !== benutzerId) {
    throw new ValidationError(
      'etiketten_bogen_layout.userId',
      'Eine fremde User-ID ist nicht erlaubt',
    )
  }

  // Delete carries only the identity (`user_id` is unique) — an older PWA sent
  // exactly that. Nothing else is read, so it is checked first.
  if (op.op === 'delete') {
    await tx.delete(etikettenBogenLayout).where(eq(etikettenBogenLayout.userId, p.userId))
    return
  }

  // Write ops need the full payload. The push schema is deliberately tolerant
  // (a batch-wide HTTP 400 would wedge the whole client outbox), so an
  // incomplete op fails here — per op, with a readable message.
  if (!p.layout || !p.geaendertAm || !p.erstelltAm) {
    throw new ValidationError(
      'etiketten_bogen_layout.layout',
      'Layout, geaendertAm und erstelltAm sind erforderlich',
    )
  }

  const incomingGeaendertAmRoh = new Date(p.geaendertAm)
  if (Number.isNaN(incomingGeaendertAmRoh.getTime())) {
    throw new ValidationError('etiketten_bogen_layout.geaendertAm', 'Ungueltiges Datum')
  }
  // Clamp future timestamps (SEC-009).
  const etikettenNow = Date.now()
  const incomingGeaendertAm =
    incomingGeaendertAmRoh.getTime() > etikettenNow ? new Date(etikettenNow) : incomingGeaendertAmRoh
  const existing = await tx
    .select()
    .from(etikettenBogenLayout)
    .where(eq(etikettenBogenLayout.userId, p.userId))
    .limit(1)

  if (existing.length === 0) {
    await tx.insert(etikettenBogenLayout).values({
      id: p.id,
      userId: p.userId,
      layout: p.layout,
      geaendertAm: incomingGeaendertAm,
      erstelltAm: new Date(p.erstelltAm),
    })
    return
  }

  const existingRow = existing[0]
  if (!existingRow) return
  const existingGeaendertAm = toDateOrThrow(existingRow.geaendertAm)
  if (incomingGeaendertAm.getTime() <= existingGeaendertAm.getTime()) {
    return
  }
  await tx
    .update(etikettenBogenLayout)
    .set({ layout: p.layout, geaendertAm: incomingGeaendertAm })
    .where(eq(etikettenBogenLayout.userId, p.userId))
}
