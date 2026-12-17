// Refresh-cookie Domain attribute: only set when it matches the host the
// browser talks to, otherwise the browser drops the cookie and no silent
// session renewal can ever work.

import { describe, expect, it } from 'vitest'
import { cookieDomainFuer } from '../jwt.js'

describe('cookieDomainFuer', () => {
  it('passt exakt oder als Subdomain', () => {
    expect(cookieDomainFuer('lager.example.com', 'lager.example.com')).toBe('lager.example.com')
    expect(cookieDomainFuer('lager.example.com:443', 'example.com')).toBe('example.com')
    expect(cookieDomainFuer('LAGER.Example.com', '.example.com')).toBe('example.com')
  })

  it('fremder Host → host-only Cookie (kein Domain-Attribut)', () => {
    // Default aus .env.example, PWA aber unter echter Domain.
    expect(cookieDomainFuer('lager.example.com', 'localhost')).toBeUndefined()
    // Reverse proxy sends the internal container name.
    expect(cookieDomainFuer('api:3000', 'lager.example.com')).toBeUndefined()
    expect(cookieDomainFuer('badexample.com', 'example.com')).toBeUndefined()
  })

  it('leer oder ohne Host → host-only', () => {
    expect(cookieDomainFuer('lager.example.com', '')).toBeUndefined()
    expect(cookieDomainFuer(undefined, 'example.com')).toBeUndefined()
    expect(cookieDomainFuer('[::1]:3000', 'example.com')).toBeUndefined()
  })
})
