import { describe, expect, it } from 'vitest'
import { ablehnungsCode, erklaereAblehnung } from '../sync-ablehnung'

function eintrag(
  lastError: string | null,
  quarantineReason: string | null = null,
  entity = 'buchung',
) {
  return { entity, op: 'create', lastError, quarantineReason }
}

describe('ablehnungsCode', () => {
  it('liest den Code aus lastError', () => {
    expect(ablehnungsCode(eintrag('VALIDATION: menge: muss > 0 sein'))).toBe('VALIDATION')
  })

  it('faellt auf den Quarantaene-Grund zurueck', () => {
    expect(ablehnungsCode(eintrag(null, 'Server lehnt dauerhaft ab (BARCODE_DUPLIKAT)'))).toBe(
      'BARCODE_DUPLIKAT',
    )
  })

  it('kennt fremde Codes nicht', () => {
    expect(ablehnungsCode(eintrag('INTERNAL: boom'))).toBe('UNBEKANNT')
    expect(ablehnungsCode(eintrag('Netzwerkfehler'))).toBe('UNBEKANNT')
  })
})

describe('erklaereAblehnung', () => {
  it('NEGATIVE_BESTAND: Zahlen, erneut nach Zugang, Buchung verwerfen', () => {
    const a = erklaereAblehnung(
      eintrag('NEGATIVE_BESTAND: Entnahme würde Bestand negativ machen: aktuell 2, angefordert 5'),
    )
    expect(a.code).toBe('NEGATIVE_BESTAND')
    expect(a.werte).toEqual({ bestand: '2', menge: '5' })
    expect(a.erneutKey).toBe('erneutNachZugang')
    expect(a.verwerfenKey).toBe('buchungVerwerfen')
    expect(a.detail).toContain('aktuell 2')
  })

  it('CONFLICT: meine Aenderung erneut senden oder Server-Version uebernehmen', () => {
    const a = erklaereAblehnung(eintrag('CONFLICT: Umlagerungspartner fehlt', null, 'artikel'))
    expect(a.erneutKey).toBe('meineErneut')
    expect(a.verwerfenKey).toBe('serverUebernehmen')
  })

  it('VALIDATION: Standardaktionen, Servertext als Detail', () => {
    const a = erklaereAblehnung(eintrag('VALIDATION: menge: muss > 0 sein'))
    expect(a.textKey).toBe('VALIDATION')
    expect(a.erneutKey).toBe('erneut')
    expect(a.verwerfenKey).toBe('verwerfen')
    expect(a.detail).toBe('menge: muss > 0 sein')
  })
})
