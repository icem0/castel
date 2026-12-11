// Runs scripts/castel-updater.sh against a fake `docker` binary. Verifies the
// fixed sequence, the config-hash guard and that nothing from request.json
// besides a sanitised id is used.

import { spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../scripts/castel-updater.sh')

let root = ''

function fakeDocker(runningHash: string, secret = 's3cret'): string {
  return `#!/bin/sh
echo "docker $*" >> "${root}/calls"
case "$*" in
  *"--format json"*) printf '{\\n  "environment": {\\n    "DATABASE_URL": "postgres://db",\\n    "JWT_SECRET": "${secret}"\\n  }\\n}\\n' ;;
  *"com.docker.compose.project\\""*) echo castel ;;
  *"ps -q"*) echo cid123 ;;
  *"config --hash"*) echo "svc HASH1" ;;
  *"config-hash"*) echo ${runningHash} ;;
  *"Health"*) echo healthy ;;
  *"Config.Env"*) printf 'GIT_COMMIT=abc123\\nJWT_SECRET=s3cret\\nDATABASE_URL=postgres://db\\n' ;;
esac
exit 0
`
}

async function runOnce(runningHash: string, request: string, secret?: string): Promise<Record<string, unknown>> {
  await writeFile(join(root, 'bin', 'docker'), fakeDocker(runningHash, secret))
  await chmod(join(root, 'bin', 'docker'), 0o755)
  await writeFile(join(root, 'sig', 'request.json'), request)
  await new Promise<void>((done) => {
    const child = spawn('sh', [SCRIPT], {
      env: {
        PATH: `${join(root, 'bin')}:${process.env.PATH ?? ''}`,
        CASTEL_SIGNAL_DIR: join(root, 'sig'),
        CASTEL_PROJECT_DIR: join(root, 'proj'),
        CASTEL_UPDATE_POLL_SEC: '1',
      },
      stdio: 'ignore',
    })
    setTimeout(() => {
      child.kill('SIGTERM')
      done()
    }, 2500)
  })
  return JSON.parse(await readFile(join(root, 'sig', 'status.json'), 'utf8')) as Record<string, unknown>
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

  it('ignores an id that is not a plain token', async () => {
    const status = await runOnce('HASH1', JSON.stringify({ id: 'x; rm -rf /' }))
    expect(status.id).toBeNull()
    expect(status.phase).toBe('done')
  }, 10_000)
})
