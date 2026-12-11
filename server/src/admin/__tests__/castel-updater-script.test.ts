// Runs scripts/castel-updater.sh against a fake `docker` binary. Verifies the
// fixed sequence, the config-hash guard and that nothing from request.json
// besides a sanitised id is used.

import { spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const SCRIPT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../scripts/castel-updater.sh',
)

let root = ''

// Fake docker: records every call. Images are kept as marker files under
// `<root>/tags` so `tag`, `image inspect` and `rmi` behave like the real CLI.
// `health`: 'ok' = always healthy, 'bad' = never, 'bad-until-restore' =
// unhealthy until the kept api image was tagged back (automatic rollback).
function fakeDocker(
  runningHash: string,
  secret = 's3cret',
  health: 'ok' | 'bad' | 'bad-until-restore' = 'ok',
): string {
  return `#!/bin/sh
echo "docker $*" >> "${root}/calls"
T="${root}/tags"
mkdir -p "$T"
key() { printf '%s' "$1" | tr '/:' '__'; }
case "$*" in
  *"--format json"*) printf '{\\n  "environment": {\\n    "DATABASE_URL": "postgres://db",\\n    "JWT_SECRET": "${secret}"\\n  }\\n}\\n' ;;
  *"com.docker.compose.project\\""*) echo castel ;;
  *"ps -q api"*) echo cid-api ;;
  *"ps -q pwa"*) echo cid-pwa ;;
  *"config --hash"*) echo "svc HASH1" ;;
  *"config-hash"*) echo ${runningHash} ;;
  *".Config.Image"*cid-api*) echo ghcr.io/icem0/castel-api:latest ;;
  *".Config.Image"*cid-pwa*) echo ghcr.io/icem0/castel-pwa:latest ;;
  *"{{ .Image }}"*) echo sha256:alt ;;
  "tag "*) : > "$T/$(key "$3")" ;;
  "image inspect "*) [ -f "$T/$(key "$3")" ] || exit 1 ;;
  "rmi "*) rm -f "$T/$(key "$2")" ;;
  *"Health"*)
    case "${health}" in
      bad) echo unhealthy ;;
      bad-until-restore)
        if grep -q "tag ghcr.io/icem0/castel-api:castel-vorher ghcr.io/icem0/castel-api:latest" "${root}/calls"; then
          echo healthy
        else
          echo unhealthy
        fi ;;
      *) echo healthy ;;
    esac ;;
  *"Config.Env"*) printf 'GIT_COMMIT=abc123\\nJWT_SECRET=s3cret\\nDATABASE_URL=postgres://db\\n' ;;
esac
exit 0
`
}

async function runOnce(
  runningHash: string,
  request: string,
  secret?: string,
  opts: { health?: 'ok' | 'bad' | 'bad-until-restore'; ms?: number } = {},
): Promise<Record<string, unknown>> {
  await writeFile(join(root, 'bin', 'docker'), fakeDocker(runningHash, secret, opts.health))
  await chmod(join(root, 'bin', 'docker'), 0o755)
  await writeFile(join(root, 'sig', 'request.json'), request)
  await new Promise<void>((done) => {
    const child = spawn('sh', [SCRIPT], {
      env: {
        PATH: `${join(root, 'bin')}:${process.env.PATH ?? ''}`,
        CASTEL_SIGNAL_DIR: join(root, 'sig'),
        CASTEL_PROJECT_DIR: join(root, 'proj'),
        CASTEL_UPDATE_POLL_SEC: '1',
        CASTEL_HEALTH_TIMEOUT_SEC: '3',
      },
      stdio: 'ignore',
    })
    setTimeout(() => {
      child.kill('SIGTERM')
      done()
    }, opts.ms ?? 2500)
  })
  return JSON.parse(await readFile(join(root, 'sig', 'status.json'), 'utf8')) as Record<
    string,
    unknown
  >
}

async function calls(): Promise<string> {
  return readFile(join(root, 'calls'), 'utf8')
}

describe('scripts/castel-updater.sh', () => {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'castel-updater-'))
    await mkdir(join(root, 'bin'))
    await mkdir(join(root, 'sig'))
    await mkdir(join(root, 'proj'))
    await writeFile(join(root, 'proj', 'docker-compose.yml'), 'services: {}\n')
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('pulls and restarts api and pwa, then reports done with versions', async () => {
    const status = await runOnce('HASH1', JSON.stringify({ id: 'run-1', requestedAt: 'x' }))
    expect(status).toMatchObject({ id: 'run-1', phase: 'done', ok: true, versionAfter: 'abc123' })
    const calls = await readFile(join(root, 'calls'), 'utf8')
    expect(calls).toContain('pull api pwa')
    expect(calls).toContain('up -d --no-deps api pwa')
    expect(calls).not.toMatch(/\bdb\b/)
  }, 10_000)

  it('accepts a different config hash when secret and database match', async () => {
    const status = await runOnce('ANDERS', JSON.stringify({ id: 'run-3' }))
    expect(status).toMatchObject({ id: 'run-3', phase: 'done', ok: true })
  }, 10_000)

  it('aborts before pulling when the compose config differs from the running containers', async () => {
    const status = await runOnce('ANDERS', JSON.stringify({ id: 'run-2' }), 'falsch')
    expect(status).toMatchObject({ id: 'run-2', phase: 'failed', ok: false, step: 'pruefen' })
    const calls = await readFile(join(root, 'calls'), 'utf8')
    expect(calls).not.toContain(' pull ')
    expect(calls).not.toContain('up -d')
  }, 10_000)

  it('keeps the running images as castel-vorher before pulling', async () => {
    const status = await runOnce('HASH1', JSON.stringify({ id: 'run-4' }))
    expect(status).toMatchObject({ phase: 'done', previousAvailable: true, rolledBack: false })
    const c = await calls()
    const tagApi = c.indexOf('tag sha256:alt ghcr.io/icem0/castel-api:castel-vorher')
    expect(tagApi).toBeGreaterThan(-1)
    expect(c).toContain('tag sha256:alt ghcr.io/icem0/castel-pwa:castel-vorher')
    expect(tagApi).toBeLessThan(c.indexOf('pull api pwa'))
  }, 10_000)

  it('rolls back automatically when the new api does not get healthy', async () => {
    const status = await runOnce('HASH1', JSON.stringify({ id: 'run-5' }), undefined, {
      health: 'bad-until-restore',
      ms: 6500,
    })
    expect(status).toMatchObject({
      id: 'run-5',
      phase: 'failed',
      ok: false,
      step: 'rollback',
      rolledBack: true,
    })
    expect(String(status.message)).toContain('vorherige Version läuft wieder')
    const c = await calls()
    expect(c).toContain(
      'tag ghcr.io/icem0/castel-api:castel-vorher ghcr.io/icem0/castel-api:latest',
    )
    expect(c).toContain(
      'tag ghcr.io/icem0/castel-pwa:castel-vorher ghcr.io/icem0/castel-pwa:latest',
    )
    // Nothing is pruned after a failed update.
    expect(c).not.toContain('image prune')
  }, 15_000)

  it('rolls back on request and drops the kept marker afterwards', async () => {
    await runOnce('HASH1', JSON.stringify({ id: 'run-6' }))
    const status = await runOnce('HASH1', JSON.stringify({ id: 'run-7', aktion: 'rollback' }))
    expect(status).toMatchObject({
      id: 'run-7',
      aktion: 'rollback',
      phase: 'done',
      ok: true,
      rolledBack: true,
      previousAvailable: false,
    })
    const c = await calls()
    expect(c).toContain('rmi ghcr.io/icem0/castel-api:castel-vorher')
  }, 10_000)

  it('refuses a rollback without kept images', async () => {
    const status = await runOnce('HASH1', JSON.stringify({ id: 'run-8', aktion: 'rollback' }))
    expect(status).toMatchObject({ phase: 'failed', step: 'pruefen' })
    expect(await calls()).not.toContain('up -d')
  }, 10_000)

  it('reports only a well-formed backup file name', async () => {
    const ok = await runOnce(
      'HASH1',
      JSON.stringify({ id: 'run-9', backup: 'castel-backup-2026-12-11T10-00-00-000Z.zip' }),
    )
    expect(ok.backup).toBe('castel-backup-2026-12-11T10-00-00-000Z.zip')
    const boese = await runOnce(
      'HASH1',
      JSON.stringify({ id: 'run-10', backup: '../../etc/passwd' }),
    )
    expect(boese.backup).toBeNull()
  }, 15_000)

  it('ignores an id that is not a plain token', async () => {
    const status = await runOnce('HASH1', JSON.stringify({ id: 'x; rm -rf /' }))
    expect(status.id).toBeNull()
    expect(status.phase).toBe('done')
  }, 10_000)
})
