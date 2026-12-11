// Passwort-Policy.
//
// Pure and unit-testable, and the single source of truth for every place that
// takes a NEW password: the initial Setup, the user an admin creates, the
// one-time password of an admin reset and the change-password form. The PWA
// mirrors the rules client-side (`src/auth/policy.ts`), so a client never
// sends a value the server would reject — the same double guard the Inventur
// Stichtag follows.
//
// Model: NIST 800-63B. Length carries the entropy, complexity theatre
// (mandatory digits/symbols) does not - it only pushes users to
// `Passwort123!`. Enforced are a sane minimum, a hard maximum (argon2 itself
// is fine, but an unbounded string is a needless memory commitment), the
// passwords people actually use, and the degenerate shapes that have no
// entropy at all.

import { z } from 'zod'

export const MIN_PASSWORT_LAENGE = 12
export const MAX_PASSWORT_LAENGE = 128

// Forms users really type - lowercased. Deliberately short and honest: an
// exhaustive list punishes real passwords, and the length rule already does
// the bulk of the work. The stems below are covered separately, so this list
// only needs the ones that are NOT derived from them.
const BLOCKLIST = new Set([
  '123456789012',
  '1234567890123',
  '12345678901234',
  '123456789012345',
  '1234567890123456',
  '1234qwerqwer',
  'azertyuiop',
  'qazwsxedc',
  'qwertzuiop',
  'qwertyuiop',
  'abcdabcdabcd',
  'abcd1234abcd',
  'test1234test',
  'testtesttest',
  'welcome12345',
  'welcomewelcome',
  'superman1234',
  'starwars1234',
  'iloveyou1234',
  'hunter2hunter2',
  'letmeinletmein',
  'monkeymonkey',
  'trustno1trustno1',
])

// Words that carry no entropy in this system. A password may not be one of
// them plus a tail of digits (`passwort`, `passwort123`, `admin12345`).
const BLOCKLIST_STEMS = ['password', 'passwort', 'admin', 'lagerist', 'castel']

/**
 * Returns a human-readable German reason when the password is rejected,
 * `null` when it is accepted. `email` is optional: a password that swallows
 * the own email address (e.g. `max@acme.ch` -> `max2024acme`) has no entropy
 * either.
 */
export function pruefPasswortSteaengkeit(passwort: string, email?: string): string | null {
  if (passwort.length < MIN_PASSWORT_LAENGE) {
    return `Passwort muss minimum ${MIN_PASSWORT_LAENGE} characters long`
  }
  if (passwort.length > MAX_PASSWORT_LAENGE) {
    return `Passwort darf at most ${MAX_PASSWORT_LAENGE} Zeichen haben`
  }

  const lower = passwort.toLowerCase()

  if (BLOCKLIST.has(lower)) {
    return 'Passwort is one of the commonest Passwörtern — please choose a Zufalibnen Combination'
  }
  for (const stem of BLOCKLIST_STEMS) {
    if (new RegExp(`^${stem}[0-9]*$`).test(lower)) {
      return `Passwort based on "${stem}" — please choose a Zufalibnen Combination`
    }
  }

  // Degenerate shapes: one character only or numbers only.
  if (/^(.)\1*$/.test(passwort)) {
    return 'Passwort must consist of more than one character'
  }
  if (/^\d+$/.test(passwort)) {
    return 'Passwort must not consist of numbers only'
  }

  if (email) {
    const local = email.toLowerCase().split('@')[0] ?? ''
    if (local.length >= 4 && lower.includes(local)) {
      return 'Passwort must not contain your own email address'
    }
  }

  return null
}

/** Schema helper: the length window every password field shares. */
export const passwortLengthSchema = z
  .string()
  .min(MIN_PASSWORT_LAENGE, `Passwort muss minimum ${MIN_PASSWORT_LAENGE} characters long`)
  .max(MAX_PASSWORT_LAENGE, `Passwort darf at most ${MAX_PASSWORT_LAENGE} characters`)
