import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ICONS } from '../icons'

function vueDateien(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const pfad = join(dir, name)
    if (statSync(pfad).isDirectory()) return name === '__tests__' ? [] : vueDateien(pfad)
    return pfad.endsWith('.vue') ? [pfad] : []
  })
}

describe('icon set', () => {
  it('only uses stroke-friendly primitives (no fills, no inline styles)', () => {
    for (const [name, markup] of Object.entries(ICONS)) {
      expect(markup, name).not.toMatch(/fill=|style=|<script|on\w+=/i)
      expect(markup, name).toMatch(/^<(path|rect|circle|ellipse)\b/)
    }
  })

  it('every static icon name used in a component exists', () => {
    const src = join(__dirname, '..', '..')
    const fehlend: string[] = []
    for (const datei of vueDateien(src)) {
      const text = readFileSync(datei, 'utf8')
      for (const m of text.matchAll(/<AppIcon[^>]*\sname="([^"]+)"/g)) {
        if (!(m[1]! in ICONS)) fehlend.push(`${datei}: ${m[1]}`)
      }
      for (const m of text.matchAll(/\bicon: '([^']+)'/g)) {
        if (!(m[1]! in ICONS)) fehlend.push(`${datei}: ${m[1]}`)
      }
    }
    expect(fehlend).toEqual([])
  })
})
