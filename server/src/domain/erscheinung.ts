// Server-side validation of the global appearance setting (`erscheinung`).
//
// The value is a JSON string written by admins from the "Darstellung" page.
// It ends up in CSS custom properties on every client, so the server only
// accepts strict `#rrggbb` colours and bounded numbers — never free text.
// The PWA parses the same shape again (`src/domain/erscheinung.ts`).

import { z } from 'zod'

const hex = z.string().regex(/^#[0-9a-f]{6}$/)

export const erscheinungSchema = z
  .object({
    akzent: hex.nullable(),
    hintergrund: hex.nullable(),
    verlauf: z
      .object({
        aktiv: z.boolean(),
        farbe: hex,
        winkel: z.number().int().min(0).max(359),
        art: z.enum(['linear', 'radial']),
      })
      .strict(),
  })
  .strict()

/** Upper bound for the raw JSON; a valid value is ~120 characters. */
export const ERSCHEINUNG_MAX_LAENGE = 1000

/** Returns an error message, or `null` when the value is acceptable. */
export function pruefeErscheinung(wert: string): string | null {
  if (wert.length > ERSCHEINUNG_MAX_LAENGE) return 'Wert zu lang'
  let daten: unknown
  try {
    daten = JSON.parse(wert)
  } catch {
    return 'Kein gültiges JSON'
  }
  const res = erscheinungSchema.safeParse(daten)
  return res.success ? null : 'Ungültige Darstellung (nur #rrggbb-Farben und Winkel 0–359)'
}
