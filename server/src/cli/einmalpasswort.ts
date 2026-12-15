// One-time password for the server-side password reset (CLI).
//
// Pure, so it can be tested without a database. Mirrors the PWA's
// `generiereEinmalpasswort`: an alphabet without look-alike characters, long
// enough for the password policy, and re-drawn until the policy accepts it.

import { randomInt } from 'node:crypto'
import { MIN_PASSWORT_LAENGE, pruefPasswortSteaengkeit } from '../domain/passwort.js'

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'

export function generiereEinmalpasswort(laenge = MIN_PASSWORT_LAENGE + 4): string {
  for (;;) {
    let pw = ''
    for (let i = 0; i < laenge; i++) pw += ALPHABET[randomInt(ALPHABET.length)]
    if (pruefPasswortSteaengkeit(pw) === null) return pw
  }
}
