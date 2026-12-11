// Tests for the one-click update (API side): the API only writes a request
// file into the signal volume and reads the updater's status back. It never
// talks to Docker.

import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import { mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  parseRunState,
  readUpdaterStatus,
  resetUpdateRunner,
  updateRunnerRoutes,
  warteAufVorbereitung,
  type RunnerDeps,
} from '../update-runner.js'

const NOW = Date.parse('2026-12-11T10:00:00Z')
const admin = { 'x-test-role': 'admin' }

let dir = ''
let clock = NOW
let audits: Array<{ benutzerId: string | null; runId: string; aktion?: string }> = []

async function beat(secondsAgo = 0): Promise<void> {
  await writeFile(join(dir, 'heartbeat'), `${Math.floor(clock / 1000) - secondsAgo}\n`)
}

async function buildApp(extra: Partial<RunnerDeps> = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: false })
  app.decorate('requireAdmin', async (req: FastifyRequest, reply: FastifyReply) => {
    const role = req.headers['x-test-role']
    if (!role) {
      void reply.code(401).send({ code: 'UNAUTHORIZED' })
      return
    }
    if (role !== 'admin') {
      void reply.code(403).send({ code: 'FORBIDDEN' })
      return
    }
    ;(req as { authUser?: { sub: string } }).authUser = { sub: 'admin-1' }
  })
  await updateRunnerRoutes(app, {
    dir,
    now: () => clock,
    audit: async (e) => {
      audits.push(e)
    },
    sicherung: async () => 'castel-backup-2026-12-11T10-00-00-000Z.zip',
    ...extra,
  })
  await app.ready()
  return app
}

describe('update runner routes', () => {
  let app: FastifyInstance | null = null

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'castel-update-'))
    clock = NOW
    audits = []
    resetUpdateRunner()
  })
  afterEach(async () => {
    await app?.close()
    app = null
    await rm(dir, { recursive: true, force: true })
  })

  it('rejects anonymous (401) and non-admin (403) calls without writing anything', async () => {
    await beat()
    app = await buildApp()
    expect((await app.inject({ method: 'POST', url: '/api/admin/update/start' })).statusCode).toBe(
      401,
    )
    const user = await app.inject({
      method: 'POST',
      url: '/api/admin/update/start',
      headers: { 'x-test-role': 'lager' },
    })
    expect(user.statusCode).toBe(403)
    expect((await app.inject({ method: 'GET', url: '/api/admin/update/status' })).statusCode).toBe(
      401,
    )
    expect(await readdir(dir)).toEqual(['heartbeat'])
    expect(audits).toHaveLength(0)
  })

  it('refuses to start when the updater is offline', async () => {
    await beat(120)
    app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/admin/update/start', headers: admin })
    await warteAufVorbereitung()
    expect(res.statusCode).toBe(409)
    expect(res.json().code).toBe('UPDATER_OFFLINE')
    expect(audits).toHaveLength(0)
  })

  it('backs up first, then writes a request with id, time and backup name, logs an audit entry', async () => {
    await beat()
    app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/admin/update/start', headers: admin })
    await warteAufVorbereitung()
    expect(res.statusCode).toBe(202)
    const { id } = res.json() as { id: string }

    const request = JSON.parse(await readFile(join(dir, 'request.json'), 'utf8'))
    expect(Object.keys(request).sort()).toEqual(['backup', 'id', 'requestedAt'])
    expect(request.backup).toBe('castel-backup-2026-12-11T10-00-00-000Z.zip')
    expect(request.id).toBe(id)
    expect(audits).toEqual([{ benutzerId: 'admin-1', runId: id }])

    const status = await app.inject({
      method: 'GET',
      url: '/api/admin/update/status',
      headers: admin,
    })
    expect(status.json()).toMatchObject({ online: true, state: { id, phase: 'requested' } })
  })

  it('reports step "backup" while the pre-update backup runs', async () => {
    await beat()
    let fertig: (name: string) => void = () => {}
    app = await buildApp({
      sicherung: () =>
        new Promise<string>((resolve) => {
          fertig = resolve
        }),
    })
    const res = await app.inject({ method: 'POST', url: '/api/admin/update/start', headers: admin })
    expect(res.statusCode).toBe(202)
    const waehrend = await app.inject({
      method: 'GET',
      url: '/api/admin/update/status',
      headers: admin,
    })
    expect(waehrend.json()).toMatchObject({ state: { phase: 'running', step: 'backup' } })
    expect(await readdir(dir)).not.toContain('request.json')
    // A second start while the backup runs is refused.
    const zweiter = await app.inject({
      method: 'POST',
      url: '/api/admin/update/start',
      headers: admin,
    })
    expect(zweiter.statusCode).toBe(409)
    fertig('castel-backup-2026-12-11T10-00-01-000Z.zip')
    await warteAufVorbereitung()
    expect(await readdir(dir)).toContain('request.json')
  })

  it('does not request the update when the backup fails, and allows a retry', async () => {
    await beat()
    app = await buildApp({
      sicherung: async () => {
        throw new Error('pg_dump: Verbindung abgelehnt')
      },
    })
    await app.inject({ method: 'POST', url: '/api/admin/update/start', headers: admin })
    await warteAufVorbereitung()
    expect(await readdir(dir)).not.toContain('request.json')
    const status = await app.inject({
      method: 'GET',
      url: '/api/admin/update/status',
      headers: admin,
    })
    expect(status.json()).toMatchObject({
      state: { phase: 'failed', ok: false, step: 'backup' },
    })
    expect(status.json().state.message).toContain('pg_dump: Verbindung abgelehnt')

    // Retry without backup (admin's explicit choice) goes straight through.
    const ohne = await app.inject({
      method: 'POST',
      url: '/api/admin/update/start',
      headers: admin,
      payload: { ohneSicherung: true },
    })
    expect(ohne.statusCode).toBe(202)
    const request = JSON.parse(await readFile(join(dir, 'request.json'), 'utf8'))
    expect(Object.keys(request).sort()).toEqual(['id', 'requestedAt'])
  })

  it('requests a rollback only when the updater kept the previous version', async () => {
    await beat()
    await writeFile(
      join(dir, 'status.json'),
      JSON.stringify({ id: 'u1', phase: 'done', ok: true, previousAvailable: false }),
    )
    app = await buildApp()
    const ohne = await app.inject({
      method: 'POST',
      url: '/api/admin/update/rollback',
      headers: admin,
    })
    expect(ohne.statusCode).toBe(409)
    expect(ohne.json().code).toBe('KEINE_VORHERIGE_VERSION')

    await writeFile(
      join(dir, 'status.json'),
      JSON.stringify({ id: 'u1', phase: 'done', ok: true, previousAvailable: true }),
    )
    const mit = await app.inject({
      method: 'POST',
      url: '/api/admin/update/rollback',
      headers: admin,
    })
    expect(mit.statusCode).toBe(202)
    const request = JSON.parse(await readFile(join(dir, 'request.json'), 'utf8'))
    expect(request).toMatchObject({ id: mit.json().id, aktion: 'rollback' })
    expect(audits.at(-1)).toMatchObject({ aktion: 'rollback' })
    const user = await app.inject({
      method: 'POST',
      url: '/api/admin/update/rollback',
      headers: { 'x-test-role': 'user' },
    })
    expect(user.statusCode).toBe(403)
  })

  it('allows only one run at a time', async () => {
    await beat()
    app = await buildApp()
    await app.inject({ method: 'POST', url: '/api/admin/update/start', headers: admin })
    await warteAufVorbereitung()
    const second = await app.inject({
      method: 'POST',
      url: '/api/admin/update/start',
      headers: admin,
    })
    expect(second.statusCode).toBe(409)
    expect(second.json().code).toBe('UPDATE_LAEUFT')
  })

  it('enforces a cooldown after a finished run', async () => {
    await beat()
    app = await buildApp()
    await app.inject({ method: 'POST', url: '/api/admin/update/start', headers: admin })
    await warteAufVorbereitung()
    // The updater picked the request up and finished.
    await rm(join(dir, 'request.json'))
    await writeFile(join(dir, 'status.json'), JSON.stringify({ phase: 'done', ok: true }))
    clock += 30_000
    await beat()
    const again = await app.inject({
      method: 'POST',
      url: '/api/admin/update/start',
      headers: admin,
    })
    await warteAufVorbereitung()
    expect(again.statusCode).toBe(429)
    clock += 3 * 60_000
    await beat()
    const later = await app.inject({
      method: 'POST',
      url: '/api/admin/update/start',
      headers: admin,
    })
    await warteAufVorbereitung()
    expect(later.statusCode).toBe(202)
  })

  it('does not start a second update while the updater reports "running"', async () => {
    await beat()
    await writeFile(
      join(dir, 'status.json'),
      JSON.stringify({ id: 'x', phase: 'running', step: 'pull' }),
    )
    app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/admin/update/start', headers: admin })
    await warteAufVorbereitung()
    expect(res.statusCode).toBe(409)
  })
})

describe('readUpdaterStatus', () => {
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'castel-update-'))
    clock = NOW
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('reports offline and no state for an empty or missing directory', async () => {
    expect(await readUpdaterStatus({ dir, now: () => clock })).toEqual({
      online: false,
      lastSeen: null,
      state: null,
    })
    expect(await readUpdaterStatus({ dir: join(dir, 'fehlt'), now: () => clock })).toMatchObject({
      online: false,
    })
  })

  it('ignores a stale request when the updater is down, so the admin is not locked out', async () => {
    await writeFile(
      join(dir, 'request.json'),
      JSON.stringify({ id: 'alt', requestedAt: new Date(NOW - 10 * 60_000).toISOString() }),
    )
    const status = await readUpdaterStatus({ dir, now: () => clock })
    expect(status.state).toBeNull()
  })

  it('passes the log tail and versions of a finished run through', async () => {
    await beat()
    await writeFile(
      join(dir, 'status.json'),
      JSON.stringify({
        id: 'r1',
        phase: 'done',
        ok: true,
        step: 'fertig',
        versionBefore: 'aaa',
        versionAfter: 'bbb',
        log: 'zeile 1\nzeile "2"\n',
      }),
    )
    const status = await readUpdaterStatus({ dir, now: () => clock })
    expect(status.online).toBe(true)
    expect(status.state).toMatchObject({
      phase: 'done',
      ok: true,
      versionBefore: 'aaa',
      versionAfter: 'bbb',
      log: 'zeile 1\nzeile "2"\n',
    })
  })
})

describe('parseRunState', () => {
  it('never throws on broken input', () => {
    expect(parseRunState('{kaputt')).toBeNull()
    expect(parseRunState('42')).toBeNull()
    expect(parseRunState(JSON.stringify({ phase: 'boom' }))?.phase).toBe('failed')
  })
})
