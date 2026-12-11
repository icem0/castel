import { apiFetch } from '../../auth/api'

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

export type UpdateCheck = {
  current: string | null
  latest: string | null
  updateAvailable: boolean | null
  commitsBehind: number | null
  commits: CommitInfo[]
  checkedAt: string
  /** CI image for `latest` is on GHCR (false = still building, null = unknown). */
  imageReady?: boolean | null
  /** Open PRs against main: not installable until merged. */
  pendingPrs?: PendingPr[]
  error?: string
}

/** The command that installs an update on the server (project folder). */
export const UPDATE_BEFEHL = 'docker compose pull && docker compose up -d'

/**
 * Prüft GitHub auf eine neuere Version als die installierte. Read-only: das
 * Update selbst läuft auf dem Server (scripts/update.sh), nicht aus der App.
 */
export async function checkUpdate(): Promise<UpdateCheck> {
  return await apiFetch<UpdateCheck>('/api/update/check')
}

export type RunPhase = 'requested' | 'running' | 'done' | 'failed'

export type RunState = {
  id: string | null
  /** "rollback" = back to the previous version (admin button). */
  aktion?: 'update' | 'rollback'
  phase: RunPhase
  ok: boolean | null
  step: string | null
  message: string | null
  startedAt: string | null
  finishedAt: string | null
  versionBefore: string | null
  versionAfter: string | null
  /** Backup file taken before the update (Backup & Restore list). */
  backup?: string | null
  /** The updater went back to the previous version after a failure. */
  rolledBack?: boolean
  /** The previous version is kept on the server: a rollback is possible. */
  previousAvailable?: boolean
  log: string | null
}

export type UpdaterStatus = {
  /** The updater service on the server is running. */
  online: boolean
  lastSeen: string | null
  state: RunState | null
}

/** Status of the updater service and of the last update run. */
export async function fetchUpdaterStatus(): Promise<UpdaterStatus> {
  return await apiFetch<UpdaterStatus>('/api/admin/update/status')
}

/**
 * Asks the updater service to install the latest images. The server backs
 * up the database first unless `ohneSicherung` is set.
 */
export async function startUpdate(
  opts: { ohneSicherung?: boolean } = {},
): Promise<{ requested: boolean; id: string }> {
  return await apiFetch<{ requested: boolean; id: string }>('/api/admin/update/start', {
    method: 'POST',
    body: JSON.stringify({ ohneSicherung: opts.ohneSicherung === true }),
  })
}

/** Asks the updater service to start the previous version again. */
export async function rollbackUpdate(): Promise<{ requested: boolean; id: string }> {
  return await apiFetch<{ requested: boolean; id: string }>('/api/admin/update/rollback', {
    method: 'POST',
  })
}
