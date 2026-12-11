import { describe, expect, it } from 'vitest'
import {
  BRANDING_MAX_BYTES,
  BrandingFehler,
  erkenneBildTyp,
  istBrandingArt,
  pruefeBrandingBild,
} from '../bild.js'

/** Minimal PNG header with the given IHDR size (enough for the checks). */
function png(breite: number, hoehe: number): Buffer {
  const b = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0)
  b.writeUInt32BE(13, 8)
  b.write('IHDR', 12, 'ascii')
  b.writeUInt32BE(breite, 16)
  b.writeUInt32BE(hoehe, 20)
  return b
}

function fehlerCode(fn: () => unknown): string | null {
  try {
    fn()
    return null
  } catch (e) {
    return e instanceof BrandingFehler ? e.code : 'OTHER'
  }
}

describe('branding images', () => {
  it('knows only the fixed slots', () => {
    expect(istBrandingArt('logoBanner')).toBe(true)
    expect(istBrandingArt('../etc/passwd')).toBe(false)
  })

  it('detects PNG, JPEG and WebP from magic bytes', () => {
    expect(erkenneBildTyp(png(10, 10))).toBe('image/png')
    expect(erkenneBildTyp(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]))).toBe('image/jpeg')
    expect(erkenneBildTyp(Buffer.from('RIFF\0\0\0\0WEBPVP8 ', 'binary'))).toBe('image/webp')
  })

  it('rejects SVG and HTML even when they claim to be images', () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
    expect(erkenneBildTyp(svg)).toBeNull()
    expect(fehlerCode(() => pruefeBrandingBild('logoBanner', svg))).toBe('UNSUPPORTED_MEDIA_TYPE')
    expect(fehlerCode(() => pruefeBrandingBild('logoPdf', Buffer.from('<html>')))).toBe(
      'UNSUPPORTED_MEDIA_TYPE',
    )
  })

  it('enforces the size limit and empty files', () => {
    const gross = Buffer.concat([png(10, 10), Buffer.alloc(BRANDING_MAX_BYTES)])
    expect(fehlerCode(() => pruefeBrandingBild('logoBanner', gross))).toBe('PAYLOAD_TOO_LARGE')
    expect(fehlerCode(() => pruefeBrandingBild('logoBanner', Buffer.alloc(0)))).toBe('NO_FILE')
  })

  it('requires square PNG icons of the exact size', () => {
    expect(pruefeBrandingBild('icon192', png(192, 192))).toBe('image/png')
    expect(pruefeBrandingBild('icon512', png(512, 512))).toBe('image/png')
    expect(fehlerCode(() => pruefeBrandingBild('icon192', png(512, 512)))).toBe('ICON_FORMAT')
    expect(fehlerCode(() => pruefeBrandingBild('icon512', png(512, 300)))).toBe('ICON_FORMAT')
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0])
    expect(fehlerCode(() => pruefeBrandingBild('icon192', jpeg))).toBe('ICON_FORMAT')
  })

  it('accepts any raster format for logos', () => {
    expect(pruefeBrandingBild('logoBanner', png(800, 200))).toBe('image/png')
    expect(pruefeBrandingBild('logoPdf', Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg')
  })
})
