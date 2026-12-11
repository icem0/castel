// Age of the oldest open outbox entry.
//
// Changes that wait in the outbox for a long time are at risk: the browser
// may evict IndexedDB under storage pressure, the device may be reset or
// lost. A banner warns once the oldest open entry is older than the
// threshold, so the user goes online or checks the sync.

import type { OutboxEintrag } from '../db/types'

/** Warn when an open outbox entry is older than this many hours. */
export const OUTBOX_WARN_STUNDEN = 24

type OutboxZeit = Pick<OutboxEintrag, 'createdAt' | 'syncedAt' | 'quarantinedAt'>

/**
 * `createdAt` of the oldest entry that still waits for the server: not
 * synced and not quarantined (quarantined entries have their own banner).
 * `null` when nothing waits.
 */
export function aeltesterOffenerEintrag(eintraege: readonly OutboxZeit[]): string | null {
  let aeltester: string | null = null
  for (const e of eintraege) {
    if (e.syncedAt != null || e.quarantinedAt != null) continue
    if (aeltester === null || e.createdAt < aeltester) aeltester = e.createdAt
  }
  return aeltester
}

/** Whole hours since `seit`, or `null` when `seit` is missing or invalid. */
export function stundenSeit(seit: string | null, jetzt: Date): number | null {
  if (seit === null) return null
  const ms = jetzt.getTime() - new Date(seit).getTime()
  if (!Number.isFinite(ms)) return null
  return Math.max(0, Math.floor(ms / 3_600_000))
}

/** True when the oldest open entry is at least `schwelleStunden` old. */
export function outboxZuAlt(
  seit: string | null,
  jetzt: Date,
  schwelleStunden: number = OUTBOX_WARN_STUNDEN,
): boolean {
  const stunden = stundenSeit(seit, jetzt)
  return stunden !== null && stunden >= schwelleStunden
}
