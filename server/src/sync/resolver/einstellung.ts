// Settings resolver (permissions, add-only keys) and Etiketten-Bogen-Layout.
// Split out of sync/resolver.ts; the public API is re-exported there.

import { and, eq, isNull } from 'drizzle-orm'
import { etikettenBogenLayout, einstellungen } from '../../db/schema.js'
import { ValidationError } from '../../domain/errors.js'
import { parseAkkuTypenWert } from '../../domain/akkutausch.js'
import { pruefeInventurStichtag, pruefeInventurVorlaufTage } from '../../domain/inventur.js'
import { pruefeErscheinung } from '../../domain/erscheinung.js'
import { hatBerechtigung, type Permission, type Rolle } from '../../domain/rollen.js'
import {
  mergeKommissionen,
  parseGespeicherteKommissionen,
  parseKommissionenWert,
} from '../../domain/kommissionen.js'
import { istInterneEinstellung } from '../einstellungen-intern.js'
import type { Tx } from './stammdaten.js'
import { toDateOrThrow } from './lww.js'
import type { PushOp } from '../resolver.js'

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
  // Pinned commissions (shown first in the booking form) are maintained on
  // the same settings page as the commission list itself.
  kommissionenAngepinnt: 'stammdaten.verwalten',
}

// Global keys that must never be written into a per-user slot, even by a
// user that holds the key's dedicated permission.
const NUR_GLOBAL_KEYS = new Set<string>(['kommissionenAngepinnt'])

export async function resolveEinstellung(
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

  if (NUR_GLOBAL_KEYS.has(p.key) && p.userId !== null) {
    throw new ValidationError(
      'einstellung.userId',
      `Key "${p.key}" is global and must not have a user slot`,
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
  //    `kommissionenAngepinnt` uses the same format (list of names) and the
  //    same limits.
  if (p.key === 'kommissionen' || p.key === 'kommissionenAngepinnt') {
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
export async function resolveEtikettenBogenLayout(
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
