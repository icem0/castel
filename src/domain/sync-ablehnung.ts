// Explains why the server rejected an outbox op, in words a warehouse
// user understands, and which actions make sense for it.
//
// The worker stores the server answer as `lastError` in the form
// `CODE: message` (see errorsById / CONFLICT in worker.ts) and a
// quarantine reason `Server lehnt dauerhaft ab (CODE)`. The code is
// parsed from there; nothing new has to be stored in the outbox.

export type AblehnungsCode =
  | 'NEGATIVE_BESTAND'
  | 'CONFLICT'
  | 'VALIDATION'
  | 'UNKNOWN_REFERENCE'
  | 'BEREITS_STORNIED'
  | 'HAS_DEPENDENCIES'
  | 'NICHT_LETZTE_BESTELLUNG'
  | 'BARCODE_DUPLIKAT'
  | 'PROTECTED_STANDORT'
  | 'GLEICHER_STANDORT'
  | 'INVENTUR_FORBIDDEN'
  | 'UNBEKANNT'

const BEKANNT: ReadonlySet<string> = new Set<AblehnungsCode>([
  'NEGATIVE_BESTAND',
  'CONFLICT',
  'VALIDATION',
  'UNKNOWN_REFERENCE',
  'BEREITS_STORNIED',
  'HAS_DEPENDENCIES',
  'NICHT_LETZTE_BESTELLUNG',
  'BARCODE_DUPLIKAT',
  'PROTECTED_STANDORT',
  'GLEICHER_STANDORT',
  'INVENTUR_FORBIDDEN',
])

export interface AbgelehnterEintrag {
  entity: string
  op: string
  lastError: string | null
  quarantineReason: string | null
}

export interface Ablehnung {
  code: AblehnungsCode
  /** i18n key under `app.sync.ablehnung.text`. */
  textKey: AblehnungsCode
  /** Values for the text, e.g. stock figures for NEGATIVE_BESTAND. */
  werte: Record<string, string | number>
  /** i18n keys under `app.sync.ablehnung.aktion` for the two buttons. */
  erneutKey: 'erneut' | 'erneutNachZugang' | 'meineErneut'
  verwerfenKey: 'verwerfen' | 'buchungVerwerfen' | 'serverUebernehmen'
  /** Server text for the details line (never shown as the main message). */
  detail: string | null
}

/** Reads the server code from lastError or the quarantine reason. */
export function ablehnungsCode(e: AbgelehnterEintrag): AblehnungsCode {
  const kandidaten = [
    /^([A-Z][A-Z0-9_]+):/.exec(e.lastError ?? '')?.[1],
    /\(([A-Z][A-Z0-9_]+)\)\s*$/.exec(e.quarantineReason ?? '')?.[1],
  ]
  for (const c of kandidaten) if (c && BEKANNT.has(c)) return c as AblehnungsCode
  return 'UNBEKANNT'
}

export function erklaereAblehnung(e: AbgelehnterEintrag): Ablehnung {
  const code = ablehnungsCode(e)
  const detail =
    (e.lastError ?? e.quarantineReason ?? '').replace(/^[A-Z][A-Z0-9_]+:\s*/, '') || null
  const basis: Ablehnung = {
    code,
    textKey: code,
    werte: {},
    erneutKey: 'erneut',
    verwerfenKey: 'verwerfen',
    detail,
  }
  if (code === 'NEGATIVE_BESTAND') {
    const m = /aktuell (-?\d+(?:[.,]\d+)?), angefordert (-?\d+(?:[.,]\d+)?)/.exec(e.lastError ?? '')
    return {
      ...basis,
      werte: m ? { bestand: m[1] ?? '?', menge: m[2] ?? '?' } : { bestand: '?', menge: '?' },
      erneutKey: 'erneutNachZugang',
      verwerfenKey: e.entity === 'buchung' ? 'buchungVerwerfen' : 'verwerfen',
    }
  }
  if (code === 'CONFLICT') {
    return { ...basis, erneutKey: 'meineErneut', verwerfenKey: 'serverUebernehmen' }
  }
  return basis
}
