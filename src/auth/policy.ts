// Policy / Konstanten für Auth.
//
// Sicherheitsfragen aus dem alten Modul wurden entfernt. Passwort-Reset
// läuft jetzt serverseitig (Admin setzt neues Passwort).

/** Mindestlänge für Passwörter (muss mit Server-Schema übereinstimmen). */
// Raised from 8 to 12 (NIST 800-63B — length carries the
// entropy). MUST match `server/src/domain/passwort.ts` (MIN_PASSWORT_LAENGE),
// otherwise a client would send a password the server rejects.
export const MIN_PASSWORT_LAENGE = 12
export const MAX_PASSWORT_LAENGE = 128

/** JWT-Lebensdauer (in Sekunden) — muss zur Server-Konfig passen. */
export const JWT_LIFETIME_SECONDS = 12 * 60 * 60

const KLEINBUCHSTABEN = 'abcdefghijklmnopqrstuvwxyz'
const GROSSBUCHSTABEN = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
const ZIFFERN = '0123456789'
const SONDERZEICHEN = '!@#$%^&*()-_=+[]{}|;:,.<>?/~`'

// The client-side UX guard mirrors the cheap rules of the
// server policy (`server/src/domain/passwort.ts`) so a user gets immediate
// feedback instead of an API error after a roundtrip. The blocklist itself
// stays authoritative on the server — a second list here would drift.
const UBLICH_STEAM = ['password', 'passwort', 'admin', 'lagerist', 'castel']

/**
 * Client-side guard for the password forms. Returns a German reason when the
 * password is obviously weak, `null` when it looks fine. The server rechecks
 * everything and is the authority.
 */
export function pruefPasswortSteaengkeit(passwort: string, email = ''): string | null {
  if (passwort.length < MIN_PASSWORT_LAENGE) {
    return `Passwort muss minimum ${MIN_PASSWORT_LAENGE} characters long`
  }
  if (passwort.length > MAX_PASSWORT_LAENGE) {
    return `Passwort darf at most ${MAX_PASSWORT_LAENGE} characters`
  }
  const lower = passwort.toLowerCase()
  for (const stem of UBLICH_STEAM) {
    if (new RegExp(`^${stem}[0-9]*$`).test(lower)) {
      return `Passwort based on "${stem}" — please choose a Zufalibnen Combination`
    }
  }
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

const BUCHSTABEN_UND_ZIFFERN = KLEINBUCHSTABEN + GROSSBUCHSTABEN + ZIFFERN
const ZIFFERN_ODER_SONDER = ZIFFERN + SONDERZEICHEN

function zufallsIndex(obergrenzeExklusiv: number): number {
  const buffer = new Uint32Array(1)
  crypto.getRandomValues(buffer)
  return Math.floor((buffer[0]! / 0xffffffff) * obergrenzeExklusiv)
}

function zufallsZeichen(pool: string): string {
  return pool[zufallsIndex(pool.length)]!
}

/**
 * Generiert ein Einmalpasswort gemäß Passwortvorgaben:
 * mindestens MIN_PASSWORT_LAENGE Zeichen, davon mindestens eine Ziffer
 * oder ein Sonderzeichen.
 */
export function generiereEinmalpasswort(laenge = MIN_PASSWORT_LAENGE): string {
  if (laenge < MIN_PASSWORT_LAENGE) {
    laenge = MIN_PASSWORT_LAENGE
  }

  const zeichen: string[] = []
  // mindestens eine Ziffer oder ein Sonderzeichen garantieren
  zeichen.push(zufallsZeichen(ZIFFERN_ODER_SONDER))

  while (zeichen.length < laenge) {
    zeichen.push(zufallsZeichen(BUCHSTABEN_UND_ZIFFERN))
  }

  // Fisher-Yates mischen, damit das garantierte Zeichen nicht an Position 0 bleibt
  for (let i = zeichen.length - 1; i > 0; i--) {
    const j = zufallsIndex(i + 1)
    const tmp = zeichen[i]!
    zeichen[i] = zeichen[j]!
    zeichen[j] = tmp
  }

  return zeichen.join('')
}
