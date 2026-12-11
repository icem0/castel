// Tests for GET /api/update/check.
//
// A failed check must never throw and must never drop the installed version:
// the admin has to see what is installed and why the comparison failed.
// The module is read-only: no route may start or request an update.

import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  checkLatestVersion,
  resetUpdateCache,
  updateCheckRoutes,
  type CheckDeps,
} from '../update-check.js'

type FetchCall = { url: string; headers: Record<string, string> }

/** Builds a fetch stub that answers the commit and compare endpoints. */
function fetchStub(opts: {
  latestSha: string
  aheadBy?: number
  commits?: Array<{ sha: string; message: string; date: string }>
  failWith?: string
  status?: number
  /** Workflow runs for the latest SHA (default: one successful image build). */
  runs?: Array<{ name: string; status: string; conclusion: string | null }>
  /** Open PRs (default: none). */
  prs?: Array<{ number: number; title: string; html_url: string; draft?: boolean }>
  /** Fail only the workflow-runs endpoint. */
  runsFail?: boolean
}): { impl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = []
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> })
    if (opts.failWith) throw new Error(opts.failWith)
    if (url.includes('/actions/runs')) {
      if (opts.runsFail)
        return { ok: false, status: 500, json: async () => ({}) } as unknown as Response
      const runs = opts.runs ?? [
        { name: 'build-and-push', status: 'completed', conclusion: 'success' },
      ]
      return {
        ok: true,
        status: 200,
        json: async () => ({ workflow_runs: runs }),
      } as unknown as Response
    }
    if (url.includes('/pulls?')) {
      return { ok: true, status: 200, json: async () => opts.prs ?? [] } as unknown as Response
    }
    const body = url.includes('/compare/')
      ? {
          ahead_by: opts.aheadBy ?? 0,
          commits: (opts.commits ?? []).map((c) => ({
            sha: c.sha,
            commit: { message: c.message, committer: { date: c.date } },
          })),
        }
      : {
          sha: opts.latestSha,
          commit: { message: 'HEAD-Commit\nDetails', committer: { date: '2026-01-02T03:04:05Z' } },
        }
    const status = opts.status ?? 200
    return { ok: status < 400, status, json: async () => body } as unknown as Response
  }) as unknown as typeof fetch
  return { impl, calls }
}

/**
 * Minimal app: requireAdmin is stubbed via the `x-test-role` header so the test
 * needs no database. 401 without header, 403 for non-admins.
 */
async function buildApp(deps: CheckDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: false })
  app.decorate('requireAdmin', async (req: FastifyRequest, reply: FastifyReply) => {
    const role = req.headers['x-test-role']
    if (!role) {
      void reply.code(401).send({ code: 'UNAUTHORIZED' })
      return
    }
    if (role !== 'admin') void reply.code(403).send({ code: 'FORBIDDEN' })
  })
  await updateCheckRoutes(app, deps)
  await app.ready()
  return app
}

describe('GET /api/update/check', () => {
  let app: FastifyInstance | null = null

  beforeEach(() => {
    resetUpdateCache()
  })
  afterEach(async () => {
    await app?.close()
    app = null
  })

  it('reports an update with commits when the installed SHA is older', async () => {
    const { impl, calls } = fetchStub({
      latestSha: 'neu123',
      aheadBy: 2,
      commits: [
        { sha: 'c1', message: 'feat: eins\nBody', date: '2026-01-02T00:00:00Z' },
        { sha: 'c2', message: 'fix: zwei', date: '2026-01-03T00:00:00Z' },
      ],
    })
    app = await buildApp({
      fetchImpl: impl,
      repo: 'icem0/castel',
      branch: 'main',
      current: 'alt456',
    })

    const res = await app.inject({
      method: 'GET',
      url: '/api/update/check',
      headers: { 'x-test-role': 'admin' },
    })

    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body).toMatchObject({
      current: 'alt456',
      latest: 'neu123',
      updateAvailable: true,
      commitsBehind: 2,
      commits: [
        { sha: 'c1', message: 'feat: eins', date: '2026-01-02T00:00:00Z' },
        { sha: 'c2', message: 'fix: zwei', date: '2026-01-03T00:00:00Z' },
      ],
    })
    expect(body.error).toBeUndefined()
    expect(typeof body.checkedAt).toBe('string')
    // The response carries no update-trigger details any more.
    expect(body.webhook).toBeUndefined()
    expect(calls.map((c) => c.url)).toEqual([
      'https://api.github.com/repos/icem0/castel/commits/main',
      'https://api.github.com/repos/icem0/castel/compare/alt456...neu123',
      'https://api.github.com/repos/icem0/castel/actions/runs?head_sha=neu123&event=push&per_page=20',
      'https://api.github.com/repos/icem0/castel/pulls?state=open&base=main&per_page=20',
    ])
    expect(body).toMatchObject({ imageReady: true, pendingPrs: [] })
  })

  it('reports no update and skips the compare call when already current', async () => {
    const { impl, calls } = fetchStub({ latestSha: 'gleich789' })
    app = await buildApp({ fetchImpl: impl, repo: 'icem0/castel', current: 'gleich789' })

    const res = await app.inject({
      method: 'GET',
      url: '/api/update/check',
      headers: { 'x-test-role': 'admin' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ updateAvailable: false, latest: 'gleich789', commits: [] })
    expect(calls.some((c) => c.url.includes('/compare/'))).toBe(false)
  })

  it('lists open PRs as not yet installable, without drafts', async () => {
    const { impl } = fetchStub({
      latestSha: 'gleich',
      prs: [
        {
          number: 4,
          title: 'feat(ui): Facelifting',
          html_url: 'https://github.com/icem0/castel/pull/4',
        },
        {
          number: 5,
          title: 'wip',
          html_url: 'https://github.com/icem0/castel/pull/5',
          draft: true,
        },
      ],
    })
    const res = await checkLatestVersion({
      fetchImpl: impl,
      repo: 'icem0/castel',
      current: 'gleich',
    })
    expect(res.updateAvailable).toBe(false)
    expect(res.pendingPrs).toEqual([
      { number: 4, title: 'feat(ui): Facelifting', url: 'https://github.com/icem0/castel/pull/4' },
    ])
  })

  it('reports imageReady false while the image build is still running', async () => {
    const { impl } = fetchStub({
      latestSha: 'neu',
      runs: [{ name: 'build-and-push', status: 'in_progress', conclusion: null }],
    })
    const res = await checkLatestVersion({ fetchImpl: impl, repo: 'icem0/castel', current: 'alt' })
    expect(res).toMatchObject({ updateAvailable: true, imageReady: false })
  })

  it('reports imageReady null when the run lookup fails, without failing the check', async () => {
    const { impl } = fetchStub({ latestSha: 'neu', runsFail: true })
    const res = await checkLatestVersion({ fetchImpl: impl, repo: 'icem0/castel', current: 'alt' })
    expect(res).toMatchObject({ updateAvailable: true, imageReady: null })
    expect(res.error).toBeUndefined()
  })

  it('shows the HEAD commit when the installed version is unknown', async () => {
    const { impl } = fetchStub({ latestSha: 'kopf1' })
    app = await buildApp({ fetchImpl: impl, repo: 'icem0/castel', current: null })

    const res = await app.inject({
      method: 'GET',
      url: '/api/update/check',
      headers: { 'x-test-role': 'admin' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({
      current: null,
      latest: 'kopf1',
      updateAvailable: null,
      commits: [{ sha: 'kopf1', message: 'HEAD-Commit', date: '2026-01-02T03:04:05Z' }],
    })
  })

  it('answers 200 with the installed version and an error when GitHub fails', async () => {
    const { impl } = fetchStub({ latestSha: 'x', status: 403 })
    app = await buildApp({ fetchImpl: impl, repo: 'icem0/castel', current: 'alt456' })

    const res = await app.inject({
      method: 'GET',
      url: '/api/update/check',
      headers: { 'x-test-role': 'admin' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({
      current: 'alt456',
      latest: null,
      updateAvailable: null,
      error: 'GitHub API: HTTP 403',
    })
  })

  it('sends the GitHub token only as Authorization header', async () => {
    const { impl, calls } = fetchStub({ latestSha: 'gleich' })
    app = await buildApp({
      fetchImpl: impl,
      repo: 'icem0/castel',
      current: 'gleich',
      token: 'ghp_test',
    })

    const res = await app.inject({
      method: 'GET',
      url: '/api/update/check',
      headers: { 'x-test-role': 'admin' },
    })

    expect(res.statusCode).toBe(200)
    expect(calls[0]?.headers.Authorization).toBe('Bearer ghp_test')
    expect(res.body).not.toContain('ghp_test')
  })

  it('rejects requests without login (401) and non-admins (403) before calling GitHub', async () => {
    const { impl, calls } = fetchStub({ latestSha: 'neu' })
    app = await buildApp({ fetchImpl: impl, repo: 'icem0/castel', current: 'alt' })

    const anon = await app.inject({ method: 'GET', url: '/api/update/check' })
    const user = await app.inject({
      method: 'GET',
      url: '/api/update/check',
      headers: { 'x-test-role': 'lager' },
    })

    expect(anon.statusCode).toBe(401)
    expect(user.statusCode).toBe(403)
    expect(calls).toHaveLength(0)
  })

  it('registers no update trigger routes', async () => {
    const { impl } = fetchStub({ latestSha: 'neu' })
    app = await buildApp({ fetchImpl: impl, repo: 'icem0/castel', current: 'alt' })
    const headers = { 'x-test-role': 'admin' }

    for (const url of [
      '/api/update/start',
      '/api/admin/update/request',
      '/api/admin/update/webhook',
    ]) {
      const res = await app.inject({ method: 'POST', url, headers })
      expect(res.statusCode, url).toBe(404)
    }
    const status = await app.inject({ method: 'GET', url: '/api/admin/update/status', headers })
    expect(status.statusCode).toBe(404)
  })
})

describe('checkLatestVersion', () => {
  beforeEach(() => {
    resetUpdateCache()
  })

  it('caches the GitHub answer for the same repo, branch and version', async () => {
    const { impl, calls } = fetchStub({ latestSha: 'gleich' })
    await checkLatestVersion({ fetchImpl: impl, repo: 'icem0/castel', current: 'gleich' })
    const first = calls.length
    await checkLatestVersion({ fetchImpl: impl, repo: 'icem0/castel', current: 'gleich' })
    expect(calls).toHaveLength(first)
  })

  it('reports a missing repo without calling GitHub', async () => {
    const { impl, calls } = fetchStub({ latestSha: 'x' })
    const res = await checkLatestVersion({ fetchImpl: impl, repo: '', current: 'alt' })
    expect(res.error).toBe('GITHUB_REPO nicht konfiguriert')
    expect(res.current).toBe('alt')
    expect(calls).toHaveLength(0)
  })
})
