/**
 * Appearance (Erscheinungsbild): user-selectable accent colour, background
 * colour and background gradient, plus the colour maths behind it.
 *
 * Everything here is pure (no DOM, no storage) so it can be unit-tested and
 * reused by the store, the settings page and `src/theme.ts`.
 *
 * Security note: the values end up in CSS custom properties. Only strict
 * `#rrggbb` hex strings and bounded integers ever leave `parseErscheinung`,
 * so stored data can never inject arbitrary CSS.
 */

export type Ton = 'dark' | 'light'
export type VerlaufArt = 'linear' | 'radial'

export interface Verlauf {
  aktiv: boolean
  /** Second colour of the gradient (the first one is the background). */
  farbe: string
  /** Angle in degrees, 0..359 (only used for `linear`). */
  winkel: number
  art: VerlaufArt
}

export interface Erscheinung {
  /** Accent colour, `null` = the theme's built-in indigo. */
  akzent: string | null
  /** Background colour, `null` = follow the light/dark design setting. */
  hintergrund: string | null
  verlauf: Verlauf
}

export const ERSCHEINUNG_DEFAULTS: Erscheinung = {
  akzent: null,
  hintergrund: null,
  verlauf: { aktiv: false, farbe: '#1e3a5f', winkel: 160, art: 'linear' },
}

/** Built-in surfaces of the two base designs (mirrors `style.css`). */
export const BASIS: Record<Ton, { bg: string; card: string; akzent: string }> = {
  dark: { bg: '#0f1218', card: '#1a1f29', akzent: '#6366f1' },
  light: { bg: '#f4f6fa', card: '#ffffff', akzent: '#4f46e5' },
}

/** Curated swatches; the colour inputs still allow any value. */
export const AKZENT_VORSCHLAEGE: readonly string[] = [
  '#6366f1', // indigo (default)
  '#0ea5e9', // sky
  '#14b8a6', // teal
  '#22c55e', // green
  '#eab308', // signal yellow
  '#f97316', // safety orange
  '#ef4444', // red
  '#d946ef', // magenta
]

export const HINTERGRUND_VORSCHLAEGE: readonly string[] = [
  '#0f1218', // graphite (dark default)
  '#0b1d2a', // deep navy
  '#13201a', // workshop green
  '#1f1a24', // aubergine
  '#f4f6fa', // paper (light default)
  '#eef3f0', // mint grey
  '#f6f1e7', // sand
  '#e9eef6', // ice blue
]

// WCAG 2.x thresholds.
export const KONTRAST_TEXT = 4.5
export const KONTRAST_GROSS = 3

const HEX = /^#[0-9a-f]{6}$/

/** Normalises `#RGB` / `#RRGGBB` (any case) to `#rrggbb`, else `null`. */
export function normalisiereHex(wert: unknown): string | null {
  if (typeof wert !== 'string') return null
  let s = wert.trim().toLowerCase()
  if (/^#[0-9a-f]{3}$/.test(s)) s = '#' + [...s.slice(1)].map((c) => c + c).join('')
  return HEX.test(s) ? s : null
}

function hexZuRgb(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

function rgbZuHex(r: number, g: number, b: number): string {
  const k = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v)))
      .toString(16)
      .padStart(2, '0')
  return `#${k(r)}${k(g)}${k(b)}`
}

/** Linear mix: `anteil` = share of `b` (0 → a, 1 → b). */
export function mische(a: string, b: string, anteil: number): string {
  const [r1, g1, b1] = hexZuRgb(a)
  const [r2, g2, b2] = hexZuRgb(b)
  const t = Math.max(0, Math.min(1, anteil))
  return rgbZuHex(r1 + (r2 - r1) * t, g1 + (g2 - g1) * t, b1 + (b2 - b1) * t)
}

export function rgba(hex: string, alpha: number): string {
  const [r, g, b] = hexZuRgb(hex)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

/** WCAG relative luminance. */
export function luminanz(hex: string): number {
  const lin = (v: number) => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  const [r, g, b] = hexZuRgb(hex)
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

/** WCAG contrast ratio between two colours (1..21). */
export function kontrast(a: string, b: string): number {
  const la = luminanz(a)
  const lb = luminanz(b)
  const [hell, dunkel] = la > lb ? [la, lb] : [lb, la]
  return (hell + 0.05) / (dunkel + 0.05)
}

/** Dark or light surface? The threshold is the luminance where black and white text tie. */
export function tonVon(hex: string): Ton {
  return luminanz(hex) < 0.179 ? 'dark' : 'light'
}

/** Black or white, whichever reads better on `hex`. */
export function textAuf(hex: string): string {
  return kontrast('#ffffff', hex) >= kontrast('#000000', hex) ? '#ffffff' : '#000000'
}

/**
 * Shifts `farbe` towards white or black (whichever direction helps) until it
 * reaches `ziel` contrast against every colour in `gegen`. Returns the
 * original colour if it already passes.
 */
export function sichereKontrast(farbe: string, gegen: readonly string[], ziel: number): string {
  const minimum = (f: string) => Math.min(...gegen.map((g) => kontrast(f, g)))
  if (minimum(farbe) >= ziel) return farbe
  let best = farbe
  let bestWert = minimum(farbe)
  let bestSchritt = Infinity
  for (const pol of ['#ffffff', '#000000']) {
    for (let i = 1; i <= 20; i++) {
      const kandidat = mische(farbe, pol, i / 20)
      const wert = minimum(kandidat)
      if (wert >= ziel) {
        // Smallest shift that passes wins; keeps the hue as close as possible.
        if (i < bestSchritt) {
          best = kandidat
          bestWert = wert
          bestSchritt = i
        }
        break
      }
      if (bestSchritt === Infinity && wert > bestWert) {
        best = kandidat
        bestWert = wert
      }
    }
  }
  return best
}

/**
 * Parses the persisted JSON. Anything malformed falls back to the defaults
 * field by field, so a partly broken value never resets everything.
 */
export function parseErscheinung(roh: string | null | undefined): Erscheinung {
  const basis = ERSCHEINUNG_DEFAULTS
  if (!roh) return { ...basis, verlauf: { ...basis.verlauf } }
  let daten: unknown
  try {
    daten = JSON.parse(roh)
  } catch {
    return { ...basis, verlauf: { ...basis.verlauf } }
  }
  const o = (daten && typeof daten === 'object' ? daten : {}) as Record<string, unknown>
  const v = (o.verlauf && typeof o.verlauf === 'object' ? o.verlauf : {}) as Record<string, unknown>
  const winkelRoh = typeof v.winkel === 'number' && Number.isFinite(v.winkel) ? v.winkel : NaN
  return {
    akzent: normalisiereHex(o.akzent),
    hintergrund: normalisiereHex(o.hintergrund),
    verlauf: {
      aktiv: v.aktiv === true,
      farbe: normalisiereHex(v.farbe) ?? basis.verlauf.farbe,
      winkel: Number.isNaN(winkelRoh)
        ? basis.verlauf.winkel
        : ((Math.round(winkelRoh) % 360) + 360) % 360,
      art: v.art === 'radial' ? 'radial' : 'linear',
    },
  }
}

export function serialisiereErscheinung(e: Erscheinung): string {
  return JSON.stringify(parseErscheinung(JSON.stringify(e)))
}

export interface KontrastPruefung {
  /** Stable id for i18n: `view.erscheinung.pruefung.<id>`. */
  id: 'text' | 'textVerlauf' | 'akzent' | 'akzentButton'
  wert: number
  ziel: number
  ok: boolean
}

export interface ErscheinungsTokens {
  ton: Ton
  /** CSS custom properties to set on the document root. */
  vars: Record<string, string>
  /** CSS `background` for the page body (`null` = theme default). */
  seitenHintergrund: string | null
  pruefungen: KontrastPruefung[]
  /** The accent had to be shifted to stay readable. */
  akzentAngepasst: boolean
}

/**
 * Derives every colour token from the user's choice. `basisTon` is the tone
 * of the light/dark design setting (already resolved for `auto`).
 */
export function berechneTokens(e: Erscheinung, basisTon: Ton): ErscheinungsTokens {
  const vars: Record<string, string> = {}
  const bg = e.hintergrund ?? BASIS[basisTon].bg
  const ton = e.hintergrund ? tonVon(e.hintergrund) : basisTon
  let card = BASIS[ton].card
  let text = ton === 'dark' ? '#c8cdd9' : '#2c313a'

  if (e.hintergrund) {
    const dunkel = ton === 'dark'
    const strong = dunkel ? mische('#f4f6fa', bg, 0.04) : mische('#0f1218', bg, 0.04)
    card = dunkel ? mische(bg, '#ffffff', 0.06) : mische(bg, '#ffffff', 0.8)
    text = sichereKontrast(mische(strong, bg, 0.18), [bg, card], KONTRAST_TEXT + 2)
    Object.assign(vars, {
      '--bg-app': bg,
      '--bg-card': card,
      '--bg-input': dunkel ? mische(bg, '#000000', 0.2) : mische(bg, '#ffffff', 0.92),
      '--bg-header': dunkel ? mische(bg, '#000000', 0.15) : mische(bg, '#ffffff', 0.9),
      '--border': dunkel ? mische(bg, '#ffffff', 0.12) : mische(bg, '#000000', 0.09),
      '--border-strong': dunkel ? mische(bg, '#ffffff', 0.2) : mische(bg, '#000000', 0.2),
      '--text': text,
      '--text-muted': sichereKontrast(mische(strong, bg, 0.42), [bg, card], KONTRAST_TEXT),
      '--text-strong': strong,
      '--shadow-card': dunkel
        ? '0 1px 0 rgba(255, 255, 255, 0.02), 0 4px 12px rgba(0, 0, 0, 0.25)'
        : '0 1px 0 rgba(15, 18, 24, 0.02), 0 2px 8px rgba(15, 18, 24, 0.06)',
      '--shadow-pop': dunkel
        ? '0 8px 24px rgba(0, 0, 0, 0.45)'
        : '0 8px 24px rgba(15, 18, 24, 0.12)',
      // Status colours follow the derived tone (bright on dark, deep on light).
      '--success': dunkel ? '#4ade80' : '#15803d',
      '--danger': dunkel ? '#f87171' : '#dc2626',
      '--warning': dunkel ? '#fbbf24' : '#b45309',
      '--info': dunkel ? '#60a5fa' : '#2563eb',
      'color-scheme': ton,
    })
  }

  // Surfaces that text and accents sit on. With a gradient the second stop
  // counts too, so the worst case decides.
  const flaechen = [bg, card]
  if (e.verlauf.aktiv) flaechen.push(e.verlauf.farbe)

  const akzentRoh = e.akzent ?? BASIS[ton].akzent
  // Accent as text/icon colour must stay readable on every surface (3:1 is
  // the WCAG minimum for UI components and large text; links get 4.5 via
  // `--accent-text`).
  const akzent = sichereKontrast(akzentRoh, flaechen, KONTRAST_GROSS)
  const akzentText = sichereKontrast(akzentRoh, flaechen, KONTRAST_TEXT)
  const onAkzent = textAuf(akzent)
  if (e.akzent || e.hintergrund || e.verlauf.aktiv) {
    Object.assign(vars, {
      '--accent': akzent,
      '--accent-text': akzentText,
      '--accent-hover':
        ton === 'dark' ? mische(akzent, '#ffffff', 0.12) : mische(akzent, '#000000', 0.12),
      '--accent-bg': rgba(akzent, ton === 'dark' ? 0.14 : 0.09),
      '--accent-border': rgba(akzent, ton === 'dark' ? 0.45 : 0.32),
      '--on-accent': onAkzent,
    })
  }

  let seitenHintergrund: string | null = null
  if (e.verlauf.aktiv) {
    const stopps = `${bg}, ${e.verlauf.farbe}`
    seitenHintergrund =
      e.verlauf.art === 'radial'
        ? `radial-gradient(circle at 50% 0%, ${e.verlauf.farbe}, ${bg} 75%)`
        : `linear-gradient(${e.verlauf.winkel}deg, ${stopps})`
  }

  const pruefungen: KontrastPruefung[] = [
    pruefung('text', Math.min(kontrast(text, bg), kontrast(text, card)), KONTRAST_TEXT),
    pruefung('akzent', Math.min(...flaechen.map((f) => kontrast(akzent, f))), KONTRAST_GROSS),
    pruefung('akzentButton', kontrast(onAkzent, akzent), KONTRAST_TEXT),
  ]
  if (e.verlauf.aktiv) {
    // Headings and hints sit directly on the page background.
    pruefungen.splice(1, 0, pruefung('textVerlauf', kontrast(text, e.verlauf.farbe), KONTRAST_TEXT))
  }

  return {
    ton,
    vars,
    seitenHintergrund,
    pruefungen,
    akzentAngepasst: akzent !== akzentRoh,
  }
}

function pruefung(id: KontrastPruefung['id'], wert: number, ziel: number): KontrastPruefung {
  return { id, wert: Math.round(wert * 10) / 10, ziel, ok: wert >= ziel }
}

/**
 * Moves the gradient colour towards the background until body text reaches
 * 4.5:1 on it. Used by the "fix contrast" button.
 */
export function verlaufLesbarMachen(e: Erscheinung, basisTon: Ton): string {
  const tokens = berechneTokens({ ...e, verlauf: { ...e.verlauf, aktiv: false } }, basisTon)
  const bg = e.hintergrund ?? BASIS[basisTon].bg
  const text = tokens.vars['--text'] ?? (tokens.ton === 'dark' ? '#c8cdd9' : '#2c313a')
  for (let i = 0; i <= 20; i++) {
    const kandidat = mische(e.verlauf.farbe, bg, i / 20)
    if (kontrast(text, kandidat) >= KONTRAST_TEXT) return kandidat
  }
  return bg
}
