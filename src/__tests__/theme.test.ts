import { afterEach, describe, expect, it } from 'vitest'
import { applyBrandingIcons, applyTheme } from '../theme'

describe('applyTheme', () => {
  afterEach(() => {
    document.documentElement.removeAttribute('data-theme')
  })

  it('sets data-theme for explicit schemes', () => {
    applyTheme('dark')
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')

    applyTheme('light')
    expect(document.documentElement.getAttribute('data-theme')).toBe('light')
  })

  it('removes data-theme for the system mode', () => {
    applyTheme('light')
    applyTheme('auto')
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false)
  })
})

describe('applyErscheinung', () => {
  afterEach(() => {
    document.documentElement.removeAttribute('style')
    document.documentElement.removeAttribute('data-verlauf')
  })

  it('writes accent tokens and the gradient layer, and removes them on reset', async () => {
    const { applyErscheinung } = await import('../theme')
    const { ERSCHEINUNG_DEFAULTS } = await import('../domain/erscheinung')
    const root = document.documentElement
    applyErscheinung(
      {
        akzent: '#14b8a6',
        hintergrund: null,
        verlauf: { aktiv: true, farbe: '#1e3a5f', winkel: 45, art: 'linear' },
      },
      'dark',
    )
    expect(root.style.getPropertyValue('--accent')).toBe('#14b8a6')
    expect(root.style.getPropertyValue('--page-bg')).toContain('linear-gradient(45deg')
    expect(root.hasAttribute('data-verlauf')).toBe(true)

    applyErscheinung(ERSCHEINUNG_DEFAULTS, 'dark')
    expect(root.style.getPropertyValue('--accent')).toBe('')
    expect(root.style.getPropertyValue('--page-bg')).toBe('')
    expect(root.hasAttribute('data-verlauf')).toBe(false)
  })
})

describe('applyBrandingIcons', () => {
  function kopf(): Document {
    const doc = document.implementation.createHTMLDocument('t')
    doc.head.innerHTML =
      '<link rel="icon" href="/castel-logo.png">' +
      '<link rel="apple-touch-icon" href="/castel-logo.png">' +
      '<link rel="manifest" href="/manifest.webmanifest">'
    return doc
  }
  const href = (doc: Document, rel: string) =>
    doc.querySelector(`link[rel="${rel}"]`)?.getAttribute('href')

  it('points favicon, touch icon and manifest at the uploaded icon', () => {
    const doc = kopf()
    applyBrandingIcons(
      { logoBanner: null, logoPdf: null, icon192: 'aaaaaaaa', icon512: 'bbbbbbbb' },
      doc,
    )
    expect(href(doc, 'icon')).toContain('/api/branding/bild/icon192?v=aaaaaaaa')
    expect(href(doc, 'apple-touch-icon')).toContain('/api/branding/bild/icon512?v=bbbbbbbb')
    expect(href(doc, 'manifest')).toContain('/api/branding/manifest.webmanifest')
  })

  it('falls back to the built-in icon and manifest', () => {
    const doc = kopf()
    applyBrandingIcons(
      { logoBanner: null, logoPdf: null, icon192: 'aaaaaaaa', icon512: 'bbbbbbbb' },
      doc,
    )
    applyBrandingIcons({ logoBanner: null, logoPdf: null, icon192: null, icon512: null }, doc)
    expect(href(doc, 'icon')).toBe('/castel-logo.png')
    expect(href(doc, 'apple-touch-icon')).toBe('/castel-logo.png')
    expect(href(doc, 'manifest')).toBe('/manifest.webmanifest')
  })
})
