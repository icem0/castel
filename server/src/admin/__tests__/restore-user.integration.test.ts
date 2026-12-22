// Integration test: the acting admin keeps the CURRENT credentials after a
// restore. The dump brings back the users table of the backup's point in
// time; without this, the admin would have to log in with the password they
// had back then.
//
// Requires DATABASE_URL pointing at a migrated test database.

import { afterAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { getDb } from '../../db/client.js'
import { users } from '../../db/schema.js'
import { stelleUserWiederHer, type BewahrterUser } from '../backup.js'

const HAT_DB = process.env['CASTEL_TEST_DB'] === '1' && Boolean(process.env['DATABASE_URL'])

const ID = 'restore-user-test-admin'

function aktuell(): BewahrterUser {
  return {
    id: ID,
    email: 'restore-admin@example.test',
    passwordHash: 'hash-aktuell',
    rolle: 'admin',
    rollen: ['admin'],
    aktiv: true,
    erstelltAm: new Date('2026-01-01T00:00:00Z'),
    letzterLoginAm: null,
    mustChangePassword: false,
    anzeigename: 'Admin',
    tokenVersion: 0,
  }
}

async function aufraeumen(): Promise<void> {
  await getDb().delete(users).where(eq(users.id, ID))
}

describe.skipIf(!HAT_DB)('Restore: ausfuehrender Admin (Integration, echte Postgres)', () => {
  afterAll(aufraeumen)

  it('ersetzt den alten Passwort-Hash aus dem Backup durch den aktuellen', async () => {
    await aufraeumen()
    // State as it comes out of an old dump: same id, old password, no admin.
    await getDb()
      .insert(users)
      .values({
        ...aktuell(),
        passwordHash: 'hash-aus-backup',
        rolle: 'user',
        rollen: ['user'],
        mustChangePassword: true,
      })

    expect(await stelleUserWiederHer(aktuell())).toBe(true)

    const row = (await getDb().select().from(users).where(eq(users.id, ID)))[0]
    expect(row?.passwordHash).toBe('hash-aktuell')
    expect(row?.rollen).toEqual(['admin'])
    expect(row?.rolle).toBe('admin')
    expect(row?.aktiv).toBe(true)
    expect(row?.mustChangePassword).toBe(false)
  })

  it('aendert nichts, wenn der Stand schon aktuell ist', async () => {
    expect(await stelleUserWiederHer(aktuell())).toBe(false)
  })

  it('legt den Admin an, wenn er im Backup fehlt', async () => {
    await aufraeumen()
    expect(await stelleUserWiederHer(aktuell())).toBe(true)
    const row = (await getDb().select().from(users).where(eq(users.id, ID)))[0]
    expect(row?.passwordHash).toBe('hash-aktuell')
  })
})
