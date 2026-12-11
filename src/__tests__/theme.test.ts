import { afterEach, describe, expect, it } from 'vitest'
import { applyTheme } from '../theme'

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
