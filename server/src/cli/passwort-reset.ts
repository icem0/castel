// Password reset on the server, for when nobody can log in any more (e.g.
// the only admin forgot the password, or a restore brought back an old one).
//
// Runs inside the API container, which already has DATABASE_URL and
// JWT_SECRET:
//
//   docker compose exec api node dist/cli/passwort-reset.js admin@example.com
//
// With `--admin` the account also gets the admin role, for when no active
// admin is left.
//
// Sets a random one-time password, re-activates the account, forces a
// password change at the next login and ends all sessions and API keys of
// that user. Prints the one-time password once on stdout; it is never stored.
// Access to this command means shell access to the host, which already
// implies full control over the database.

import { randomUUID } from 'node:crypto'
import argon2 from 'argon2'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { getDb, closeDb } from '../db/client.js'
import { apiKeys, auditLog, refreshTokens, users } from '../db/schema.js'
import { generiereEinmalpasswort } from './einmalpasswort.js'

async function main(): Promise<number> {
  const argumente = process.argv.slice(2)
  const alsAdmin = argumente.includes('--admin')
  const email = argumente.find((a) => !a.startsWith('--'))?.trim()
  if (!email) {
    console.error('Aufruf: node dist/cli/passwort-reset.js <E-Mail-Adresse> [--admin]')
    return 2
  }

  const db = getDb()
  const treffer = await db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(sql`lower(${users.email}) = lower(${email})`)
    .limit(1)
  const user = treffer[0]
  if (!user) {
    const alle = await db.select({ email: users.email, aktiv: users.aktiv }).from(users)
    console.error(`Kein Benutzer mit der E-Mail-Adresse ${email} gefunden.`)
    if (alle.length > 0) {
      console.error('Vorhandene Benutzer:')
      for (const u of alle) console.error(`  ${u.email}${u.aktiv ? '' : ' (deaktiviert)'}`)
    }
    return 1
  }

  const passwort = generiereEinmalpasswort()
  const passwordHash = await argon2.hash(passwort, { type: argon2.argon2id })
  const jetzt = new Date()

  await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({
        passwordHash,
        aktiv: true,
        mustChangePassword: true,
        tokenVersion: sql`${users.tokenVersion} + 1`,
        ...(alsAdmin ? { rolle: 'admin' as const, rollen: ['admin'] } : {}),
      })
      .where(eq(users.id, user.id))
    await tx
      .update(apiKeys)
      .set({ revokedAt: jetzt })
      .where(and(eq(apiKeys.userId, user.id), isNull(apiKeys.revokedAt)))
    await tx
      .update(refreshTokens)
      .set({ revokedAt: jetzt })
      .where(and(eq(refreshTokens.userId, user.id), isNull(refreshTokens.revokedAt)))
    await tx.insert(auditLog).values({
      id: randomUUID(),
      aktion: 'user.passwort_reset_cli',
      entitaet: 'user',
      entitaetId: user.id,
      benutzerId: null,
      daten: alsAdmin ? { admin: true } : {},
      zeit: jetzt,
    })
  })

  console.log(`Passwort für ${user.email} zurückgesetzt.`)
  if (alsAdmin) console.log('Das Konto hat jetzt die Rolle Admin.')
  console.log(`Einmalpasswort: ${passwort}`)
  console.log('Nach der Anmeldung muss ein neues Passwort gesetzt werden.')
  return 0
}

main()
  .then(async (code) => {
    await closeDb()
    process.exit(code)
  })
  .catch(async (err: unknown) => {
    console.error('Passwort-Reset fehlgeschlagen:', err)
    await closeDb().catch(() => undefined)
    process.exit(1)
  })
