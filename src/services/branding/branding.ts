// Server-wide branding images (admin "Darstellung"): banner logo, PDF logo
// and the app icon. The server stores them; the synced global setting
// `branding.bilder` carries one version hash per slot, so the PWA knows
// offline which images exist and builds cache-busting URLs from it. The
// service worker keeps fetched versions (`castel-branding` cache).

import { getApiBaseUrl, apiFetch } from '../../auth/api'
import { getDb } from '../../db/database'

export const BRANDING_ARTEN = ['logoBanner', 'logoPdf', 'icon192', 'icon512'] as const
export type BrandingArt = (typeof BRANDING_ARTEN)[number]
export type BrandingVersionen = Record<BrandingArt, string | null>

export const BRANDING_BILDER_KEY = 'branding.bilder'

export function leereVersionen(): BrandingVersionen {
  return { logoBanner: null, logoPdf: null, icon192: null, icon512: null }
}

/** Parses the synced marker; anything malformed counts as "no image". */
export function parseBrandingVersionen(roh: string | null | undefined): BrandingVersionen {
  const out = leereVersionen()
  if (!roh) return out
  try {
    const daten = JSON.parse(roh) as Record<string, unknown>
    for (const art of BRANDING_ARTEN) {
      const v = daten?.[art]
      if (typeof v === 'string' && /^[0-9a-f]{8,64}$/.test(v)) out[art] = v
    }
  } catch {
    // keep defaults
  }
  return out
}

export function brandingBildUrl(art: BrandingArt, version: string): string {
  return `${getApiBaseUrl()}/api/branding/bild/${art}?v=${version}`
}

export function brandingManifestUrl(): string {
  return `${getApiBaseUrl()}/api/branding/manifest.webmanifest`
}

// ---------- Admin: upload / delete ----------

/** Re-encodes an image to PNG on a canvas, fitting it into `max` x `max`. */
async function alsPng(datei: Blob, max: number, quadratisch: boolean): Promise<Blob> {
  const bild = await createImageBitmap(datei)
  const skala = Math.min(1, max / Math.max(bild.width, bild.height))
  const breite = quadratisch ? max : Math.max(1, Math.round(bild.width * skala))
  const hoehe = quadratisch ? max : Math.max(1, Math.round(bild.height * skala))
  const canvas = document.createElement('canvas')
  canvas.width = breite
  canvas.height = hoehe
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas nicht verfügbar')
  if (quadratisch) {
    // Fit (not crop) into the square so nothing of the logo gets cut off.
    const s = Math.min(max / bild.width, max / bild.height)
    const w = bild.width * s
    const h = bild.height * s
    ctx.drawImage(bild, (max - w) / 2, (max - h) / 2, w, h)
  } else {
    ctx.drawImage(bild, 0, 0, breite, hoehe)
  }
  bild.close()
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('PNG-Export fehlgeschlagen'))),
      'image/png',
    ),
  )
}

async function hochladen(art: BrandingArt, png: Blob): Promise<BrandingVersionen> {
  const form = new FormData()
  form.append('bild', png, `${art}.png`)
  const res = await apiFetch<{ versionen: BrandingVersionen }>(`/api/branding/bild/${art}`, {
    method: 'PUT',
    body: form,
  })
  return res.versionen
}

/**
 * Uploads a logo (banner or PDF) or the app icon. The browser re-encodes the
 * file to PNG first: that strips metadata, bounds the size and produces the
 * exact square sizes the server requires for icons.
 */
export async function brandingBildHochladen(
  ziel: 'logoBanner' | 'logoPdf' | 'icon',
  datei: File,
): Promise<BrandingVersionen> {
  if (ziel === 'icon') {
    await hochladen('icon192', await alsPng(datei, 192, true))
    return hochladen('icon512', await alsPng(datei, 512, true))
  }
  return hochladen(ziel, await alsPng(datei, ziel === 'logoBanner' ? 256 : 800, false))
}

export async function brandingBildEntfernen(
  ziel: 'logoBanner' | 'logoPdf' | 'icon',
): Promise<BrandingVersionen> {
  if (ziel === 'icon') {
    await apiFetch(`/api/branding/bild/icon192`, { method: 'DELETE' })
    return (
      await apiFetch<{ versionen: BrandingVersionen }>(`/api/branding/bild/icon512`, {
        method: 'DELETE',
      })
    ).versionen
  }
  return (
    await apiFetch<{ versionen: BrandingVersionen }>(`/api/branding/bild/${ziel}`, {
      method: 'DELETE',
    })
  ).versionen
}

// ---------- PDF logo ----------

export interface PdfLogo {
  dataUrl: string
  breite: number
  hoehe: number
}

/**
 * Loads the PDF logo as a PNG data URL, or `null` when none is configured or
 * it cannot be loaded (offline without cache, test environment). A missing
 * logo never blocks a PDF export.
 */
export async function ladePdfLogo(): Promise<PdfLogo | null> {
  try {
    const row = await getDb().einstellungen.get([BRANDING_BILDER_KEY, ''])
    const version = parseBrandingVersionen(row?.value).logoPdf
    if (!version || typeof fetch !== 'function' || typeof createImageBitmap !== 'function') {
      return null
    }
    const res = await fetch(brandingBildUrl('logoPdf', version))
    if (!res.ok) return null
    const bild = await createImageBitmap(await res.blob())
    const canvas = document.createElement('canvas')
    canvas.width = bild.width
    canvas.height = bild.height
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.drawImage(bild, 0, 0)
    const logo = { dataUrl: canvas.toDataURL('image/png'), breite: bild.width, hoehe: bild.height }
    bild.close()
    return logo
  } catch {
    return null
  }
}

/** Minimal slice of jsPDF used here (keeps the lazy import out of this module). */
interface PdfZiel {
  addImage(data: string, format: string, x: number, y: number, w: number, h: number): unknown
  internal: { pageSize: { getWidth(): number } }
}

/** Draws the logo in the top-right corner (max 40 x 12 mm, aspect kept). */
export function zeichnePdfLogo(doc: PdfZiel, logo: PdfLogo | null, rand = 12, oben = 8): void {
  if (!logo || logo.breite <= 0 || logo.hoehe <= 0) return
  const maxB = 40
  const maxH = 12
  const s = Math.min(maxB / logo.breite, maxH / logo.hoehe)
  const b = logo.breite * s
  const h = logo.hoehe * s
  doc.addImage(logo.dataUrl, 'PNG', doc.internal.pageSize.getWidth() - rand - b, oben, b, h)
}
