// Restore probe: a backup is only worth something if it restores.
//
// Builds a real backup ZIP of the test database (pg_dump -> baueBackupZip,
// the same path as the cron), plays it into a FRESH database with
// restoreAusZip (pg_restore --clean --single-transaction) and compares the
// row count of every table plus a marker row written just before the dump.
//
// Requires DATABASE_URL pointing at a migrated test database, a role that
// may create databases, and pg_dump/pg_restore on PATH (as in CI).

import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import postgres from 'postgres'
import { afterAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'

// The restore replaces the contents of FOTOS_DIR/DATANORM_DIR. Point them at
// temp dirs BEFORE config is imported (the defaults under /var/lib/castel are
// not writable on CI runners and must never be touched by a test).
const cfgRoot = await mkdtemp(join(tmpdir(), 'castel-probe-cfg-'))
process.env['FOTOS_DIR'] = join(cfgRoot, 'fotos')
process.env['DATANORM_DIR'] = join(cfgRoot, 'datanorm')
await mkdir(process.env['FOTOS_DIR'], { recursive: true })
await mkdir(process.env['DATANORM_DIR'], { recursive: true })

const { getDb } = await import('../../db/client.js')
const { einstellungen } = await import('../../db/schema.js')
const { baueBackupZip, pgDumpStream, restoreAusZip } = await import('../backup.js')

const HAT_DB = process.env['CASTEL_TEST_DB'] === '1' && Boolean(process.env['DATABASE_URL'])

const PROBE_DB = 'castel_restore_probe'
const MARKER = 'test.restoreProbe'

function urlMitDb(url: string, db: string): string {
  const u = new URL(url)
  u.pathname = '/' + db
  return u.toString()
}

async function zeilenJeTabelle(url: string): Promise<Record<string, number>> {
  const sql = postgres(url, { max: 1, onnotice: () => {} })
  try {
    const tabellen = await sql<{ name: string }[]>`
      SELECT quote_ident(table_schema) || '.' || quote_ident(table_name) AS name
      FROM information_schema.tables
      WHERE table_type = 'BASE TABLE' AND table_schema IN ('public', 'drizzle')
      ORDER BY 1`
    const out: Record<string, number> = {}
    for (const { name } of tabellen) {
      const [r] = await sql.unsafe<{ n: string }[]>(`SELECT count(*)::text AS n FROM ${name}`)
      out[name] = Number(r?.n ?? 0)
    }
    return out
  } finally {
    await sql.end()
  }
}

describe.skipIf(!HAT_DB)('Restore-Probe (Integration, echte Postgres)', () => {
  const quelle = process.env['DATABASE_URL'] ?? ''
  const admin = postgres(urlMitDb(quelle, 'postgres'), { max: 1, onnotice: () => {} })
  let tmp: string | null = null

  afterAll(async () => {
    await getDb().delete(einstellungen).where(eq(einstellungen.key, MARKER))
    await admin.unsafe(`DROP DATABASE IF EXISTS ${PROBE_DB} WITH (FORCE)`)
    await admin.end()
    if (tmp) await rm(tmp, { recursive: true, force: true })
    await rm(cfgRoot, { recursive: true, force: true })
  })

  it('ein Backup laesst sich in eine frische Datenbank einspielen', async () => {
    const stempel = new Date().toISOString()
    await getDb()
      .insert(einstellungen)
      .values({ key: MARKER, userId: null, value: stempel, geaendertAm: new Date() })

    tmp = await mkdtemp(join(tmpdir(), 'castel-probe-'))
    const zip = join(tmp, 'castel-backup-probe.zip')
    const result = await baueBackupZip({
      out: createWriteStream(zip),
      pgDump: pgDumpStream(quelle),
      forceAt: stempel,
      dbCounts: { buchungen: 0 },
      tool: 'test/restore-probe',
    })
    expect(result.dumpBytes).toBeGreaterThan(0)
    const vorher = await zeilenJeTabelle(quelle)

    await admin.unsafe(`DROP DATABASE IF EXISTS ${PROBE_DB} WITH (FORCE)`)
    await admin.unsafe(`CREATE DATABASE ${PROBE_DB}`)
    const ziel = urlMitDb(quelle, PROBE_DB)
    const ergebnis = await restoreAusZip(zip, ziel)
    expect(ergebnis.dumpBytes).toBe(result.dumpBytes)

    const nachher = await zeilenJeTabelle(ziel)
    expect(Object.keys(nachher).length).toBeGreaterThan(10)
    expect(nachher).toEqual(vorher)

    const probe = postgres(ziel, { max: 1 })
    try {
      const [r] = await probe<{ value: string }[]>`
        SELECT value FROM einstellungen WHERE key = ${MARKER} AND user_id IS NULL`
      expect(r?.value).toBe(stempel)
    } finally {
      await probe.end()
    }
  }, 120_000)
})
