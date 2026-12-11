// Theme application: mirrors the per-user setting onto the document root.
// The CSS in `style.css` keys off `data-theme`; `auto` deliberately leaves
// the attribute unset so the system preference applies.
//
// `applyErscheinung` layers the user's appearance (accent, background,
// gradient) on top: it writes the derived colour tokens as inline custom
// properties on <html>, so every component that reads tokens follows.

import type { Theme } from './stores/settings'
import {
  berechneTokens,
  type Erscheinung,
  type ErscheinungsTokens,
  type Ton,
} from './domain/erscheinung'

export function applyTheme(theme: Theme, root: HTMLElement = document.documentElement): void {
  if (theme === 'auto') {
    root.removeAttribute('data-theme')
    return
  }
  root.setAttribute('data-theme', theme)
}

/** Resolves `auto` against the system preference. */
export function effektiverTon(theme: Theme): Ton {
  if (theme !== 'auto') return theme
  const mm = typeof window !== 'undefined' ? window.matchMedia : undefined
  return mm?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
}

// Every property `applyErscheinung` may set; removed again when unused so a
// reset falls back to the stylesheet.
const GESETZTE_VARS = [
  '--bg-app',
  '--bg-card',
  '--bg-input',
  '--bg-header',
  '--border',
  '--border-strong',
  '--text',
  '--text-muted',
  '--text-strong',
  '--shadow-card',
  '--shadow-pop',
  '--success',
  '--danger',
  '--warning',
  '--info',
  'color-scheme',
  '--accent',
  '--accent-text',
  '--accent-hover',
  '--accent-bg',
  '--accent-border',
  '--on-accent',
  '--page-bg',
]

export function applyErscheinung(
  erscheinung: Erscheinung,
  theme: Theme,
  root: HTMLElement = document.documentElement,
): ErscheinungsTokens {
  const tokens = berechneTokens(erscheinung, effektiverTon(theme))
  for (const name of GESETZTE_VARS) {
    if (!(name in tokens.vars) && name !== '--page-bg') root.style.removeProperty(name)
  }
  for (const [name, wert] of Object.entries(tokens.vars)) root.style.setProperty(name, wert)

  if (tokens.seitenHintergrund) {
    root.style.setProperty('--page-bg', tokens.seitenHintergrund)
    root.setAttribute('data-verlauf', '')
  } else {
    root.style.removeProperty('--page-bg')
    root.removeAttribute('data-verlauf')
  }
  // The browser chrome (address bar, Android status bar) follows the page.
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (meta) {
    meta.dataset.standard ??= meta.content
    meta.content = erscheinung.hintergrund ?? meta.dataset.standard
  }
  return tokens
}
