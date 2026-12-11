// Persistent storage for the local database.
//
// Without `navigator.storage.persist()` the browser treats IndexedDB as
// "best effort" and may evict it under storage pressure (Safari/iOS also
// after a period without use). For castel that would mean losing the outbox,
// i.e. changes that have not reached the server yet. The request is made once
// after login; Chromium grants it silently for installed PWAs and sites with
// engagement, Firefox may ask the user.

export type SpeicherStatus = 'dauerhaft' | 'fluechtig' | 'nichtUnterstuetzt'

export interface SpeicherInfo {
  status: SpeicherStatus
  /** Bytes used by this origin, if the browser reports it. */
  belegt: number | null
  /** Quota of this origin in bytes, if the browser reports it. */
  quota: number | null
}

function storageManager(): StorageManager | null {
  if (typeof navigator === 'undefined') return null
  const s = (navigator as Navigator & { storage?: StorageManager }).storage
  return s && typeof s.persisted === 'function' ? s : null
}

export async function leseSpeicherInfo(): Promise<SpeicherInfo> {
  const s = storageManager()
  if (!s) return { status: 'nichtUnterstuetzt', belegt: null, quota: null }
  let status: SpeicherStatus = 'fluechtig'
  try {
    status = (await s.persisted()) ? 'dauerhaft' : 'fluechtig'
  } catch {
    status = 'fluechtig'
  }
  let belegt: number | null = null
  let quota: number | null = null
  if (typeof s.estimate === 'function') {
    try {
      const e = await s.estimate()
      belegt = typeof e.usage === 'number' ? e.usage : null
      quota = typeof e.quota === 'number' ? e.quota : null
    } catch {
      // estimate() is informational only.
    }
  }
  return { status, belegt, quota }
}

/**
 * Asks the browser to keep the local database. Returns the resulting status;
 * never throws (an unsupported or refused request just stays `fluechtig`).
 */
export async function fordereDauerhaftenSpeicher(): Promise<SpeicherStatus> {
  const s = storageManager()
  if (!s || typeof s.persist !== 'function') return 'nichtUnterstuetzt'
  try {
    if (await s.persisted()) return 'dauerhaft'
    return (await s.persist()) ? 'dauerhaft' : 'fluechtig'
  } catch {
    return 'fluechtig'
  }
}

let angefordert = false

/** Requests persistence once per page load (called when the sync starts). */
export function fordereDauerhaftenSpeicherEinmal(): void {
  if (angefordert) return
  angefordert = true
  void fordereDauerhaftenSpeicher()
}

/** @internal for tests only. */
export function _resetPersistenzFuerTests(): void {
  angefordert = false
}
