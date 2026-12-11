// Pure rules for the backup status card (BackupView).
//
// A backup that only lives on the same server as the database does not
// survive a lost disk. The card therefore warns when no copy has left the
// server recently: either the offsite upload failed, or there is no
// offsite target and nobody downloaded a backup for a while.

export interface BackupZustand {
  cron: {
    letzterLauf: string | null
    letzterVersuch: { ok: boolean; filename?: string; fehler?: string } | null
  }
  extern:
    | { konfiguriert: false }
    | { konfiguriert: true; host: string; bucket: string; prefix: string; keep: number }
  externLetzter: { ok: boolean; at: string; key?: string; fehler?: string } | null
  letzterDownload: string | null
}

/** Days without a copy off the server before the card warns. */
export const DOWNLOAD_WARN_TAGE = 7

export type BackupWarnung =
  | { art: 'externFehler'; fehler: string; at: string }
  | { art: 'keinAusserHaus'; tage: number | null }

const TAG_MS = 24 * 60 * 60 * 1000

/** Whole days since `iso`, or null for a missing or invalid value. */
export function tageSeit(iso: string | null, now: Date): number | null {
  if (!iso) return null
  const t = new Date(iso).getTime()
  if (Number.isNaN(t)) return null
  return Math.max(0, Math.floor((now.getTime() - t) / TAG_MS))
}

export function backupWarnung(z: BackupZustand, now: Date = new Date()): BackupWarnung | null {
  if (z.extern.konfiguriert) {
    if (z.externLetzter && !z.externLetzter.ok) {
      return { art: 'externFehler', fehler: z.externLetzter.fehler ?? '?', at: z.externLetzter.at }
    }
    return null
  }
  const tage = tageSeit(z.letzterDownload, now)
  if (tage === null || tage >= DOWNLOAD_WARN_TAGE) return { art: 'keinAusserHaus', tage }
  return null
}
