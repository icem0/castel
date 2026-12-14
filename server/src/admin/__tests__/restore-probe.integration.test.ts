// Restore probe: a backup is only worth something if it restores.
//
// Builds a real backup ZIP of the test database (pg_dump -> baueBackupZip,
// the same path as the cron), plays it into a FRESH database with
// restoreAusZip (schema emptied + dump loaded in one transaction, then the
// migrations) and compares the row count of every table plus a marker row
// written just before the dump.
//
// Second part: a backup of an OLDER version (fewer tables) restored into a
// database on the current schema. That used to fail with "cannot drop
// constraint standorte_pkey ... other objects depend on it", because the newer
// tables' foreign keys are not in the old dump. Now the schema is emptied
// first and the migrations lift the old dump to the current version.
//
// Requires DATABASE_URL pointing at a migrated test database, a role that
// may create databases, and pg_dump/pg_restore on PATH (as in CI).

import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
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
const { migriereDatenbank } = await import('../../db/migrator.js')

const HAT_DB = process.env['CASTEL_TEST_DB'] === '1' && Boolean(process.env['DATABASE_URL'])

const PROBE_DB = 'castel_restore_probe'
const ALT_DB = 'castel_restore_alt'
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
    await admin.unsafe(`DROP DATABASE IF EXISTS ${ALT_DB} WITH (FORCE)`)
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
  /** Journal index of a migration tag (the shape of an older version). */
  async function journalIndex(tag: string): Promise<number> {
    const pfad = new URL('../../db/migrations/meta/_journal.json', import.meta.url)
    const journal = JSON.parse(await readFile(pfad, 'utf8')) as {
      entries: { idx: number; tag: string }[]
    }
    const e = journal.entries.find((x) => x.tag === tag)
    if (!e) throw new Error(`Migration ${tag} fehlt im Journal`)
    return e.idx
  }

  async function tabelleExistiert(url: string, name: string): Promise<boolean> {
    const sql = postgres(url, { max: 1, onnotice: () => {} })
    try {
      const [r] = await sql<{ da: boolean }[]>`SELECT to_regclass(${'public.' + name}) IS NOT NULL AS da`
      return r?.da ?? false
    } finally {
      await sql.end()
    }
  }

  /** Backup ZIP of a database in the shape of an older version (up to 0032). */
  async function altesBackup(): Promise<string> {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${ALT_DB} WITH (FORCE)`)
    await admin.unsafe(`CREATE DATABASE ${ALT_DB}`)
    const altUrl = urlMitDb(quelle, ALT_DB)
    await migriereDatenbank(altUrl, undefined, { bisIdx: await journalIndex('0032_inventur') })
    expect(await tabelleExistiert(altUrl, 'bestand')).toBe(false)

    tmp ??= await mkdtemp(join(tmpdir(), 'castel-probe-'))
    const zip = join(tmp, 'castel-backup-alt.zip')
    await baueBackupZip({
      out: createWriteStream(zip),
      pgDump: pgDumpStream(altUrl),
      forceAt: new Date().toISOString(),
      dbCounts: { buchungen: 0 },
      tool: 'test/restore-probe-alt',
    })
    return zip
  }

  /** Fresh target database on the CURRENT schema (all migrations). */
  async function aktuelleZielDb(): Promise<string> {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${PROBE_DB} WITH (FORCE)`)
    await admin.unsafe(`CREATE DATABASE ${PROBE_DB}`)
    const ziel = urlMitDb(quelle, PROBE_DB)
    await migriereDatenbank(ziel)
    expect(await tabelleExistiert(ziel, 'bestand')).toBe(true)
    return ziel
  }

  it('ein Backup einer aelteren Version wird eingespielt und auf das aktuelle Schema gehoben', async () => {
    const zip = await altesBackup()
    const ziel = await aktuelleZielDb()

    const ergebnis = await restoreAusZip(zip, ziel)

    expect(ergebnis.migrationenNachgezogen).toContain('0033_inventur_tabellen')
    expect(ergebnis.migrationenNachgezogen).toContain('0034_inventur_bestand')
    expect(await tabelleExistiert(ziel, 'bestand')).toBe(true)
    expect(await tabelleExistiert(ziel, 'inventur_positionen')).toBe(true)
    // A second run on the now current schema has nothing left to migrate.
    expect((await migriereDatenbank(ziel)).angewandt).toEqual([])
  }, 120_000)

  it('scheitern die Migrationen, bleibt der vorherige Stand erhalten', async () => {
    const zip = await altesBackup()
    const ziel = await aktuelleZielDb()
    const marker = postgres(ziel, { max: 1 })
    try {
      await marker`INSERT INTO einstellungen (key, user_id, value, geaendert_am)
        VALUES (${MARKER}, NULL, 'vorher', now())`
    } finally {
      await marker.end()
    }

    await expect(
      restoreAusZip(zip, ziel, {
        migriere: async () => {
          throw new Error('Migration 0033_test fehlgeschlagen: kaputt')
        },
      }),
    ).rejects.toThrow(/vorherige Datenbank-Stand wurde wiederhergestellt/)

    // The current schema and the marker row are back.
    expect(await tabelleExistiert(ziel, 'bestand')).toBe(true)
    const probe = postgres(ziel, { max: 1 })
    try {
      const [r] = await probe<{ value: string }[]>`
        SELECT value FROM einstellungen WHERE key = ${MARKER} AND user_id IS NULL`
      expect(r?.value).toBe('vorher')
    } finally {
      await probe.end()
    }
  }, 120_000)

  it('ein beschaedigter Dump laesst die Datenbank unveraendert', async () => {
    const ziel = await aktuelleZielDb()
    tmp ??= await mkdtemp(join(tmpdir(), 'castel-probe-'))
    const zip = join(tmp, 'castel-backup-kaputt.zip')
    // Valid header, truncated body: passes the pre-check, fails in pg_restore.
    await baueBackupZip({
      out: createWriteStream(zip),
      pgDump: {
        stream: (await import('node:stream')).Readable.from([Buffer.from('PGDMP\x01\x0e\x00kaputt')]),
        exit: Promise.resolve({ code: 0, signal: null, stderr: '' }),
        bytes: () => 16,
      },
      forceAt: new Date().toISOString(),
      dbCounts: { buchungen: 0 },
      tool: 'test/restore-probe-kaputt',
    })
    await expect(restoreAusZip(zip, ziel)).rejects.toThrow(/Datenbank ist unverändert/)
    expect(await tabelleExistiert(ziel, 'bestand')).toBe(true)
  }, 120_000)
})
