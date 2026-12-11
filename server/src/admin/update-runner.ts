// One-click update: the API side.
//
// The API never touches Docker. It only drops a request file into the volume
// it shares with the `updater` service (scripts/castel-updater.sh) and reads
// back the status the updater writes. The updater is the only container with
// the Docker socket; it has no network and no port.
//
// Endpoints (admin JWT only):
//   GET  /api/admin/update/status  -> updater online?, phase/step/log of the last run
//   POST /api/admin/update/start   -> database backup first, then request.json
//                                     (cooldown, one run at a time, audit_log entry)
//   POST /api/admin/update/rollback -> request.json with aktion "rollback": the
//                                     updater starts the images it kept from
//                                     before the last update
//
// The request carries no command, image or tag: the updater runs a fixed
// sequence (keep current images, pull + up -d for api/pwa, automatic rollback
// if the api does not get healthy). The values read from the file are a
// sanitised run id, the action (update/rollback) and the backup file name.
//
// The backup runs in the API (it has pg_dump and the volumes) before the
// request file exists, so a failed update can always go back to the data of
// just before. While it runs, the status reports step "backup".

import type { FastifyInstance, FastifyRequest } from 'fastify'
import { randomUUID } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { config } from '../config/config.js'
import { getDb } from '../db/client.js'
import { auditLog } from '../db/schema.js'
import { createWriteStream } from 'node:fs'
import { unlink } from 'node:fs/promises'
import {
  backupDateiPfad,
  baueBackupZip,
  ensureBackupDir,
  leseBuchungenCount,
  pgDumpStream,
} from './backup.js'

/** Heartbeat older than this = updater offline. */
const HEARTBEAT_MAX_AGE_SEC = 30
/** Minimum gap between two update requests. */
const START_COOLDOWN_MS = 2 * 60_000
/** A request nobody picked up for this long counts as stale. */
const REQUEST_STALE_MS = 2 * 60_000

export type RunPhase = 'requested' | 'running' | 'done' | 'failed'

export type UpdateAktion = 'update' | 'rollback'

export type RunState = {
  id: string | null
  aktion: UpdateAktion
  phase: RunPhase
  ok: boolean | null
  step: string | null
  message: string | null
  startedAt: string | null
  finishedAt: string | null
  versionBefore: string | null
  versionAfter: string | null
  /** Backup taken before this update (file in BACKUP_DIR), if any. */
  backup: string | null
  /** The updater went back to the previous images. */
  rolledBack: boolean
  /** Images of the previous version are kept: a rollback is possible. */
  previousAvailable: boolean
  log: string | null
}

export type UpdaterStatus = {
  /** The updater service wrote a heartbeat recently. */
  online: boolean
  /** ISO time of the last heartbeat (null = never). */
  lastSeen: string | null
  /** State of the current or last run (null = none yet). */
  state: RunState | null
}

export type RunnerDeps = {
  dir?: string
  now?: () => number
  audit?: (entry: {
    benutzerId: string | null
    runId: string
    aktion?: UpdateAktion
  }) => Promise<void>
  /** Writes the pre-update backup and returns its file name. */
  sicherung?: () => Promise<string>
}

let lastStartAt = 0
/** Pre-update backup in progress or failed (before request.json exists). */
let vorbereitung: RunState | null = null
let vorbereitungLaeuft: Promise<void> | null = null

/** Resets the in-process cooldown and backup state (tests). */
export function resetUpdateRunner(): void {
  lastStartAt = 0
  vorbereitung = null
  vorbereitungLaeuft = null
}

/** Resolves when a running pre-update backup has finished (tests). */
export async function warteAufVorbereitung(): Promise<void> {
  await vorbereitungLaeuft
}

function leererZustand(id: string | null, phase: RunPhase): RunState {
  return {
    id,
    aktion: 'update',
    phase,
    ok: null,
    step: null,
    message: null,
    startedAt: null,
    finishedAt: null,
    versionBefore: null,
    versionAfter: null,
    backup: null,
    rolledBack: false,
    previousAvailable: false,
    log: null,
  }
}

/**
 * Database backup right before an update: same ZIP as the nightly backup
 * (dump + photos + catalogues), without waiting for the clients' sync.
 */
async function defaultSicherung(): Promise<string> {
  await ensureBackupDir()
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const filename = `castel-backup-${stamp}.zip`
  const pfad = backupDateiPfad(filename)
  try {
    await baueBackupZip({
      out: createWriteStream(pfad),
      pgDump: pgDumpStream(config.DATABASE_URL),
      forceAt: new Date().toISOString(),
      dbCounts: { buchungen: await leseBuchungenCount() },
      tool: 'api/admin/update',
    })
  } catch (e) {
    await unlink(pfad).catch(() => {})
    throw e
  }
  return filename
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null
}

/** Parses status.json defensively: a broken file must never break the API. */
export function parseRunState(raw: string | null): RunState | null {
  if (!raw) return null
  let data: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    data = parsed as Record<string, unknown>
  } catch {
    return null
  }
  const phases: RunPhase[] = ['requested', 'running', 'done', 'failed']
  const phase = phases.includes(data.phase as RunPhase) ? (data.phase as RunPhase) : 'failed'
  return {
    id: str(data.id),
    aktion: data.aktion === 'rollback' ? 'rollback' : 'update',
    phase,
    ok: typeof data.ok === 'boolean' ? data.ok : null,
    step: str(data.step),
    message: str(data.message),
    startedAt: str(data.startedAt),
    finishedAt: str(data.finishedAt),
    versionBefore: str(data.versionBefore),
    versionAfter: str(data.versionAfter),
    backup: str(data.backup),
    rolledBack: data.rolledBack === true,
    previousAvailable: data.previousAvailable === true,
    log: str(data.log),
  }
}

/** Reads heartbeat, pending request and status from the signal volume. */
export async function readUpdaterStatus(deps: RunnerDeps = {}): Promise<UpdaterStatus> {
  const dir = deps.dir ?? config.UPDATE_SIGNAL_DIR
  const now = (deps.now ?? Date.now)()

  const beatRaw = await readText(join(dir, 'heartbeat'))
  const beatSec = beatRaw ? Number.parseInt(beatRaw.trim(), 10) : Number.NaN
  const hasBeat = Number.isFinite(beatSec)
  const online = hasBeat && now / 1000 - beatSec <= HEARTBEAT_MAX_AGE_SEC

  let state = parseRunState(await readText(join(dir, 'status.json')))

  // A request file that the updater has not picked up yet.
  const pending = await readText(join(dir, 'request.json'))
  if (pending) {
    let id: string | null = null
    let requestedAt = Number.NaN
    try {
      const data = JSON.parse(pending) as { id?: unknown; requestedAt?: unknown }
      id = str(data.id)
      requestedAt = Date.parse(str(data.requestedAt) ?? '')
    } catch {
      // Broken request file: treated as stale below.
    }
    const stale = !Number.isFinite(requestedAt) || now - requestedAt > REQUEST_STALE_MS
    // An online updater picks every request up; only an old one with the
    // updater down is ignored, so the admin is never locked out.
    if (online || !stale) {
      state = {
        ...leererZustand(id, 'requested'),
        // Keep what the last run knew about the kept images.
        previousAvailable: state?.previousAvailable ?? false,
      }
    }
  } else if (vorbereitung && vorbereitung.id !== state?.id) {
    // Backup before the update is running (or failed); request.json does
    // not exist yet.
    state = { ...vorbereitung, previousAvailable: state?.previousAvailable ?? false }
  }

  return {
    online,
    lastSeen: hasBeat ? new Date(beatSec * 1000).toISOString() : null,
    state,
  }
}

async function defaultAudit(entry: {
  benutzerId: string | null
  runId: string
  aktion?: UpdateAktion
}): Promise<void> {
  await getDb()
    .insert(auditLog)
    .values({
      id: randomUUID(),
      aktion: entry.aktion === 'rollback' ? 'update.rollback' : 'update.start',
      entitaet: 'einstellung',
      entitaetId: 'server.update',
      benutzerId: entry.benutzerId,
      daten: { runId: entry.runId, version: config.GIT_COMMIT },
      zeit: new Date(),
    })
}

function benutzerIdOf(req: FastifyRequest): string | null {
  return req.authUser?.sub ?? null
}

export async function updateRunnerRoutes(
  app: FastifyInstance,
  deps: RunnerDeps = {},
): Promise<void> {
  const dir = (): string => deps.dir ?? config.UPDATE_SIGNAL_DIR
  const now = (): number => (deps.now ?? Date.now)()

  app.get('/api/admin/update/status', { preHandler: app.requireAdmin }, async (_req, reply) => {
    return reply.send(await readUpdaterStatus(deps))
  })

  async function schreibeAnforderung(body: Record<string, string>): Promise<void> {
    const tmp = join(dir(), `request.json.${body.id}.tmp`)
    await writeFile(tmp, JSON.stringify(body), { mode: 0o644 })
    await rename(tmp, join(dir(), 'request.json'))
  }

  /** Shared guards of start and rollback; returns an error reply or null. */
  async function pruefeStart(): Promise<
    { code: number; body: { code: string; message: string } } | { status: UpdaterStatus }
  > {
    const status = await readUpdaterStatus(deps)
    if (!status.online) {
      return {
        code: 409,
        body: {
          code: 'UPDATER_OFFLINE',
          message:
            'Der Update-Dienst läuft nicht. Einmalig auf dem Server einrichten, siehe Anleitung.',
        },
      }
    }
    if (status.state?.phase === 'requested' || status.state?.phase === 'running') {
      return { code: 409, body: { code: 'UPDATE_LAEUFT', message: 'Ein Update läuft bereits.' } }
    }
    const t = now()
    if (t - lastStartAt < START_COOLDOWN_MS) {
      const rest = Math.ceil((START_COOLDOWN_MS - (t - lastStartAt)) / 1000)
      return { code: 429, body: { code: 'UPDATE_COOLDOWN', message: `Bitte ${rest} s warten.` } }
    }
    return { status }
  }

  app.post<{ Body: { ohneSicherung?: unknown } | undefined }>(
    '/api/admin/update/start',
    { preHandler: app.requireAdmin },
    async (req, reply) => {
      const geprueft = await pruefeStart()
      if ('code' in geprueft) return reply.code(geprueft.code).send(geprueft.body)

      const t = now()
      const runId = randomUUID()
      // Audit first: an update without a trace must not happen.
      await (deps.audit ?? defaultAudit)({ benutzerId: benutzerIdOf(req), runId })
      lastStartAt = t
      const requestedAt = new Date(t).toISOString()
      const ohneSicherung = req.body?.ohneSicherung === true

      if (ohneSicherung) {
        vorbereitung = null
        await schreibeAnforderung({ id: runId, requestedAt })
        return reply.code(202).send({ requested: true, id: runId })
      }

      // Backup first, in the background (it can take minutes; the proxy
      // would cut a waiting request). The status shows step "backup".
      vorbereitung = {
        ...leererZustand(runId, 'running'),
        step: 'backup',
        message: 'Datenbank wird vor dem Update gesichert',
        startedAt: requestedAt,
      }
      vorbereitungLaeuft = (async () => {
        try {
          const backup = await (deps.sicherung ?? defaultSicherung)()
          await schreibeAnforderung({ id: runId, requestedAt, backup })
          vorbereitung = null
        } catch (e) {
          const grund = e instanceof Error ? e.message : String(e)
          req.log?.error?.({ err: e }, '[update] Sicherung vor dem Update fehlgeschlagen')
          vorbereitung = {
            ...leererZustand(runId, 'failed'),
            ok: false,
            step: 'backup',
            message: `Die Sicherung vor dem Update ist fehlgeschlagen: ${grund}. Es wurde nichts geändert.`,
            startedAt: requestedAt,
            finishedAt: new Date(now()).toISOString(),
          }
          // A failed backup must not block a retry for two minutes.
          lastStartAt = 0
        }
      })()
      return reply.code(202).send({ requested: true, id: runId })
    },
  )

  app.post('/api/admin/update/rollback', { preHandler: app.requireAdmin }, async (req, reply) => {
    const geprueft = await pruefeStart()
    if ('code' in geprueft) return reply.code(geprueft.code).send(geprueft.body)
    if (!geprueft.status.state?.previousAvailable) {
      return reply.code(409).send({
        code: 'KEINE_VORHERIGE_VERSION',
        message: 'Es ist keine vorherige Version aufbewahrt.',
      })
    }
    const t = now()
    const runId = randomUUID()
    await (deps.audit ?? defaultAudit)({
      benutzerId: benutzerIdOf(req),
      runId,
      aktion: 'rollback',
    })
    lastStartAt = t
    vorbereitung = null
    await schreibeAnforderung({
      id: runId,
      requestedAt: new Date(t).toISOString(),
      aktion: 'rollback',
    })
    return reply.code(202).send({ requested: true, id: runId })
  })
}
