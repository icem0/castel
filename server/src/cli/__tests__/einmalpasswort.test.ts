import { describe, expect, it } from 'vitest'
import { generiereEinmalpasswort } from '../einmalpasswort.js'
import { pruefPasswortSteaengkeit } from '../../domain/passwort.js'

describe('generiereEinmalpasswort (CLI-Reset)', () => {
  it('erfuellt die Passwort-Policy', () => {
    for (let i = 0; i < 50; i++) {
      const pw = generiereEinmalpasswort()
      expect(pruefPasswortSteaengkeit(pw)).toBeNull()
      expect(pw).toHaveLength(16)
    }
  })

  it('enthaelt keine verwechselbaren Zeichen', () => {
    for (let i = 0; i < 50; i++) {
      expect(generiereEinmalpasswort()).not.toMatch(/[0O1lI]/)
    }
  })
})
