// Silent session renewal via the refresh cookie.
//
// The JWT lives 12 h; the httpOnly refresh cookie lives for months and is
// renewed on every use (server: REFRESH_TOKEN_TAGE). This module trades the
// cookie for a fresh JWT so the user never has to type the password again
// while the device is in use.
//
// Concurrency: the server rotates the refresh token on every call, so two
// parallel refreshes with the same cookie would kill each other. Within one
// tab a single promise is shared; across tabs (several open windows of the
// PWA) the Web Locks API serialises the calls, and a tab that waited checks
// first whether another tab already stored a fresh JWT.

import { jwtLesen, jwtSchreiben } from './session'

/** ok = new JWT stored; ungueltig = server rejected the session; offline = try later. */
export type RefreshErgebnis = 'ok' | 'ungueltig' | 'offline'

const LOCK_NAME = 'castel.auth.refresh'

/** A JWT counts as fresh when it is valid for at least this long. */
export const FRISCH_MS = 60 * 60 * 1000

type TokenListener = (token: string) => void
let tokenListener: TokenListener | null = null

/** The auth store registers here to update its session after a renewal. */
export function setTokenListener(fn: TokenListener | null): void {
  tokenListener = fn
}

let laufend: Promise<RefreshErgebnis> | null = null

/** Expiry of a JWT (payload `exp`, not verified) or null. */
export function jwtAblauf(token: string | null): number | null {
  if (!token) return null
  const teil = token.split('.')[1]
  if (!teil) return null
  try {
    const padded = teil + '='.repeat((4 - (teil.length % 4)) % 4)
    const payload = JSON.parse(atob(padded.replace(/-/g, '+').replace(/_/g, '/'))) as {
      exp?: unknown
    }
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null
  } catch {
    return null
  }
}

/** true when the stored JWT is still valid for at least `mindestMs`. */
export function jwtIstFrisch(token: string | null, mindestMs = FRISCH_MS): boolean {
  const ablauf = jwtAblauf(token)
  return ablauf !== null && ablauf - Date.now() > mindestMs
}

/**
 * Trades the refresh cookie for a new JWT. `apiBase` is the API base URL
 * (empty string = same origin). Parallel calls share one request.
 */
export function erneuereToken(apiBase: string): Promise<RefreshErgebnis> {
  if (laufend) return laufend
  const vorher = jwtLesen()
  laufend = mitLock(() => {
    // Another tab renewed while we waited for the lock.
    const aktuell = jwtLesen()
    if (aktuell && aktuell !== vorher && jwtIstFrisch(aktuell)) {
      tokenListener?.(aktuell)
      return Promise.resolve<RefreshErgebnis>('ok')
    }
    return holeNeuesToken(apiBase)
  }).finally(() => {
    laufend = null
  })
  return laufend
}

async function mitLock(fn: () => Promise<RefreshErgebnis>): Promise<RefreshErgebnis> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks
  if (locks?.request) {
    try {
      return await locks.request(LOCK_NAME, fn)
    } catch {
      // Locks unavailable (e.g. sandboxed iframe) — fall through.
    }
  }
  return fn()
}

async function holeNeuesToken(apiBase: string): Promise<RefreshErgebnis> {
  let res: Response
  try {
    res = await fetch(`${apiBase}/api/auth/refresh`, {
      method: 'POST',
      headers: { Accept: 'application/json' },
      credentials: 'include',
    })
  } catch {
    return 'offline'
  }
  // 401 = no cookie, revoked, expired or user deactivated.
  if (res.status === 401) return 'ungueltig'
  if (!res.ok) return 'offline'
  const body = (await res.json().catch(() => null)) as { token?: unknown } | null
  if (!body || typeof body.token !== 'string' || body.token.length === 0) return 'offline'
  jwtSchreiben(body.token)
  tokenListener?.(body.token)
  return 'ok'
}

/** Test helper: forget a pending refresh. */
export function _resetRefreshForTests(): void {
  laufend = null
  tokenListener = null
}
