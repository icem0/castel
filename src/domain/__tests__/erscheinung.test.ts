import { describe, expect, it } from 'vitest'
import {
  BASIS,
  berechneTokens,
  ERSCHEINUNG_DEFAULTS,
  kontrast,
  normalisiereHex,
  parseErscheinung,
  sichereKontrast,
  tonVon,
  verlaufLesbarMachen,
  type Erscheinung,
} from '../erscheinung'

function mit(
  teil: Omit<Partial<Erscheinung>, 'verlauf'> & { verlauf?: Partial<Erscheinung['verlauf']> },
): Erscheinung {
  return {
    ...ERSCHEINUNG_DEFAULTS,
    ...teil,
    verlauf: { ...ERSCHEINUNG_DEFAULTS.verlauf, ...(teil.verlauf ?? {}) },
  }
}

describe('normalisiereHex', () => {
  it('accepts #rgb and #rrggbb in any case', () => {
    expect(normalisiereHex('#ABC')).toBe('#aabbcc')
    expect(normalisiereHex(' #0F1218 ')).toBe('#0f1218')
  })

  it('rejects anything that could inject CSS', () => {
    expect(normalisiereHex('red')).toBeNull()
    expect(normalisiereHex('#fff; background: url(x)')).toBeNull()
    expect(normalisiereHex('var(--x)')).toBeNull()
    expect(normalisiereHex(42)).toBeNull()
  })
})

describe('parseErscheinung', () => {
  it('falls back to defaults for missing or broken data', () => {
    expect(parseErscheinung(null)).toEqual(ERSCHEINUNG_DEFAULTS)
    expect(parseErscheinung('{kaputt')).toEqual(ERSCHEINUNG_DEFAULTS)
  })

  it('keeps valid fields and drops invalid ones field by field', () => {
    const e = parseErscheinung(
      JSON.stringify({
        akzent: '#F97316',
        hintergrund: 'url(evil)',
        verlauf: { aktiv: true, farbe: '#123', winkel: -30, art: 'spiral' },
      }),
    )
    expect(e.akzent).toBe('#f97316')
    expect(e.hintergrund).toBeNull()
    expect(e.verlauf).toEqual({ aktiv: true, farbe: '#112233', winkel: 330, art: 'linear' })
  })
})

describe('kontrast', () => {
  it('matches the WCAG reference values', () => {
    expect(kontrast('#000000', '#ffffff')).toBeCloseTo(21, 5)
    expect(kontrast('#777777', '#ffffff')).toBeCloseTo(4.48, 2)
  })

  it('sichereKontrast shifts a colour until it passes on every surface', () => {
    const farbe = sichereKontrast('#eab308', ['#ffffff', '#f4f6fa'], 4.5)
    expect(kontrast(farbe, '#ffffff')).toBeGreaterThanOrEqual(4.5)
    expect(kontrast(farbe, '#f4f6fa')).toBeGreaterThanOrEqual(4.5)
  })

  it('tonVon tells dark and light backgrounds apart', () => {
    expect(tonVon('#0f1218')).toBe('dark')
    expect(tonVon('#f6f1e7')).toBe('light')
  })
})

describe('berechneTokens', () => {
  it('sets no overrides for the defaults', () => {
    const tokens = berechneTokens(ERSCHEINUNG_DEFAULTS, 'dark')
    expect(tokens.vars).toEqual({})
    expect(tokens.seitenHintergrund).toBeNull()
    expect(tokens.pruefungen.every((p) => p.ok)).toBe(true)
  })

  it('derives readable surfaces and text from a custom background', () => {
    for (const bg of ['#0b1d2a', '#13201a', '#f6f1e7', '#e9eef6', '#808080']) {
      const tokens = berechneTokens(mit({ hintergrund: bg }), 'dark')
      const v = tokens.vars
      expect(v['--bg-app']).toBe(bg)
      expect(kontrast(v['--text']!, v['--bg-card']!)).toBeGreaterThanOrEqual(4.5)
      expect(kontrast(v['--text-muted']!, v['--bg-app']!)).toBeGreaterThanOrEqual(4.5)
      expect(tokens.pruefungen.find((p) => p.id === 'text')?.ok).toBe(true)
    }
  })

  it('a light background switches the tone to light', () => {
    const tokens = berechneTokens(mit({ hintergrund: '#f6f1e7' }), 'dark')
    expect(tokens.ton).toBe('light')
    expect(tokens.vars['color-scheme']).toBe('light')
  })

  it('keeps accent text readable and picks a readable label colour for accent fills', () => {
    const tokens = berechneTokens(mit({ akzent: '#eab308' }), 'light')
    const v = tokens.vars
    expect(kontrast(v['--accent-text']!, BASIS.light.card)).toBeGreaterThanOrEqual(4.5)
    expect(kontrast(v['--on-accent']!, v['--accent']!)).toBeGreaterThanOrEqual(4.5)
    expect(tokens.akzentAngepasst).toBe(true)
  })

  it('builds the gradient and checks text against its second colour', () => {
    const tokens = berechneTokens(
      mit({ verlauf: { aktiv: true, farbe: '#f4f6fa', winkel: 90, art: 'linear' } }),
      'dark',
    )
    expect(tokens.seitenHintergrund).toBe('linear-gradient(90deg, #0f1218, #f4f6fa)')
    const pruefung = tokens.pruefungen.find((p) => p.id === 'textVerlauf')
    expect(pruefung?.ok).toBe(false)
  })

  it('verlaufLesbarMachen returns a gradient colour that passes', () => {
    const e = mit({ verlauf: { aktiv: true, farbe: '#f4f6fa' } })
    const farbe = verlaufLesbarMachen(e, 'dark')
    const tokens = berechneTokens({ ...e, verlauf: { ...e.verlauf, farbe } }, 'dark')
    expect(tokens.pruefungen.find((p) => p.id === 'textVerlauf')?.ok).toBe(true)
  })
})
