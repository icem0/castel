// Rate-Limit-Configuration.
//
// Login used to key on `req.ip` alone. Behind the
// Cloudflare + nginx chain `req.ip` is the nginx container's TCP peer, i.e. ONE
// bucket shared by every visitor of the installation: 5 requests/minute locked
// out the whole firm, and ten devices of real users locked each other out.
// Login therefore runs TWO independent buckets:
//
//   * per client-IP  -> stops mass abuse against the installation,
//   * per account    -> stops a targeted brute force of one account without
//                       ever punishing the other users.
//
// Both buckets go through `createRateLimit`, not through `rateLimit`: the hook
// that `rateLimit` returns is guarded by ONE symbol shared by the plugin
// (`rateLimitRan`), so a second `rateLimit()` hook on the same route would
// silently do nothing. The raw limiter has no such guard, and the wrapper below
// decides once what the 429 looks like - which has to survive the global error
// handler (`code` matches `^[A-Z][A-Z0-9_]*$`).
//
// The key derivations stay pure (no Fastify object involved, hence unit-testable
// - see `src/auth/__tests__/rate-limit.test.ts`), and every key is bounded: an
// attacker-controlled key would otherwise grow the plugin's in-memory store
// without end.

import type { FastifyInstance } from 'fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'
import rateLimit from '@fastify/rate-limit'
import { createHash } from 'node:crypto'
import { config } from '../config/config.js'
import type { errorResponseBuilderContext } from '@fastify/rate-limit'

// Something that can pass for an address: IPv4, IPv6 or an Edge/Cf marker.
// Anything else (free text!) never becomes a Store-Key.
const IP_LIKE = /^[0-9a-fA-F:.]{1,64}$/

/**
 * Pure: bucket key of the client.
 *
 * `CF-Connecting-IP` carries the real client address and Cloudflare strips a
 * client-supplied value of that header (live: the origin never saw it, the edge
 * answered Error 1000), so in front of Cloudflare it is the strongest signal.
 * Behind a plain reverse proxy it can be forged, which only makes the IP bucket
 * the weaker of the two layers - the account bucket is unforgeable.
 */
export function clientKeyFor(ip: string, cfConnectingIp: unknown, forwardedFor: unknown): string {
  if (typeof cfConnectingIp === 'string' && IP_LIKE.test(cfConnectingIp.trim())) {
    return `ip:${cfConnectingIp.trim()}`
  }
  // X-Forwarded-For may carry a whole chain ("<peer>, <forwarded>, ...").
  if (typeof forwardedFor === 'string') {
    const first = forwardedFor.split(',')[0] ?? ''
    if (IP_LIKE.test(first.trim())) return `ip:${first.trim()}`
  }
  return `ip:${IP_LIKE.test(ip) ? ip : 'unknown'}`
}

/**
 * Pure: bucket key of an account. The email is hashed, never used in plaintext,
 * so the in-memory store never holds PII - and an unknown or malformed email
 * still collapses into one single key.
 */
export function accountKeyFor(email: unknown): string {
  const normalised = typeof email === 'string' ? email.trim().toLowerCase() : ''
  return `acct:${createHash('sha256').update(normalised).digest('hex')}`
}

/** Pure: bucket key of a signed-in user (Sync- and Agenten-Routes). */
export function syncKeyFor(userId: unknown): string {
  return `u:${typeof userId === 'string' && userId.length > 0 ? userId : 'anonymous'}`
}

/**
 * Thrown once a bucket is exhausted. It goes through the global error handler,
 * so `code` has to pass the `^[A-Z][A-Z0-9_]*$` check and the message is the
 * one the client sees.
 */
export class RateLimitError extends Error {
  code: string = 'RATE_LIMITED'
  statusCode: number = 429
  retryAfterSeconds: number = 0
}

function abgelehnt(_req: FastifyRequest, context: errorResponseBuilderContext): RateLimitError {
  const err = new RateLimitError(`Too many requests. Please wait ${context.after}.`)
  err.retryAfterSeconds = context.ttl
  return err
}

export async function registerRateLimit(app: FastifyInstance): Promise<void> {
  // The plugin gets registered, but with `global: false` deactivated - that
  // keeps `app.rateLimit` / `app.createRateLimit` available per route.
  await app.register(rateLimit, {
    global: false,
    max: 200,
    timeWindow: '1 minute',
  })
}

/**
 * Prehandler for the login route: it runs two independent buckets.
 *
 * `createRateLimit` yields a RAW limiter (no headers, no throw), so the answer
 * is written once here: headers plus one `RateLimitError`. The `rateLimit`
 * decorator is not usable for this route - its hook sets a shared request flag,
 * and a second such hook would never run.
 */
export function loginRateLimit(app: FastifyInstance) {
  const ipLimiter = app.createRateLimit({
    max: config.RATE_LIMIT_LOGIN_MAX,
    timeWindow: config.RATE_LIMIT_LOGIN_WINDOW,
    keyGenerator: (req) =>
      clientKeyFor(req.ip, req.headers['cf-connecting-ip'], req.headers['x-forwarded-for']),
  })
  const accountLimiter = app.createRateLimit({
    max: config.RATE_LIMIT_LOGIN_ACCOUNT_MAX,
    timeWindow: config.RATE_LIMIT_LOGIN_ACCOUNT_WINDOW,
    // A missing body is no loophole: everything collapses into one key.
    keyGenerator: (req) => accountKeyFor((req.body as { email?: unknown } | undefined)?.email),
  })

  return async (req: FastifyRequest, reply: FastifyReply) => {
    for (const limiter of [ipLimiter, accountLimiter]) {
      const result = await limiter(req)
      if (result.isAllowed) continue
      if (!result.isExceeded) continue

      reply.header('x-ratelimit-limit', result.max)
      reply.header('x-ratelimit-remaining', 0)
      reply.header('x-ratelimit-reset', result.ttlInSeconds)
      reply.header('retry-after', result.ttlInSeconds)
      throw new RateLimitError(`Too many requests. Please wait ${result.ttlInSeconds}s.`)
    }
  }
}

/**
 * Rate-Limit for the authenticated Sync-Routes. A worker tick
 * costs about six requests, so 120/min per signed-in user leaves real use
 * untouched while a script holding a valid JWT can no longer hammer snapshot/
 * push/heartbeat, page the archive endlessly or mint device rows.
 */
export function syncRateLimit(app: FastifyInstance) {
  return app.rateLimit({
    max: config.RATE_LIMIT_SYNC_MAX,
    timeWindow: config.RATE_LIMIT_SYNC_WINDOW,
    keyGenerator: (req) => syncKeyFor(req.authUser?.sub),
    errorResponseBuilder: abgelehnt,
  })
}

/**
 * Rate-Limit for the API-Key/Agenten-Routes. Has to run AFTER `requireApiAuth`
 * so `req.apiAuth` is set; the key id is stable and not a secret, so hashing it
 * is not needed - requests without a key collapse into the IP bucket.
 */
export function agentenRateLimit(app: FastifyInstance) {
  return app.rateLimit({
    max: config.RATE_LIMIT_API_MAX,
    timeWindow: config.RATE_LIMIT_API_WINDOW,
    keyGenerator: (req) =>
      req.apiAuth?.apiKeyId
        ? `k:${req.apiAuth.apiKeyId}`
        : clientKeyFor(req.ip, req.headers['cf-connecting-ip'], req.headers['x-forwarded-for']),
    errorResponseBuilder: abgelehnt,
  })
}
