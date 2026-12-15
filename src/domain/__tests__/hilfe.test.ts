import { describe, expect, it } from 'vitest'
import { HILFE_TEXTE, hilfeSchluessel } from '../hilfe'
import { router } from '../../router'
import deDE from '../../locales/de-DE'
import enUS from '../../locales/en-US'

function wert(messages: unknown, key: string): unknown {
  return key.split('.').reduce<unknown>((obj, teil) => {
    if (obj && typeof obj === 'object') return (obj as Record<string, unknown>)[teil]
    return undefined
  }, messages)
}

describe('central help mapping', () => {
  it('only maps existing route names', () => {
    const namen = new Set(router.getRoutes().map((r) => r.name))
    for (const name of Object.keys(HILFE_TEXTE)) {
      expect(namen.has(name), name).toBe(true)
    }
  })

  it('every help key has a text in German and English', () => {
    for (const [route, key] of Object.entries(HILFE_TEXTE)) {
      expect(typeof wert(deDE, key), `${route} de: ${key}`).toBe('string')
      expect(typeof wert(enUS, key), `${route} en: ${key}`).toBe('string')
    }
  })

  it('resolves known routes and ignores unknown ones', () => {
    expect(hilfeSchluessel('dashboard')).toBe('view.dashboard.be')
    expect(hilfeSchluessel('gibt-es-nicht')).toBeNull()
    expect(hilfeSchluessel(undefined)).toBeNull()
  })
})
