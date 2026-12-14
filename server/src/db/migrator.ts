// Migration runner as a library. Used by the CLI (`migrate.ts`, container
// start) and by the backup restore, which lifts an older dump to the current
// schema right after loading it.
//
// ---------- Why a custom runner instead of drizzle-orm's `migrate()` ----------
//
// Drizzle only compares timestamps: a migration runs only if `created_at` of
// the last applied migration is lower than the journal's `when` value. The
// journal here uses historic pseudo timestamps (1700000000000 + index * 1000).
// As soon as an installation writes its bookkeeping with real timestamps
// (e.g. because a migration was applied by hand), all pseudo timestamps of the
// journal are "older" and the missing migrations would NEVER run.
//
// So this runner decides by the hash of the migration file:
//   * applied = the file's SHA-256 is in `drizzle.__drizzle_migrations`
//   * pending = every migration AFTER the last applied one (journal index)
// Both are independent of how the bookkeeping was written, and an old
// migration file edited afterwards does not run again.

import { createHash } from 'node:crypto'
import { access, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import postgres from 'postgres'
import { sql } from 'drizzle-orm'
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
// In the container (dist/db/migrator.js): ../migrations. In dev
// (src/db/migrator.ts): ./migrations (the folder sits next to this file).
const candidates = [
  resolve(__dirname, '..', 'migrations'),
  resolve(__dirname, 'migrations'),
  resolve(__dirname, '..', 'src', 'db', 'migrations'),
]

interface JournalEntry {
  idx: number
  when: number
  tag: string
}

interface Migration {
  idx: number
  tag: string
  /** SQL file split at `--> statement-breakpoint`. */
  statements: string[]
  /** SHA-256 of the file: the fingerprint in the bookkeeping table. */
  hash: string
}

export interface MigrationsErgebnis {
  /** Folder the migrations were read from. */
  ordner: string
  /** Number of migrations in the journal. */
  gesamt: number
  /** Tags of the migrations applied in this run, in order. */
  angewandt: string[]
}

/** A single migration failed; carries its tag for a readable message. */
export class MigrationFehler extends Error {
  readonly tag: string
  constructor(tag: string, cause: unknown) {
    const grund = cause instanceof Error ? cause.message : String(cause)
    super(`Migration ${tag} fehlgeschlagen: ${grund}`, { cause })
    this.name = 'MigrationFehler'
    this.tag = tag
  }
}

export interface MigrationsOptionen {
  /**
   * Only apply migrations up to this journal index. For tests that need a
   * database in the shape of an older version; production never sets it.
   */
  bisIdx?: number
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = PostgresJsDatabase<any>

async function findMigrationsFolder(): Promise<string> {
  for (const candidate of candidates) {
    try {
      await access(candidate)
      return candidate
    } catch {
      // not there, try the next one
    }
  }
  throw new Error(`Kein migrations/-Ordner gefunden. Erwartet in: ${candidates.join(', ')}`)
}

async function readMigrations(folder: string): Promise<Migration[]> {
  const journalRaw = await readFile(join(folder, 'meta', '_journal.json'), 'utf8')
  const journal = JSON.parse(journalRaw) as { entries: JournalEntry[] }
  const migrations: Migration[] = []
  for (const entry of [...journal.entries].sort((a, b) => a.idx - b.idx)) {
    const query = await readFile(join(folder, `${entry.tag}.sql`), 'utf8')
    migrations.push({
      idx: entry.idx,
      tag: entry.tag,
      statements: query.split('--> statement-breakpoint'),
      hash: createHash('sha256').update(query).digest('hex'),
    })
  }
  return migrations
}

/**
 * Creates the bookkeeping table (like the drizzle migrator) and returns the
 * hashes of the migrations applied so far.
 */
async function readAppliedHashes(db: Db): Promise<Set<string>> {
  await db.execute(sql`CREATE SCHEMA IF NOT EXISTS drizzle`)
  await db.execute(
    sql`CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (
      id SERIAL PRIMARY KEY,
      hash text NOT NULL,
      created_at bigint
    )`,
  )
  const rows = await db.execute<{ hash: string }>(
    sql`select hash from drizzle.__drizzle_migrations`,
  )
  return new Set(rows.map((r) => r.hash))
}

/**
 * Journal index of the last applied migration. Everything after it is
 * pending. `-1` if nothing was applied yet (fresh database).
 */
function letzterAngewandterIndex(migrations: Migration[], applied: Set<string>): number {
  let letzter = -1
  for (const m of migrations) {
    if (applied.has(m.hash) && m.idx > letzter) letzter = m.idx
  }
  return letzter
}

/**
 * Applies all pending migrations, each in its own transaction. Throws a
 * `MigrationFehler` naming the failing migration; the migrations before it
 * stay applied (they are idempotent, see AGENTS.md).
 */
export async function fuehreMigrationenAus(
  db: Db,
  log: (zeile: string) => void = () => {},
  opts?: MigrationsOptionen,
): Promise<MigrationsErgebnis> {
  const ordner = await findMigrationsFolder()
  const alle = await readMigrations(ordner)
  const bis = opts?.bisIdx
  const migrations = bis === undefined ? alle : alle.filter((m) => m.idx <= bis)
  const applied = await readAppliedHashes(db)
  const letzterIdx = letzterAngewandterIndex(migrations, applied)
  const pending = migrations.filter((m) => m.idx > letzterIdx)
  const angewandt: string[] = []

  if (pending.length === 0) {
    log(`Keine offenen Migrationen (Stand: ${migrations.length}).`)
    return { ordner, gesamt: migrations.length, angewandt }
  }

  log(
    `Migrationen werden ausgeführt aus ${ordner} ` +
      `(${pending.length} offen: ${pending.map((m) => m.tag).join(', ')}) …`,
  )
  for (const migration of pending) {
    try {
      await db.transaction(async (tx) => {
        for (const stmt of migration.statements) {
          await tx.execute(sql.raw(stmt))
        }
        await tx.execute(
          sql`insert into drizzle.__drizzle_migrations ("hash", "created_at") values (${migration.hash}, ${Date.now()})`,
        )
      })
    } catch (e) {
      throw new MigrationFehler(migration.tag, e)
    }
    angewandt.push(migration.tag)
    log(`  ${migration.tag} angewandt.`)
  }
  log('Fertig.')
  return { ordner, gesamt: migrations.length, angewandt }
}

/**
 * Runs the migrations against `databaseUrl` over a dedicated, short-lived
 * connection. Used by the restore, which may target a database other than
 * the app's pool (restore probe test) and must not depend on pool state.
 */
export async function migriereDatenbank(
  databaseUrl: string,
  log?: (zeile: string) => void,
  opts?: MigrationsOptionen,
): Promise<MigrationsErgebnis> {
  const client = postgres(databaseUrl, {
    max: 1,
    prepare: false,
    connect_timeout: 10,
    onnotice: () => {},
  })
  try {
    return await fuehreMigrationenAus(drizzle(client), log, opts)
  } finally {
    await client.end({ timeout: 5 })
  }
}
