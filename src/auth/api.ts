// API-Client für den Server (Fastify-Backend).
//
// Siehe PLAN §9a–9b. Im Self-Hosting-Setup liegt nginx im PWA-Container
// und proxied /api/* an die API (gleicher Origin). Daher ist der
// Default ein LEERER String — der Browser ruft dann relative URLs auf
// (/api/auth/login), nginx routet sie an die API.
//
// Auflösung der Basis-URL (höchste Priorität zuerst):
//   1. window.__CASTEL_API_URL__  — vom Container-Entrypoint aus ENV VITE_API_URL
//                                gesetzt (siehe scripts/pwa-entrypoint.sh).
//                                Leerer String = gleicher Origin.
//   2. localStorage['castel.api.url']  — vom User im Browser überschrieben
//                                    (z. B. für Tests gegen einen anderen Server).
//   3. import.meta.env.VITE_API_URL  — Build-Default (nur bei statischem Build
//                                    ohne Entrypoint-Generierung).
//   4. ''  — gleicher Origin (nginx-Reverse-Proxy-Setup).
//
// Alle Requests senden Authorization: Bearer <jwt> (falls vorhanden).
// 401 wird als ApiError geworfen; wer darauf reagieren will (Auth-Store
// re-checken, Redirect erzwingen), registriert einen Handler ueber
// setOn401Handler. Das verhindert zirkulaere Imports zwischen api.ts
// und stores/auth.ts.

import { erneuereToken } from './refresh'
import { jwtLesen } from './session'

const LS_API_URL = 'castel.api.url'

/** Auth endpoints answer 401 for wrong credentials — never refresh there. */
const OHNE_REFRESH = ['/api/auth/login', '/api/auth/refresh', '/api/auth/logout']

/**
 * Callback, der bei jedem 401 (ausser wenn `noLogoutOn401` gesetzt ist)
 * aufgerufen wird. Der Auth-Store nutzt das, um den Server-User-State
 * neu zu pruefen — wenn der Server keine User mehr hat, kann die UI
 * direkt auf /login (Setup-Modus) umleiten.
 */
type On401Handler = () => void | Promise<void>
let on401Handler: On401Handler | null = null

export function setOn401Handler(handler: On401Handler | null): void {
  on401Handler = handler
}

/**
 * Normalisiert eine Basis-URL: entfernt genau ein trailing `/api`, falls
 * vorhanden. Häufiger Konfig-Fehler: User setzt
 * `VITE_API_URL=https://example.com/api`, weil dort die API exponiert
 * wird. Unsere App hängt `/api/...` aber selbst an die Basis an, also
 * wäre die finale URL sonst `/api/api/auth/login`. Sub-Pfade wie
 * `/api/v1` werden NICHT angetastet (sie enden nicht exakt auf `/api`).
 */
function normalizeBaseUrl(base: string): string {
  const trimmed = base.replace(/\/+$/, '')
  if (trimmed.endsWith('/api')) return trimmed.slice(0, -4)
  return trimmed
}

export function getApiBaseUrl(): string {
  const fromWindow = (globalThis as { __CASTEL_API_URL__?: string }).__CASTEL_API_URL__
  if (typeof fromWindow === 'string') return normalizeBaseUrl(fromWindow)
  const stored = localStorage.getItem(LS_API_URL)
  if (stored) return normalizeBaseUrl(stored)
  const fromBuild = import.meta.env.VITE_API_URL
  if (typeof fromBuild === 'string' && fromBuild.length > 0) return normalizeBaseUrl(fromBuild)
  return ''
}

export function setApiBaseUrl(url: string): void {
  localStorage.setItem(LS_API_URL, url)
}

export interface ApiOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  body?: unknown
  /** Token, falls nicht aus dem Auth-Store geholt werden soll (für zirkuläre Imports). */
  token?: string | null
  /** Wenn true, wird bei 401 KEIN Logout getriggert. */
  noLogoutOn401?: boolean
  /** Internal: set on the retry after a token renewal (no second refresh). */
  nachRefresh?: boolean
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly extra?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

/**
 * The bare server message of an ApiError (without the "HTTP 400: " prefix).
 * null when the server did not send a message along (e.g. VALIDATION, which
 * only returns `issues`).
 */
export function serverMeldung(e: ApiError): string | null {
  const roh = e.extra?.['message']
  if (typeof roh !== 'string') return null
  const getrimmt = roh.trim()
  return getrimmt.length > 0 ? getrimmt : null
}

/** Setzt ein Token, das automatisch an alle Requests angehängt wird. */
let _globalToken: string | null = null

export function setGlobalToken(token: string | null): void {
  _globalToken = token
}

export async function apiFetch<T = unknown>(path: string, opts: ApiOptions = {}): Promise<T> {
  const url = `${getApiBaseUrl()}${path}`
  const headers: Record<string, string> = {
    Accept: 'application/json',
  }
  const token = opts.token ?? _globalToken
  if (token) headers['Authorization'] = `Bearer ${token}`

  let body: BodyInit | undefined
  if (opts.body !== undefined) {
    if (opts.body instanceof FormData) {
      body = opts.body
    } else {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(opts.body)
    }
  }

  const res = await fetch(url, {
    method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
    headers,
    body,
    credentials: 'include', // Refresh-Cookie
  })

  if (res.status === 204) return undefined as T

  let payload: unknown = null
  const ct = res.headers.get('Content-Type') ?? ''
  if (ct.includes('application/json')) {
    payload = await res.json().catch(() => null)
  }

  if (!res.ok) {
    const code = (payload as { code?: string } | null)?.code ?? `HTTP_${res.status}`
    // HTTP/2 kennt keine Reason-Phrase — dort ist `res.statusText` leer.
    // Mit `??` greift der Fallback bei '' nicht, die Meldung bleibt dann
    // leer und jede UI mit `v-if="fehler"` zeigt gar nichts (so verschwand
    // der nginx-413 beim DATANORM-Upload). Deshalb: trimmen und mit `||`
    // verketten, damit die Meldung nie leer ist, und den Statuscode immer
    // mit ausgeben.
    const serverText = (payload as { message?: string } | null)?.message?.trim() ?? ''
    const statusText = res.statusText?.trim() ?? ''
    const detail = serverText || statusText
    const message = detail ? `HTTP ${res.status}: ${detail}` : `HTTP ${res.status} (${code})`
    // Expired JWT: renew it silently with the refresh cookie and repeat the
    // request once, so the user is not sent back to the login screen.
    if (
      res.status === 401 &&
      !opts.nachRefresh &&
      !opts.noLogoutOn401 &&
      !OHNE_REFRESH.some((p) => path.startsWith(p))
    ) {
      const ergebnis = await erneuereToken(getApiBaseUrl())
      const neu = ergebnis === 'ok' ? jwtLesen() : null
      if (neu) {
        _globalToken = neu
        return apiFetch<T>(path, { ...opts, token: neu, nachRefresh: true })
      }
    }
    if (res.status === 401 && !opts.noLogoutOn401 && on401Handler) {
      // Auth-Store bekommt die Chance, den Server-User-State neu zu pruefen.
      // Wir blockieren die Antwort NICHT — der Aufrufer sieht den 401 sofort.
      void Promise.resolve(on401Handler()).catch(() => {
        /* bewusst ignorieren */
      })
    }
    throw new ApiError(res.status, code, message, payload as Record<string, unknown> | undefined)
  }

  return payload as T
}
