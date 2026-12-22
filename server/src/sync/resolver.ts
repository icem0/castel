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

import { z } from 'zod'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { auditLog } from '../db/schema.js'
import {
  BarcodeDuplikatError,
  HatAbhaengigkeitenError,
  NegativerBestandError,
  NichtLetzteBestellungError,
  ProtectedStandortError,
  UnbekannteReferenzError,
  ValidationError,
} from '../domain/errors.js'
import { normalisiereRollen, type Rolle } from '../domain/rollen.js'
import type { NotificationGateway } from '../services/notification-gateway.js'
import * as schema from '../db/schema.js'
import { ConflictError } from './resolver/konflikt.js'
import {
  resolveArtikel,
  resolveArtikelStandortMindestbestand,
  resolveHersteller,
  resolveProjekt,
  resolveStandort,
} from './resolver/stammdaten.js'
import {
  resolveAkkuBestellung,
  resolveAkkuNetzteil,
  resolveAkkuProjekt,
} from './resolver/akkutausch.js'
import { resolveBuchung, resolveUmlagerungPaar } from './resolver/buchung.js'
import type { MindestbestandEreignisRow } from './resolver/buchung.js'
import { resolveEinstellung, resolveEtikettenBogenLayout } from './resolver/einstellung.js'
export { ConflictError, assertKeineAbhaengigkeiten } from './resolver/konflikt.js'
export type { AbhaengigkeitCount } from './resolver/konflikt.js'
export { resolveBuchungCreate } from './resolver/buchung.js'
export type { BuchungPayload, MindestbestandEreignisRow } from './resolver/buchung.js'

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
        const paar = await resolveUmlagerungPaar(db, list, benutzerId, rollen)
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
