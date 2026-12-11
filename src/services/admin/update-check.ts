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
