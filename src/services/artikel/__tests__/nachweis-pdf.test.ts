import { describe, expect, it } from 'vitest'
import { erzeugeNachweisPdf, formatDatum } from '../nachweis-pdf'

describe('nachweis-pdf', () => {
  it('formats date as DD.MM.YYYY HH:MM', () => {
    expect(formatDatum(new Date(2026, 10, 30, 14, 5))).toBe('30.11.2026 14:05')
  })

  it('creates a PDF blob', async () => {
    const blob = await erzeugeNachweisPdf({
      standortName: 'Hauptlager',
      jetzt: new Date(2026, 10, 30, 14, 5),
      zeilen: Array.from({ length: 80 }, (_, i) => ({
        titel: `Artikel ${i}`,
        artikelnummer: i % 2 ? `BN-${i}` : null,
        id: `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`,
        bestand: i,
        mindestbestand: i % 3,
      })),
    })
    expect(blob.size).toBeGreaterThan(500)
  })
})
