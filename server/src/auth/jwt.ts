// JWT- und Refresh-Token-Helfer.

import { createHash, randomBytes } from 'node:crypto'
import jwt from '@fastify/jwt'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { config } from '../config/config.js'
import type { Permission, Rolle } from '../domain/rollen.js'

export interface JwtPayload {
  sub: string // user.id
  email: string
  /** Legacy-Einzelrolle — bleibt, damit aeltere Clients den Admin erkennen. */
  rolle: 'admin' | 'user'
  /** Rollen-Stack (neu): z.B. ['user', 'lagerist']. */
  rollen: Rolle[]
  /**
   * Effektive Berechtigungen des Users. Der Client braucht sie fuer die
   * UI-Gates (offline nutzbar, ohne die Matrix nachzuladen).
   */
  berechtigungen: Permission[]
  /** `users.token_version` at issue time; missing in older JWTs (= 0). */
  tv?: number
  iat?: number
  exp?: number
}

export async function registerJwt(app: FastifyInstance): Promise<void> {
  await app.register(jwt, {
    secret: config.JWT_SECRET,
    sign: { expiresIn: config.JWT_EXPIRES_IN },
  })
}

/**
 * Hash für Refresh-Tokens (SHA-256). Wir speichern NIE den Klartext,
 * nur den Hash — kompromittierte DB-Backups geben keine aktiven Tokens.
 */
export function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/** Erzeugt einen 32-Byte-Random-String (für Cookies). */
export function generateRefreshToken(): string {
  return randomBytes(32).toString('base64url')
}

/** Konstante für Cookie-Namen. */
export const REFRESH_COOKIE = 'castel_refresh'

/**
 * Lifetime of a refresh token for a remembered device. Sliding: every
 * refresh issues a new token with the full window, so a device in use never
 * has to sign in again — only after REFRESH_TOKEN_TAGE days without use.
 */
export const REFRESH_TTL_MS = config.REFRESH_TOKEN_TAGE * 24 * 60 * 60 * 1000

/**
 * Lifetime when the user unticked "Angemeldet bleiben": the cookie is a
 * browser-session cookie and the server side expires after one day without
 * use.
 */
export const REFRESH_TTL_KURZ_MS = 24 * 60 * 60 * 1000

export function refreshTtlMs(geraetMerken: boolean): number {
  return geraetMerken ? REFRESH_TTL_MS : REFRESH_TTL_KURZ_MS
}

/**
 * Domain attribute for the refresh cookie.
 *
 * A cookie whose Domain does not match the host the browser talks to is
 * silently dropped — then no refresh ever works and the user has to sign in
 * again every time the JWT expires. The PWA reaches the API through nginx on
 * the same origin, where a host-only cookie (no Domain) is always right. So
 * COOKIE_DOMAIN is only used when it actually matches the request host.
 */
export function cookieDomainFuer(host: string | undefined, konfiguriert: string): string | undefined {
  const domain = konfiguriert.trim().replace(/^\./, '').toLowerCase()
  if (!domain || !host) return undefined
  // Strip the port; IPv6 hosts come as "[::1]:3000".
  const hostname = (host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0] ?? '')
    .toLowerCase()
  if (hostname === domain || hostname.endsWith(`.${domain}`)) return domain
  return undefined
}

/** Cookie-Optionen für Refresh-Tokens. */
export function refreshCookieOptions(req: FastifyRequest, geraetMerken = true) {
  return {
    httpOnly: true,
    secure: config.COOKIE_SECURE,
    sameSite: 'lax' as const,
    path: '/api/auth',
    domain: cookieDomainFuer(req.headers.host, config.COOKIE_DOMAIN),
    // Without maxAge the browser drops the cookie when it is closed.
    ...(geraetMerken ? { maxAge: REFRESH_TTL_MS / 1000 } : {}),
  }
}

/** Liest das Refresh-Cookie und gibt den Klartext zurück (oder undefined). */
export function readRefreshCookie(req: FastifyRequest): string | undefined {
  const cookie = req.cookies[REFRESH_COOKIE]
  return typeof cookie === 'string' && cookie.length > 0 ? cookie : undefined
}

/** Setzt das Refresh-Cookie in der Antwort. */
export function setRefreshCookie(
  req: FastifyRequest,
  reply: FastifyReply,
  token: string,
  geraetMerken = true,
): void {
  void reply.setCookie(REFRESH_COOKIE, token, refreshCookieOptions(req, geraetMerken))
}

/** Löscht das Refresh-Cookie. */
export function clearRefreshCookie(req: FastifyRequest, reply: FastifyReply): void {
  void reply.clearCookie(REFRESH_COOKIE, {
    path: '/api/auth',
    domain: cookieDomainFuer(req.headers.host, config.COOKIE_DOMAIN),
  })
}
