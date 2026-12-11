// Pure validation of branding images (banner logo, PDF logo, app icon).
//
// The type is derived from the file's magic bytes — never from the client's
// MIME type or file name. Only raster formats are accepted: SVG is rejected
// on purpose because it can carry scripts.

export const BRANDING_ARTEN = ['logoBanner', 'logoPdf', 'icon192', 'icon512'] as const
export type BrandingArt = (typeof BRANDING_ARTEN)[number]

export function istBrandingArt(wert: string): wert is BrandingArt {
  return (BRANDING_ARTEN as readonly string[]).includes(wert)
}

/** Upper bound per image. The PWA downscales before uploading. */
export const BRANDING_MAX_BYTES = 512 * 1024

/** Required edge length of the square app icons. */
export const ICON_KANTE: Partial<Record<BrandingArt, number>> = { icon192: 192, icon512: 512 }

export type BildTyp = 'image/png' | 'image/jpeg' | 'image/webp'

export class BrandingFehler extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'BrandingFehler'
  }
}

/** Detects PNG, JPEG or WebP from the first bytes; anything else is `null`. */
export function erkenneBildTyp(daten: Buffer): BildTyp | null {
  if (
    daten.length >= 8 &&
    daten.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'image/png'
  }
  if (daten.length >= 3 && daten[0] === 0xff && daten[1] === 0xd8 && daten[2] === 0xff) {
    return 'image/jpeg'
  }
  if (
    daten.length >= 12 &&
    daten.subarray(0, 4).toString('ascii') === 'RIFF' &&
    daten.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp'
  }
  return null
}

/** Width/height from a PNG's IHDR chunk, or `null` when it is not readable. */
export function pngGroesse(daten: Buffer): { breite: number; hoehe: number } | null {
  if (daten.length < 24 || daten.subarray(12, 16).toString('ascii') !== 'IHDR') return null
  return { breite: daten.readUInt32BE(16), hoehe: daten.readUInt32BE(20) }
}

/**
 * Validates an upload for the given slot and returns its detected type.
 * Throws `BrandingFehler` with a user-facing message otherwise.
 */
export function pruefeBrandingBild(art: BrandingArt, daten: Buffer): BildTyp {
  if (daten.length === 0) throw new BrandingFehler(400, 'NO_FILE', 'Leere Datei')
  if (daten.length > BRANDING_MAX_BYTES) {
    throw new BrandingFehler(
      413,
      'PAYLOAD_TOO_LARGE',
      `Bild zu groß (maximal ${BRANDING_MAX_BYTES} Bytes)`,
    )
  }
  const typ = erkenneBildTyp(daten)
  if (!typ) {
    throw new BrandingFehler(
      415,
      'UNSUPPORTED_MEDIA_TYPE',
      'Nur PNG, JPEG oder WebP erlaubt (kein SVG)',
    )
  }
  const kante = ICON_KANTE[art]
  if (kante !== undefined) {
    const groesse = typ === 'image/png' ? pngGroesse(daten) : null
    if (!groesse || groesse.breite !== kante || groesse.hoehe !== kante) {
      throw new BrandingFehler(
        400,
        'ICON_FORMAT',
        `App-Icon muss ein PNG mit ${kante}×${kante} Pixeln sein`,
      )
    }
  }
  return typ
}
