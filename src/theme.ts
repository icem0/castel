// Theme application: mirrors the per-user setting onto the document root.
// The CSS in `style.css` keys off `data-theme`; `auto` deliberately leaves
// the attribute unset so the system preference applies.
//
// `applyErscheinung` layers the server-wide appearance (admin "Darstellung") (accent, background,
// gradient) on top: it writes the derived colour tokens as inline custom
// properties on <html>, so every component that reads tokens follows.

import type { Theme } from './stores/settings'
import {
  berechneTokens,
  type Erscheinung,
  type ErscheinungsTokens,
  type Ton,
} from './domain/erscheinung'
import {
  brandingBildUrl,
  brandingManifestUrl,
  type BrandingVersionen,
} from './services/branding/branding'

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

/**
 * Points favicon, apple-touch-icon and the web app manifest at the
 * server-wide app icon (admin "Darstellung"), or back to the built-in one.
 * An already installed app picks up a new icon only when it is reinstalled
 * or the browser refreshes the manifest — that is the platform's behaviour.
 */
export function applyBrandingIcons(versionen: BrandingVersionen, doc: Document = document): void {
  const icon192 = versionen.icon192 ? brandingBildUrl('icon192', versionen.icon192) : null
  const icon512 = versionen.icon512 ? brandingBildUrl('icon512', versionen.icon512) : null
  setzeLink(doc, 'icon', icon192 ?? STANDARD_ICON)
  setzeLink(doc, 'apple-touch-icon', icon512 ?? STANDARD_ICON)
  const manifest = doc.querySelector<HTMLLinkElement>('link[rel="manifest"]')
  if (manifest) {
    manifest.dataset.standard ??= manifest.getAttribute('href') ?? ''
    // A manifest's start_url/scope must share the app's origin, so the
    // server manifest is only used when the API is served from the same one.
    const serverManifest = brandingManifestUrl()
    const basis = globalThis.location?.href ?? 'http://localhost/'
    const gleicheHerkunft = new URL(serverManifest, basis).origin === new URL(basis).origin
    const ziel =
      (icon192 || icon512) && gleicheHerkunft ? serverManifest : manifest.dataset.standard
    if (manifest.getAttribute('href') !== ziel) manifest.setAttribute('href', ziel)
  }
}

const STANDARD_ICON = '/castel-logo.png'

function setzeLink(doc: Document, rel: string, href: string): void {
  const link = doc.querySelector<HTMLLinkElement>(`link[rel="${rel}"]`)
  if (link && link.getAttribute('href') !== href) link.setAttribute('href', href)
}
