// Silent session renewal: an expired JWT is traded for a new one with the
// refresh cookie, the failed request is repeated once, parallel callers share
// one refresh, and only a refused renewal reaches the 401 handler.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiFetch, setGlobalToken, setOn401Handler } from '../api'
import {
  _resetRefreshForTests,
  erneuereToken,
  jwtAblauf,
  jwtIstFrisch,
  setTokenListener,
} from '../refresh'
import { jwtLesen, jwtSchreiben } from '../session'

function jwtMitAblauf(sekundenAbJetzt: number, marker = 'x'): string {
  const b64 = (o: unknown) =>
    btoa(JSON.stringify(o)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')
  const exp = Math.floor(Date.now() / 1000) + sekundenAbJetzt
  return `${b64({ alg: 'HS256' })}.${b64({ sub: 'u1', exp, marker })}.sig`
}

function antwort(status: number, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: '',
    headers: {
      get: (n: string) => (n.toLowerCase() === 'content-type' ? 'application/json' : null),
    },
    json: async () => body ?? {},
  } as unknown as Response
}

describe('Token-Erneuerung', () => {
  beforeEach(() => {
    localStorage.clear()
    _resetRefreshForTests()
    setOn401Handler(null)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    setGlobalToken(null)
  })

  it('liest den Ablauf und erkennt frische Tokens', () => {
    const t = jwtMitAblauf(3 * 3600)
    expect(jwtAblauf(t)).toBeGreaterThan(Date.now())
    expect(jwtIstFrisch(t)).toBe(true)
    expect(jwtIstFrisch(jwtMitAblauf(60))).toBe(false)
    expect(jwtIstFrisch(null)).toBe(false)
    expect(jwtAblauf('kaputt')).toBeNull()
  })

  it('erneuert, speichert das neue JWT und meldet es dem Listener', async () => {
    const neu = jwtMitAblauf(12 * 3600, 'neu')
    const fetchMock = vi.fn().mockResolvedValue(antwort(200, { token: neu }))
    vi.stubGlobal('fetch', fetchMock)
    const listener = vi.fn()
    setTokenListener(listener)

    await expect(erneuereToken('')).resolves.toBe('ok')
    expect(jwtLesen()).toBe(neu)
    expect(listener).toHaveBeenCalledWith(neu)
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/auth/refresh',
      expect.objectContaining({ method: 'POST', credentials: 'include' }),
    )
  })

  it('parallele Aufrufe teilen sich einen Request (Rotation!)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(antwort(200, { token: jwtMitAblauf(3600 * 12) }))
    vi.stubGlobal('fetch', fetchMock)
    const [a, b, c] = await Promise.all([erneuereToken(''), erneuereToken(''), erneuereToken('')])
    expect([a, b, c]).toEqual(['ok', 'ok', 'ok'])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('401 → ungueltig, Netzwerkfehler und 5xx → offline', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(antwort(401, { code: 'REFRESH_INVALID' })))
    await expect(erneuereToken('')).resolves.toBe('ungueltig')
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')))
    await expect(erneuereToken('')).resolves.toBe('offline')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(antwort(502)))
    await expect(erneuereToken('')).resolves.toBe('offline')
  })

  it('apiFetch: abgelaufenes JWT → still erneuern und Anfrage einmal wiederholen', async () => {
    const alt = jwtMitAblauf(-60, 'alt')
    const neu = jwtMitAblauf(12 * 3600, 'neu')
    jwtSchreiben(alt)
    setGlobalToken(alt)
    const on401 = vi.fn()
    setOn401Handler(on401)
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/api/auth/refresh')) return antwort(200, { token: neu })
      const auth = (init.headers as Record<string, string>)['Authorization']
      return auth === `Bearer ${neu}`
        ? antwort(200, { ok: true })
        : antwort(401, { code: 'UNAUTHORIZED' })
    })
    vi.stubGlobal('fetch', fetchMock)

    await expect(apiFetch('/api/auth/me')).resolves.toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(on401).not.toHaveBeenCalled()
  })

  it('apiFetch: Erneuerung abgelehnt → 401 wie bisher, kein Endlos-Retry', async () => {
    setGlobalToken(jwtMitAblauf(-60))
    const on401 = vi.fn()
    setOn401Handler(on401)
    const fetchMock = vi.fn().mockResolvedValue(antwort(401, { code: 'REFRESH_INVALID' }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(apiFetch('/api/auth/me')).rejects.toMatchObject({ status: 401 })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(on401).toHaveBeenCalledTimes(1)
  })

  it('apiFetch: Login-401 (falsches Passwort) löst keine Erneuerung aus', async () => {
    const fetchMock = vi.fn().mockResolvedValue(antwort(401, { code: 'INVALID_CREDENTIALS' }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(
      apiFetch('/api/auth/login', { method: 'POST', body: {}, noLogoutOn401: true }),
    ).rejects.toMatchObject({ status: 401 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
