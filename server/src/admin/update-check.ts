// Read-only update check.
//
// Endpoint:
//   GET /api/update/check (admin JWT) → installed vs. latest commit on GitHub
//
// The API never updates itself and accepts no update trigger. Updates run on
// the host (`git pull && docker compose pull && docker compose up -d`, or
// scripts/update.sh). This module only tells an admin whether a newer commit
// exists.

import type { FastifyInstance } from 'fastify'
import { config } from '../config/config.js'

const CHECK_CACHE_TTL_MS = 60_000

export type CommitInfo = {
  sha: string
  message: string
  date: string | null
}

export type PendingPr = {
  number: number
  title: string
  url: string
}

export type CheckResult = {
  current: string | null
  latest: string | null
  updateAvailable: boolean | null
  commitsBehind: number | null
  commits: CommitInfo[]
  checkedAt: string
  /**
   * Whether the CI image for `latest` has been published to GHCR:
   * true = build-and-push succeeded, false = still building or failed,
   * null = unknown (no run found, API error).
   */
  imageReady: boolean | null
  /**
   * Open pull requests against the tracked branch. Their changes are not
   * installable yet - they only become an update once merged.
   */
  pendingPrs: PendingPr[]
  /** Error message when the check failed (GitHub unreachable, rate limit, ...). */
  error?: string
}

export type CheckDeps = {
  fetchImpl?: typeof fetch
  repo?: string
  branch?: string
  token?: string
  current?: string | null
}

type CheckCache = {
  key: string
  data: CheckResult
  fetchedAt: number
}

let checkCache: CheckCache | null = null

/** Clears the check cache (tests / manual reload). */
export function resetUpdateCache(): void {
  checkCache = null
}

function githubHeaders(token: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  return headers
}

async function fetchJson(url: string, token: string, fetchImpl: typeof fetch): Promise<unknown> {
  const res = await fetchImpl(url, { headers: githubHeaders(token) })
  if (!res.ok) {
    throw new Error(`GitHub API: HTTP ${res.status}`)
  }
  return res.json()
}

function betreff(commit: unknown): string {
  const c = commit as { commit?: { message?: string } } | null
  const msg = c?.commit?.message ?? ''
  return msg.split('\n')[0] ?? ''
}

function datum(commit: unknown): string | null {
  const c = commit as { commit?: { committer?: { date?: string } } } | null
  return c?.commit?.committer?.date ?? null
}

const IMAGE_WORKFLOW = 'build-and-push'

/**
 * Looks up the push run of the image workflow for a commit. A commit on main
 * is only installable once CI has pushed its images to GHCR.
 */
async function resolveImageReady(
  repo: string,
  sha: string,
  token: string,
  fetchImpl: typeof fetch,
): Promise<boolean | null> {
  try {
    const data = (await fetchJson(
      `https://api.github.com/repos/${repo}/actions/runs?head_sha=${encodeURIComponent(sha)}&event=push&per_page=20`,
      token,
      fetchImpl,
    )) as { workflow_runs?: { name?: string; status?: string; conclusion?: string | null }[] }
    const runs = (data.workflow_runs ?? []).filter((r) => r.name === IMAGE_WORKFLOW)
    if (runs.length === 0) return null
    if (runs.some((r) => r.status === 'completed' && r.conclusion === 'success')) return true
    return false
  } catch {
    return null
  }
}

/** Open PRs against the branch. Errors yield an empty list (best effort). */
async function resolvePendingPrs(
  repo: string,
  branch: string,
  token: string,
  fetchImpl: typeof fetch,
): Promise<PendingPr[]> {
  try {
    const data = (await fetchJson(
      `https://api.github.com/repos/${repo}/pulls?state=open&base=${encodeURIComponent(branch)}&per_page=20`,
      token,
      fetchImpl,
    )) as { number?: number; title?: string; html_url?: string; draft?: boolean }[]
    if (!Array.isArray(data)) return []
    return data
      .filter((pr) => typeof pr.number === 'number' && pr.draft !== true)
      .map((pr) => ({
        number: pr.number as number,
        title: String(pr.title ?? ''),
        url: String(pr.html_url ?? ''),
      }))
  } catch {
    return []
  }
}

/**
 * Checks GitHub for a newer commit than the installed one. Never throws: a
 * failed check yields an `error` field so the installed version stays visible.
 */
export async function checkLatestVersion(deps: CheckDeps = {}): Promise<CheckResult> {
  const fetchImpl = deps.fetchImpl ?? fetch
  const repo = deps.repo ?? config.GITHUB_REPO
  const branch = deps.branch ?? config.GITHUB_BRANCH
  const token = deps.token ?? config.GITHUB_TOKEN
  const current =
    deps.current !== undefined
      ? deps.current
      : config.GIT_COMMIT === 'unknown'
        ? null
        : config.GIT_COMMIT
  const checkedAt = new Date().toISOString()

  if (!repo) {
    return {
      current,
      latest: null,
      updateAvailable: null,
      commitsBehind: null,
      commits: [],
      checkedAt,
      imageReady: null,
      pendingPrs: [],
      error: 'GITHUB_REPO nicht konfiguriert',
    }
  }

  const cacheKey = `${repo}@${branch}#${current ?? 'unknown'}`
  const now = Date.now()
  if (checkCache && checkCache.key === cacheKey && now - checkCache.fetchedAt < CHECK_CACHE_TTL_MS) {
    return checkCache.data
  }

  try {
    const latest = (await fetchJson(
      `https://api.github.com/repos/${repo}/commits/${branch}`,
      token,
      fetchImpl,
    )) as { sha?: string }
    const latestSha = latest.sha
    if (!latestSha) {
      throw new Error('GitHub API: keine Commit-SHA in der Antwort')
    }

    let updateAvailable: boolean | null = null
    let commitsBehind: number | null = null
    const commits: CommitInfo[] = []

    if (current) {
      updateAvailable = latestSha !== current
      if (updateAvailable) {
        try {
          const compare = (await fetchJson(
            `https://api.github.com/repos/${repo}/compare/${current}...${latestSha}`,
            token,
            fetchImpl,
          )) as { ahead_by?: number; commits?: unknown[] }
          commitsBehind = typeof compare.ahead_by === 'number' ? compare.ahead_by : null
          for (const c of compare.commits ?? []) {
            commits.push({ sha: (c as { sha: string }).sha, message: betreff(c), date: datum(c) })
          }
        } catch {
          // Compare failed - still report the update, commits stay empty.
        }
      }
    } else {
      // No installed version known - show only the HEAD commit.
      commits.push({ sha: latestSha, message: betreff(latest), date: datum(latest) })
    }

    const [imageReady, pendingPrs] = await Promise.all([
      resolveImageReady(repo, latestSha, token, fetchImpl),
      resolvePendingPrs(repo, branch, token, fetchImpl),
    ])

    const result: CheckResult = {
      current,
      latest: latestSha,
      updateAvailable,
      commitsBehind,
      commits,
      checkedAt,
      imageReady,
      pendingPrs,
    }
    checkCache = { key: cacheKey, data: result, fetchedAt: now }
    return result
  } catch (error) {
    return {
      current,
      latest: null,
      updateAvailable: null,
      commitsBehind: null,
      commits: [],
      checkedAt,
      imageReady: null,
      pendingPrs: [],
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

export async function updateCheckRoutes(
  app: FastifyInstance,
  deps: CheckDeps = {},
): Promise<void> {
  // ---------- GET /api/update/check ----------
  // Admin-only. Always 200 with a complete result: the installed version stays
  // visible and a failed comparison is reported in the `error` field.
  app.get('/api/update/check', { preHandler: app.requireAdmin }, async (_req, reply) => {
    const result = await checkLatestVersion(deps)
    return reply.send(result)
  })
}
