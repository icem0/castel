// The role ids, rights and the default matrix exist twice: in the server
// module and in the PWA fallback. This test keeps both in step by reading the
// server file as text (the PWA build must not import server code).

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { berechtigungenFuer, PERMISSIONS, ROLLEN } from '../rollen'

const server = readFileSync(resolve(process.cwd(), 'server/src/domain/rollen.ts'), 'utf8')

function liste(muster: RegExp): string[] {
  const block = muster.exec(server)?.[1]
  if (block === undefined) throw new Error(`Block nicht gefunden: ${muster}`)
  return [...block.matchAll(/'([^']+)'/g)].map((m) => m[1]!)
}

describe('Rollen: PWA und Server stimmen überein', () => {
  it('kennt dieselben Rollen und Berechtigungen', () => {
    expect(liste(/KNOWN_ROLLEN[^=]*= \[([^\]]*)\]/)).toEqual([...ROLLEN])
    expect(liste(/KNOWN_PERMISSIONS[^=]*= \[([^\]]*)\]/).sort()).toEqual([...PERMISSIONS].sort())
  })

  it.each(ROLLEN.filter((r) => r !== 'admin'))('Standardrechte von %s sind gleich', (rolle) => {
    const rechte = liste(new RegExp(`id: '${rolle}',[\\s\\S]*?berechtigungen: \\[([^\\]]*)\\]`))
    expect(rechte.sort()).toEqual([...berechtigungenFuer([rolle])].sort())
  })
})
