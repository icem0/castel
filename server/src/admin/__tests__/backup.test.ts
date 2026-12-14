// Tests fuer den Backup-/Restore-Pfad.
//
// Kern der Regression: Ein fehlgeschlagener pg_dump (typisch: Client- und
// Server-Version passen nicht zusammen) liefert einen 0-Byte-Dump. Frueher
// wurde daraus ein ZIP mit "Erfolg" gemeldet — der Restore brach dann mit
// "pg_restore: error: input file is too short" ab und wurde trotzdem als
// Erfolg quittiert.
//
// Getestet wird deshalb:
//   - baueBackupZip lehnt ab, wenn pg_dump fehlschlaegt oder 0 Bytes liefert.
//   - restoreAusZip lehnt leere/beschaedigte Dumps ab, BEVOR pg_restore laeuft.
//   - restoreAusZip wertet den pg_restore-Exit-Code aus (jeder != 0 = Fehler).
//   - restoreAusZip ersetzt die DB atomar (psql --single-transaction) und
//     springt auf die Sicherungskopie zurueck, wenn die Migrationen scheitern.
//   - listeBackups erkennt ZIPs mit leerem Dump (dumpOk: false).

import { describe, expect, it, vi, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'
import { createWriteStream, writeFileSync } from 'node:fs'
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import archiver from 'archiver'

const mocks = vi.hoisted(() => ({
  pgRestore: {
    code: 0 as number | null,
    stderr: '',
    // SQL written for `pg_restore -f <file>` (with the CVE-2025-8714 guard).
    sql: '\\restrict testkey\nSELECT 1;\n\\unrestrict testkey\n',
    calls: [] as string[][],
  },
  psql: {
    // Exit codes per call, in order; missing entries mean 0.
    codes: [] as (number | null)[],
    stderr: '',
    calls: [] as string[][],
  },
  pgDump: {
    code: 0 as number | null,
    stderr: '',
    calls: [] as string[][],
  },
  migriere: {
    fehler: null as Error | null,
    angewandt: [] as string[],
    calls: 0,
  },
  cp: {
    // null = echtes cp verwenden. Ein gesetzter Code simuliert einen
    // fehlschlagenden Dateikopier-Schritt (Restore: DB ersetzt, Fotos
    // kopieren fehlgeschlagen).
    code: null as number | null,
    stderr: '',
  },
}))

// pg_restore wird gemockt (im CI-Container gibt es evtl. kein pg_restore,
// und ein echter Restore wuerde die DB anfassen). 'unzip' laeuft echt —
// damit testen wir die ZIP-Erzeugung und das Entpacken realistisch.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const fakeChild = (code: number | null, stderr: string) => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: Readable
      stderr: Readable
    }
    const stdout = new Readable({ read() {} })
    const stderrStream = new Readable({ read() {} })
    child.stdout = stdout
    child.stderr = stderrStream
    setTimeout(() => {
      stdout.push(null)
      stderrStream.push(Buffer.from(stderr))
      stderrStream.push(null)
      setImmediate(() => child.emit('close', code))
    }, 0)
    return child
  }
  return {
    ...actual,
    spawn: (cmd: string, args: string[], opts?: unknown) => {
      if (cmd === 'pg_restore') {
        mocks.pgRestore.calls.push(args)
        const f = args.indexOf('-f')
        if (f >= 0 && mocks.pgRestore.code === 0) writeFileSync(args[f + 1] ?? '', mocks.pgRestore.sql)
        return fakeChild(mocks.pgRestore.code, mocks.pgRestore.stderr)
      }
      if (cmd === 'psql') {
        const code = mocks.psql.codes[mocks.psql.calls.length] ?? 0
        mocks.psql.calls.push(args)
        return fakeChild(code, code === 0 ? '' : mocks.psql.stderr)
      }
      if (cmd === 'pg_dump') {
        mocks.pgDump.calls.push(args)
        return fakeChild(mocks.pgDump.code, mocks.pgDump.stderr)
      }
      if (cmd === 'cp' && mocks.cp.code !== null) {
        return fakeChild(mocks.cp.code, mocks.cp.stderr)
      }
      return actual.spawn(cmd, args, opts as never)
    },
  }
})

// The migration runner needs a real DB; the restore only sees its result.
vi.mock('../../db/migrator.js', () => ({
  migriereDatenbank: async () => {
    mocks.migriere.calls++
    if (mocks.migriere.fehler) throw mocks.migriere.fehler
    return { ordner: 'test', gesamt: 0, angewandt: mocks.migriere.angewandt }
  },
}))

/** Resets every spawn/migration mock to "all succeeds". */
function resetMocks(): void {
  mocks.pgRestore.code = 0
  mocks.pgRestore.stderr = ''
  mocks.pgRestore.calls = []
  mocks.pgRestore.sql = '\\restrict testkey\nSELECT 1;\n\\unrestrict testkey\n'
  mocks.psql.codes = []
  mocks.psql.stderr = ''
  mocks.psql.calls = []
  mocks.pgDump.code = 0
  mocks.pgDump.stderr = ''
  mocks.pgDump.calls = []
  mocks.migriere.fehler = null
  mocks.migriere.angewandt = []
  mocks.migriere.calls = 0
  mocks.cp.code = null
  mocks.cp.stderr = ''
}

/**
 * FOTOS_DIR/DATANORM_DIR auf Temp-Verzeichnisse umbiegen — der Restore
 * ersetzt deren Inhalt, das darf nicht im echten Pfad passieren. Die Config
 * wird beim Import gelesen, also MUSS das vor dem Import von backup.js
 * geschehen.
 */
const tempRoot = await mkdtemp(join(tmpdir(), 'castel-backup-cfg-'))
const fotosDir = join(tempRoot, 'fotos')
const datanormDir = join(tempRoot, 'datanorm')
await mkdir(fotosDir, { recursive: true })
await mkdir(datanormDir, { recursive: true })
process.env['FOTOS_DIR'] = fotosDir
process.env['DATANORM_DIR'] = datanormDir
process.env['BACKUP_DIR'] = join(tempRoot, 'backups')

const {
  baueBackupZip,
  backupStamp,
  dumpGroesseImZip,
  leseManifestAusZip,
  listeBackups,
  pruefeZipSignatur,
  psqlFehler,
  restoreAusZip,
} = await import('../backup.js')
type PgDumpHandle = import('../backup.js').PgDumpHandle

const MANIFEST = JSON.stringify({
  schema: 'castel-backup-1',
  createdAt: '2026-10-22T14:07:04.258Z',
  forceAt: '2026-10-22T14:07:00.000Z',
  serverTime: '2026-10-22T14:07:04.258Z',
  dbCounts: { buchungen: 3 },
  fotoCount: 0,
  tool: 'test',
})

/** Fake-PgDump-Handle mit frei einstellbarem Exit-Code und Payload. */
function fakePgDump(data: Buffer, code: number | null, stderr = ''): PgDumpHandle {
  const stream = new Readable({
    read() {
      this.push(data)
      this.push(null)
    },
  })
  return {
    stream,
    exit: Promise.resolve({ code, signal: null, stderr }),
    bytes: () => data.length,
  }
}

/** Sammelt die ZIP-Bytes in einem Buffer. */
function sammleZip(): { writable: Writable; bytes: () => number } {
  const chunks: Buffer[] = []
  const writable = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk))
      cb()
    },
  })
  return { writable, bytes: () => chunks.reduce((n, c) => n + c.length, 0) }
}

/** Baut ein ZIP mit den angegebenen Eintraegen und liefert den Pfad. */
async function baueZip(dateien: Record<string, string | Buffer>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'castel-testzip-'))
  const zipPfad = join(dir, 'castel-backup-test.zip')
  const out = createWriteStream(zipPfad)
  const archive = archiver('zip')
  const fertig = new Promise<void>((resolve, reject) => {
    out.on('close', resolve)
    out.on('error', reject)
    archive.on('error', reject)
  })
  archive.pipe(out)
  for (const [name, inhalt] of Object.entries(dateien)) {
    archive.append(inhalt, { name })
  }
  await archive.finalize()
  await fertig
  return zipPfad
}

describe('baueBackupZip', () => {
  it('baut ein ZIP, wenn pg_dump Daten liefert', async () => {
    const payload = Buffer.from('PGDMP-dummy-dump')
    const { writable, bytes } = sammleZip()
    const result = await baueBackupZip({
      out: writable,
      pgDump: fakePgDump(payload, 0),
      forceAt: '2026-10-22T14:07:00.000Z',
      dbCounts: { buchungen: 3 },
      tool: 'test',
    })
    expect(result.dumpBytes).toBe(payload.length)
    expect(result.bytes).toBeGreaterThan(0)
    expect(bytes()).toBeGreaterThan(0)
    expect(result.manifest.schema).toBe('castel-backup-1')
  })

  it('lehnt ab, wenn pg_dump mit Fehler endet (Versionskonflikt o. ae.)', async () => {
    const { writable } = sammleZip()
    await expect(
      baueBackupZip({
        out: writable,
        pgDump: fakePgDump(
          Buffer.alloc(0),
          1,
          'pg_dump: error: server version: 16.4; pg_dump version: 15.13',
        ),
        forceAt: '2026-10-22T14:07:00.000Z',
        dbCounts: { buchungen: 3 },
        tool: 'test',
      }),
    ).rejects.toThrow(/pg_dump fehlgeschlagen \(exit 1\)/)
  })

  it('lehnt ab, wenn pg_dump 0 Bytes liefert (leerer Dump)', async () => {
    const { writable } = sammleZip()
    await expect(
      baueBackupZip({
        out: writable,
        pgDump: fakePgDump(Buffer.alloc(0), 0),
        forceAt: '2026-10-22T14:07:00.000Z',
        dbCounts: { buchungen: 3 },
        tool: 'test',
      }),
    ).rejects.toThrow(/0 Bytes/)
  })

  it('nimmt die DATANORM-Kataloge ins ZIP auf (datanorm/ + datanormCount im Manifest)', async () => {
    // Katalog im Ablageverzeichnis anlegen (Lieferanten-/Datumsunterordner).
    await mkdir(join(datanormDir, '2026-10-20', 'lieferant-x'), { recursive: true })
    await writeFile(join(datanormDir, '2026-10-20', 'lieferant-x', 'katalog.bin'), 'DATANORM')

    const payload = Buffer.from('PGDMP-dummy-dump')
    const { writable } = sammleZip()
    const result = await baueBackupZip({
      out: writable,
      pgDump: fakePgDump(payload, 0),
      forceAt: '2026-10-22T14:07:00.000Z',
      dbCounts: { buchungen: 3 },
      tool: 'test',
    })

    // Der Katalog muss im ZIP liegen — sonst zeigen die restaurierten
    // `datanorm_dateien`-Zeilen ins Leere.
    expect(result.manifest.datanormCount).toBe(1)

    // ... und wirklich im Archiv (nicht nur im Manifest).
    const zipPfad = await backupZipAufPlatte(fakePgDump(payload, 0))
    try {
      const listing = await zipListing(zipPfad)
      expect(listing).toContain('datanorm/')
      expect(listing).toContain('dump.pgdump')
      expect(listing).toContain('manifest.json')
    } finally {
      await rm(join(zipPfad, '..'), { recursive: true, force: true }).catch(() => {})
    }
  })
})

/** Baut ein echtes Backup-ZIP auf Platte und liefert den Pfad. */
async function backupZipAufPlatte(pgDump: PgDumpHandle): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'castel-backupzip-'))
  const zipPfad = join(dir, 'castel-backup-test.zip')
  const out = createWriteStream(zipPfad)
  await baueBackupZip({
    out,
    pgDump,
    forceAt: '2026-10-22T14:07:00.000Z',
    dbCounts: { buchungen: 0 },
    tool: 'test',
  })
  return zipPfad
}

/**
 * Inhalt des ZIPs als Text (`unzip -l`). BusyBox-unzip kennt kein `-Z1`,
 * darum wird die Listing-Ausgabe geparst statt die Eintragsnamen zu
 * extrahieren — die Assertionen prüfen auf Substrings.
 */
async function zipListing(pfad: string): Promise<string> {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const { stdout } = await promisify(execFile)('unzip', ['-l', pfad])
  return stdout
}

describe('restoreAusZip', () => {
  beforeEach(async () => {
    resetMocks()
    // Zielverzeichnisse leeren — der Restore ersetzt ihren Inhalt, und die
    // Tests teilen sich FOTOS_DIR/DATANORM_DIR.
    await rm(fotosDir, { recursive: true, force: true })
    await rm(datanormDir, { recursive: true, force: true })
    await mkdir(fotosDir, { recursive: true })
    await mkdir(datanormDir, { recursive: true })
  })

  it('lehnt ein Backup ohne dump.pgdump ab', async () => {
    const zip = await baueZip({ 'manifest.json': MANIFEST })
    await expect(restoreAusZip(zip, 'postgres://x/y')).rejects.toThrow(
      /dump\.pgdump fehlt im Backup/,
    )
  })

  it('lehnt einen leeren Dump ab (0 Bytes)', async () => {
    const zip = await baueZip({
      'manifest.json': MANIFEST,
      'dump.pgdump': Buffer.alloc(0),
    })
    await expect(restoreAusZip(zip, 'postgres://x/y')).rejects.toThrow(/leer \(0 Bytes\)/)
    // pg_restore darf bei einem leeren Dump nie laufen.
    expect(mocks.pgRestore.calls).toHaveLength(0)
  })

  it('lehnt einen Dump ohne PGDMP-Header ab', async () => {
    const zip = await baueZip({
      'manifest.json': MANIFEST,
      'dump.pgdump': Buffer.from('kein pgdump'),
    })
    await expect(restoreAusZip(zip, 'postgres://x/y')).rejects.toThrow(/PGDMP-Header/)
    expect(mocks.pgRestore.calls).toHaveLength(0)
  })

  it('lehnt ein Backup ohne manifest.json ab', async () => {
    const zip = await baueZip({ 'dump.pgdump': Buffer.from('PGDMP-test') })
    await expect(restoreAusZip(zip, 'postgres://x/y')).rejects.toThrow(/manifest\.json fehlt/)
  })

  it('lehnt ein unbekanntes Backup-Schema ab', async () => {
    const zip = await baueZip({
      'manifest.json': JSON.stringify({ schema: 'castel-backup-99' }),
      'dump.pgdump': Buffer.from('PGDMP-test'),
    })
    await expect(restoreAusZip(zip, 'postgres://x/y')).rejects.toThrow(/Unbekanntes Backup-Schema/)
  })

  it('meldet einen fehlgeschlagenen pg_restore als Fehler (Exit 1)', async () => {
    mocks.pgRestore.code = 1
    mocks.pgRestore.stderr = 'pg_restore: error: input file is too short (read 0, expected 5)'
    const zip = await baueZip({
      'manifest.json': MANIFEST,
      'dump.pgdump': Buffer.from('PGDMP-testdump'),
    })
    await expect(restoreAusZip(zip, 'postgres://x/y')).rejects.toThrow(
      /pg_restore fehlgeschlagen \(exit 1\)/,
    )
    await expect(restoreAusZip(zip, 'postgres://x/y')).rejects.toThrow(/input file is too short/)
  })

  it('meldet einen erfolgreichen Restore mit Dump-Groesse', async () => {
    const zip = await baueZip({
      'manifest.json': MANIFEST,
      'dump.pgdump': Buffer.from('PGDMP-testdump'),
    })
    const result = await restoreAusZip(zip, 'postgres://x/y')
    expect(result.dumpBytes).toBe(Buffer.byteLength('PGDMP-testdump'))
    expect(mocks.pgRestore.calls).toHaveLength(1)
  })

  it('ERSETZT Fotos und DATANORM-Kataloge (kein Merge mit Altbestand)', async () => {
    // Altbestand, der nach dem Restore nicht mehr existieren darf.
    await mkdir(join(fotosDir, 'artikel-alt'), { recursive: true })
    await writeFile(join(fotosDir, 'artikel-alt', 'alt.jpg'), 'ALT')
    await mkdir(join(datanormDir, '2026-01-01', 'alt'), { recursive: true })
    await writeFile(join(datanormDir, '2026-01-01', 'alt', 'katalog.bin'), 'ALT')

    const zip = await baueZip({
      'manifest.json': MANIFEST,
      'dump.pgdump': Buffer.from('PGDMP-testdump'),
      'fotos/artikel-neu/bild.jpg': 'NEU',
      'datanorm/2026-10-20/neu/katalog.bin': 'NEU',
    })

    const result = await restoreAusZip(zip, 'postgres://x/y')

    // Zaehler: je eine Datei im Backup.
    expect(result.fotoDateien).toBe(1)
    expect(result.datanormDateien).toBe(1)

    // Backup-Stand ist da ...
    expect(await readdir(fotosDir)).toEqual(['artikel-neu'])
    expect(await readdir(datanormDir)).toEqual(['2026-10-20'])
    // ... der Altbestand ist weg (Ersetzen statt Mergen). Sonst passten die
    // Dateien nicht mehr zu den restaurierten Tabellenzeilen.
    expect(await readdir(join(fotosDir, 'artikel-neu'))).toEqual(['bild.jpg'])
  })

  it('laesst das Ziel unberuehrt, wenn das Backup kein fotos/-Verzeichnis enthaelt (alte Backups)', async () => {
    await mkdir(join(fotosDir, 'artikel-alt'), { recursive: true })
    await writeFile(join(fotosDir, 'artikel-alt', 'alt.jpg'), 'ALT')

    const zip = await baueZip({
      'manifest.json': MANIFEST,
      'dump.pgdump': Buffer.from('PGDMP-testdump'),
    })
    const result = await restoreAusZip(zip, 'postgres://x/y')

    expect(result.fotoDateien).toBe(0)
    expect(await readdir(fotosDir)).toEqual(['artikel-alt'])
  })
})

describe('Restore-Härtung', () => {
  beforeEach(async () => {
    resetMocks()
    await rm(fotosDir, { recursive: true, force: true })
    await rm(datanormDir, { recursive: true, force: true })
    await mkdir(fotosDir, { recursive: true })
    await mkdir(datanormDir, { recursive: true })
  })

  it('meldet die Restore-Epoche auch dann, wenn der Foto-Kopier-Schritt fehlschlägt', async () => {
    // Regression: die DB ist nach pg_restore ersetzt. Bricht danach das
    // Kopieren der Fotos ab, muss die Epoche trotzdem geschrieben werden —
    // sonst bemerken die Clients die Ersetzung nie (Geister-Buchungen,
    // dauerhafte Divergenz).
    mocks.cp.code = 1
    mocks.cp.stderr = 'cp: cannot create regular file'
    const zip = await baueZip({
      'manifest.json': MANIFEST,
      'dump.pgdump': Buffer.from('PGDMP-testdump'),
      'fotos/artikel-neu/bild.jpg': 'NEU',
    })

    let epocheGeschrieben = false
    await expect(
      restoreAusZip(zip, 'postgres://x/y', {
        onDumpEingespielt: async () => {
          epocheGeschrieben = true
        },
      }),
    ).rejects.toThrow(/cp exit 1/)
    expect(epocheGeschrieben).toBe(true)
    expect(mocks.pgRestore.calls).toHaveLength(1)
  })

  it('lehnt ein Backup ab, das mit einer neueren Postgres-Version erstellt wurde', async () => {
    // pg_restore kann einen Dump einer aelteren Major-Version in einen
    // neueren Server einspielen, aber nicht umgekehrt. Ohne diese Pruefung
    // sieht der Admin nur "unsupported version" von pg_restore.
    const zip = await baueZip({
      'manifest.json': JSON.stringify({
        schema: 'castel-backup-1',
        createdAt: '2026-10-22T14:07:04.258Z',
        pgDumpMajor: 17,
      }),
      'dump.pgdump': Buffer.from('PGDMP-testdump'),
    })
    await expect(restoreAusZip(zip, 'postgres://x/y', { serverMajor: 16 })).rejects.toThrow(
      /Postgres 17.*Postgres 16/s,
    )
    // pg_restore darf bei inkompatibler Version nie laufen.
    expect(mocks.pgRestore.calls).toHaveLength(0)
  })

  it('spielt ein Backup einer aelteren Postgres-Version ein (vorwaerts kompatibel)', async () => {
    const zip = await baueZip({
      'manifest.json': JSON.stringify({
        schema: 'castel-backup-1',
        createdAt: '2026-10-22T14:07:04.258Z',
        pgDumpMajor: 15,
      }),
      'dump.pgdump': Buffer.from('PGDMP-testdump'),
    })
    const result = await restoreAusZip(zip, 'postgres://x/y', { serverMajor: 16 })
    expect(result.dumpBytes).toBe(Buffer.byteLength('PGDMP-testdump'))
    expect(mocks.pgRestore.calls).toHaveLength(1)
  })
})

describe('Restore: atomarer Austausch und Migrationen', () => {
  beforeEach(async () => {
    resetMocks()
    await rm(fotosDir, { recursive: true, force: true })
    await rm(datanormDir, { recursive: true, force: true })
    await mkdir(fotosDir, { recursive: true })
    await mkdir(datanormDir, { recursive: true })
  })

  const dumpZip = () =>
    baueZip({ 'manifest.json': MANIFEST, 'dump.pgdump': Buffer.from('PGDMP-testdump') })

  it('leert das Schema und spielt den Dump in EINER Transaktion ein, danach die Migrationen', async () => {
    // Regression: `pg_restore --clean` scheiterte an Fremdschluesseln neuerer
    // Tabellen, die im alten Dump fehlen (standorte_pkey).
    mocks.migriere.angewandt = ['0033_inventur_tabellen', '0034_inventur_bestand']
    const result = await restoreAusZip(await dumpZip(), 'postgres://x/y')

    expect(mocks.pgRestore.calls).toHaveLength(1)
    expect(mocks.pgRestore.calls[0]).not.toContain('--clean')
    expect(mocks.pgRestore.calls[0]).toContain('-f')
    expect(mocks.pgDump.calls).toHaveLength(1)
    expect(mocks.psql.calls).toHaveLength(1)
    expect(mocks.psql.calls[0]).toContain('--single-transaction')
    expect(mocks.psql.calls[0]).toContain('ON_ERROR_STOP=1')
    expect(mocks.migriere.calls).toBe(1)
    expect(result.migrationenNachgezogen).toEqual([
      '0033_inventur_tabellen',
      '0034_inventur_bestand',
    ])
  })

  it('meldet einen fehlgeschlagenen Austausch verstaendlich und laesst die DB unveraendert', async () => {
    mocks.psql.codes = [3]
    mocks.psql.stderr =
      'psql:/tmp/x/restore.sql:120: ERROR:  relation "foo" already exists\n'
    let epoche = false
    await expect(
      restoreAusZip(await dumpZip(), 'postgres://x/y', {
        onDumpEingespielt: async () => {
          epoche = true
        },
      }),
    ).rejects.toThrow(/relation "foo" already exists.*Datenbank ist unverändert/s)
    expect(mocks.migriere.calls).toBe(0)
    expect(epoche).toBe(false)
  })

  it('fuehrt kein SQL ohne \\restrict-Schutz aus (pg_restore zu alt)', async () => {
    mocks.pgRestore.sql = 'SELECT 1;\n'
    await expect(restoreAusZip(await dumpZip(), 'postgres://x/y')).rejects.toThrow(/zu alt/)
    expect(mocks.pgDump.calls).toHaveLength(0)
    expect(mocks.psql.calls).toHaveLength(0)
  })

  it('startet nicht, wenn die Sicherungskopie scheitert', async () => {
    mocks.pgDump.code = 1
    mocks.pgDump.stderr = 'pg_dump: error: connection refused'
    await expect(restoreAusZip(await dumpZip(), 'postgres://x/y')).rejects.toThrow(
      /Sicherungskopie.*Restore wurde nicht gestartet/s,
    )
    expect(mocks.psql.calls).toHaveLength(0)
  })

  it('springt auf die Sicherungskopie zurueck, wenn die Migrationen scheitern', async () => {
    mocks.migriere.fehler = new Error('Migration 0033_inventur_tabellen fehlgeschlagen: kaputt')
    let epoche = false
    await expect(
      restoreAusZip(await dumpZip(), 'postgres://x/y', {
        onDumpEingespielt: async () => {
          epoche = true
        },
      }),
    ).rejects.toThrow(/0033_inventur_tabellen.*vorherige Datenbank-Stand wurde wiederhergestellt/s)
    // Backup load + rollback load, the second one from the safety copy.
    expect(mocks.psql.calls).toHaveLength(2)
    expect(mocks.pgRestore.calls[1]?.at(-1)).toMatch(/vor-restore\.pgdump$/)
    // Nothing was replaced in the end: clients must not reset.
    expect(epoche).toBe(false)
  })

  it('meldet deutlich, wenn auch der Ruecksprung scheitert', async () => {
    mocks.migriere.fehler = new Error('Migration X fehlgeschlagen')
    mocks.psql.codes = [0, 3]
    mocks.psql.stderr = 'psql: ERROR:  disk full'
    await expect(restoreAusZip(await dumpZip(), 'postgres://x/y')).rejects.toThrow(
      /Auch das Zurücksetzen.*Sicherungskopie des vorherigen Stands liegt unter/s,
    )
  })

  it('psqlFehler zieht die Ursache aus der Ausgabe und erklaert Lock-Timeouts', () => {
    expect(
      psqlFehler(
        'psql:a.sql:3: NOTICE:  x\npsql:a.sql:4: ERROR:  cannot drop constraint p\nDETAIL:  constraint f depends on p\n',
      ),
    ).toBe('cannot drop constraint p (constraint f depends on p)')
    expect(psqlFehler('psql:a.sql:2: ERROR:  canceling statement due to lock timeout')).toMatch(
      /erneut versuchen/,
    )
    expect(psqlFehler('')).toBe('psql ohne Ausgabe')
  })
})

describe('Upload-Hilfen', () => {
  it('lehnt eine Datei ab, die kein ZIP ist', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'castel-testupload-'))
    try {
      const txt = join(dir, 'kein-zip.txt')
      await writeFile(txt, 'nur text')
      await expect(pruefeZipSignatur(txt)).rejects.toThrow(/kein ZIP-Archiv/)
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('akzeptiert ein ZIP', async () => {
    const zip = await baueZip({ 'manifest.json': MANIFEST })
    await expect(pruefeZipSignatur(zip)).resolves.toBeUndefined()
  })

  it('liest das Manifest direkt aus dem ZIP', async () => {
    const zip = await baueZip({ 'manifest.json': MANIFEST })
    const manifest = await leseManifestAusZip(zip)
    expect(manifest?.schema).toBe('castel-backup-1')
    expect(manifest?.createdAt).toBe('2026-10-22T14:07:04.258Z')
  })

  it('liefert null fuer ein ZIP ohne gueltiges Manifest', async () => {
    const zip = await baueZip({ 'irgendwas.txt': 'x' })
    expect(await leseManifestAusZip(zip)).toBeNull()
  })

  it('erzeugt einen Dateinamen-Stempel aus dem Erstellungsdatum', () => {
    expect(backupStamp('2026-10-22T14:07:04.258Z')).toBe('2026-10-22T14-07-04-258Z')
    // Ohne Datum (altes Backup ohne Manifest) wird die aktuelle Zeit genutzt.
    expect(backupStamp(null)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/)
  })
})

describe('Backup-Liste', () => {
  it('erkennt ZIPs mit leerem Dump (dumpOk: false)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'castel-testlist-'))
    try {
      const kaputt = await baueZip({
        'manifest.json': MANIFEST,
        'dump.pgdump': Buffer.alloc(0),
      })
      const ok = await baueZip({
        'manifest.json': MANIFEST,
        'dump.pgdump': Buffer.from('PGDMP-testdump'),
      })
      // Dateinamen muessen dem Muster castel-backup-*.zip entsprechen.
      const { rename } = await import('node:fs/promises')
      await rename(kaputt, join(dir, 'castel-backup-2026-10-22T14-07-04-258Z.zip'))
      await rename(ok, join(dir, 'castel-backup-2026-10-22T15-07-04-258Z.zip'))

      const files = await listeBackups(dir, { inspect: true })
      expect(files).toHaveLength(2)
      const mitLeeremDump = files.find((f) => f.name.includes('14-07-04'))
      const mitDump = files.find((f) => f.name.includes('15-07-04'))
      expect(mitLeeremDump?.dumpOk).toBe(false)
      expect(mitLeeremDump?.dumpBytes).toBe(0)
      expect(mitDump?.dumpOk).toBe(true)
      expect(mitDump?.dumpBytes).toBe(Buffer.byteLength('PGDMP-testdump'))
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('liefert die Dump-Groesse eines ZIPs', async () => {
    const zip = await baueZip({
      'manifest.json': MANIFEST,
      'dump.pgdump': Buffer.from('PGDMP-testdump'),
    })
    expect(await dumpGroesseImZip(zip)).toBe(Buffer.byteLength('PGDMP-testdump'))
  })
})
