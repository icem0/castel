// Unit tests for the password policy.
//
// The policy is the single source of truth for the Setup-Form, the admin-created
// user, the one-time password an admin hands over and the change-password form.
// It replaced a bare `min(8)` schema, so the values pinned here as rejected are
// exactly the ones that used to be accepted.

import { describe, expect, it } from 'vitest'
import { MAX_PASSWORT_LAENGE, MIN_PASSWORT_LAENGE, pruefPasswortSteaengkeit } from '../passwort.js'

describe('pruefPasswortSteaengkeit', () => {
  it('rejects what the old min(8) schema used to accept', () => {
    expect(pruefPasswortSteaengkeit('Ab1!cDeF')).toMatch(/minimum 12/)
    expect(pruefPasswortSteaengkeit('K3sse!')).toMatch(/minimum 12/)
  })

  it('accepts a long enough password that carries entropy', () => {
    expect(pruefPasswortSteaengkeit('blue-purple-42')).toBeNull()
    expect(pruefPasswortSteaengkeit('Tr4nsparenter-K3sse!')).toBeNull()
  })

  it('applies the hard upper bound as well', () => {
    expect(pruefPasswortSteaengkeit('ab'.repeat(MAX_PASSWORT_LAENGE / 2))).toBeNull()
    expect(pruefPasswortSteaengkeit('ab'.repeat(MAX_PASSWORT_LAENGE / 2 + 1))).toMatch(/at most 128/)
  })

  it('states the minimum in the message so the UI can show it', () => {
    expect(pruefPasswortSteaengkeit('short')).toBe(
      `Passwort muss minimum ${MIN_PASSWORT_LAENGE} characters long`,
    )
  })

  it('rejects passwords based on a stem that is obvious in this system', () => {
    for (const weak of ['passwort1234', 'PASSWORD12345', 'admin1234567', 'lagerist1234', 'castel123456']) {
      expect(pruefPasswortSteaengkeit(weak)).toMatch(/./)
    }
    // A stem inside a longer, real word stays fine.
    expect(pruefPasswortSteaengkeit('admin-42-haus')).toBeNull()
  })

  it('rejects the blocklist case-insensitively', () => {
    expect(pruefPasswortSteaengkeit('welcome12345')).toMatch(/commonest/)
    expect(pruefPasswortSteaengkeit('Welcome12345')).toMatch(/commonest/)
    expect(pruefPasswortSteaengkeit('TestTestTest')).toMatch(/commonest/)
  })

  it('rejects the degenerate shapes that carry no entropy at all', () => {
    expect(pruefPasswortSteaengkeit('aaaaaaaaaaaa')).toMatch(/more than one character/)
    expect(pruefPasswortSteaengkeit('246810121416')).toMatch(/numbers only/)
  })

  it('rejects a password that swallows the own email', () => {
    expect(pruefPasswortSteaengkeit('mmax2024acme', 'mmax@acme.ch')).toMatch(/your own email/)
    // A short local part must not punish a coincidental substring.
    expect(pruefPasswortSteaengkeit('li2024acme-ch', 'li@acme.ch')).toBeNull()
  })
})
