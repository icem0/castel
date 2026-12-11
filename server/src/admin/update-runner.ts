// One-click update: the API side.
//
// The API never touches Docker. It only drops a request file into the volume
// it shares with the `updater` service (scripts/castel-updater.sh) and reads
// back the status the updater writes. The updater is the only container with
// the Docker socket; it has no network and no port.
//
// Endpoints (admin JWT only):
//   GET  /api/admin/update/status  -> updater online?, phase/step/log of the last run
//   POST /api/admin/update/start   -> writes request.json (cooldown, one run at a time,
//                                     audit_log entry)
//
// The request carries no command, image or tag: the updater runs a fixed
// sequence (pull + up -d for api/pwa). The only value read from the file is a
// sanitised run id.

import type { FastifyInstance, FastifyRequest } from 'fastify'
import { randomUUID } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { config } from '../config/config.js'
import { getDb } from '../db/client.js'
import { auditLog } from '../db/schema.js'

/** Heartbeat older than this = updater offline. */
const HEARTBEAT_MAX_AGE_SEC = 30
/** Minimum gap between two update requests. */
const START_COOLDOWN_MS = 2 * 60_000
/** A request nobody picked up for this long counts as stale. */
const REQUEST_STALE_MS = 2 * 60_000

export type RunPhase = 'requested' | 'running' | 'done' | 'failed'

export type RunState = {
  id: string | null
  phase: RunPhase
  ok: boolean | null
  step: string | null
  message: string | null
  startedAt: string | null
  finishedAt: string | null
  versionBefore: string | null
  versionAfter: string | null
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
  audit?: (entry: { benutzerId: string | null; runId: string }) => Promise<void>
}

let lastStartAt = 0

/** Resets the in-process cooldown (tests). */
export function resetUpdateRunner(): void {
  lastStartAt = 0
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
    phase,
    ok: typeof data.ok === 'boolean' ? data.ok : null,
    step: str(data.step),
    message: str(data.message),
    startedAt: str(data.startedAt),
    finishedAt: str(data.finishedAt),
    versionBefore: str(data.versionBefore),
    versionAfter: str(data.versionAfter),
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
        id,
        phase: 'requested',
        ok: null,
        step: null,
        message: null,
        startedAt: null,
        finishedAt: null,
        versionBefore: null,
        versionAfter: null,
        log: null,
      }
    }
  }

  return {
    online,
    lastSeen: hasBeat ? new Date(beatSec * 1000).toISOString() : null,
    state,
  }
}

async function defaultAudit(entry: { benutzerId: string | null; runId: string }): Promise<void> {
  await getDb()
    .insert(auditLog)
    .values({
      id: randomUUID(),
      aktion: 'update.start',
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

  app.post('/api/admin/update/start', { preHandler: app.requireAdmin }, async (req, reply) => {
    const status = await readUpdaterStatus(deps)
    if (!status.online) {
      return reply.code(409).send({
        code: 'UPDATER_OFFLINE',
        message:
          'Der Update-Dienst läuft nicht. Einmalig auf dem Server einrichten, siehe Anleitung.',
      })
    }
    if (status.state?.phase === 'requested' || status.state?.phase === 'running') {
      return reply.code(409).send({ code: 'UPDATE_LAEUFT', message: 'Ein Update läuft bereits.' })
    }
    const t = now()
    if (t - lastStartAt < START_COOLDOWN_MS) {
      const rest = Math.ceil((START_COOLDOWN_MS - (t - lastStartAt)) / 1000)
      return reply
        .code(429)
        .send({ code: 'UPDATE_COOLDOWN', message: `Bitte ${rest} s warten.` })
    }

    const runId = randomUUID()
    // Audit first: an update without a trace must not happen.
    await (deps.audit ?? defaultAudit)({ benutzerId: benutzerIdOf(req), runId })

    const body = JSON.stringify({ id: runId, requestedAt: new Date(t).toISOString() })
    const tmp = join(dir(), `request.json.${runId}.tmp`)
    await writeFile(tmp, body, { mode: 0o644 })
    await rename(tmp, join(dir(), 'request.json'))
    lastStartAt = t

    return reply.code(202).send({ requested: true, id: runId })
  })
}
