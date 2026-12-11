// Unit tests for the rate-limit key derivation.
//
// The keys decide HOW MANY buckets exist and WHICH request lands in which one.
// Both directions are worth pinning: a broken key would either merge every
// visitor into one bucket (the old `req.ip` behaviour - behind nginx that is
// the container's TCP peer, i.e. one shared bucket for the whole installation)
// or let an attacker mint unbounded buckets in the plugin's in-memory store.

import { describe, expect, it } from 'vitest'
import { accountKeyFor, clientKeyFor, syncKeyFor } from '../rate-limit.js'

describe('clientKeyFor', () => {
  it('prefers CF-Connecting-IP: the real client, not the nginx peer', () => {
    expect(clientKeyFor('127.0.0.1', '203.0.10.67', '203.0.10.67')).toBe('ip:203.0.10.67')
  })

  it('falls back to the FIRST X-Forwarded-For entry (the chain, closest first)', () => {
    expect(clientKeyFor('127.0.0.1', undefined, '10.0.0.1, 10.0.0.2')).toBe('ip:10.0.0.1')
    // A non-IP CF header must not shadow a usable XFF.
    expect(clientKeyFor('127.0.0.1', 'not-an-address', '10.0.0.9')).toBe('ip:10.0.0.9')
  })

  it('falls back to req.ip and keeps IPv6 intact', () => {
    expect(clientKeyFor('10.0.0.5', undefined, undefined)).toBe('ip:10.0.0.5')
    expect(clientKeyFor('2001:db8::1', undefined, undefined)).toBe('ip:2001:db8::1')
  })

  it('collapses free text so the store can never be grown by an attacker', () => {
    expect(clientKeyFor('garbage', undefined, '<script>alert(1)</script>')).toBe('ip:unknown')
    expect(clientKeyFor('', 'x'.repeat(5000), undefined)).toBe('ip:unknown')
    // A forged XFF that is longer than an address must not become a key either.
    expect(clientKeyFor('127.0.0.1', undefined, `${'a'.repeat(200)}, 10.0.0.1`)).toBe('ip:127.0.0.1')
  })
})

describe('accountKeyFor', () => {
  it('normalises case and whitespace so one account always hits one bucket', () => {
    expect(accountKeyFor(' Admin@Acme.CH ')).toBe(accountKeyFor('admin@acme.ch'))
  })

  it('never keeps the plaintext email in the key', () => {
    const key = accountKeyFor('admin@acme.ch')
    expect(key).toMatch(/^acct:/)
    expect(key.includes('admin')).toBe(false)
  })

  it('maps a missing body to a single shared bucket (no unbounded growth)', () => {
    expect(accountKeyFor(undefined)).toBe(accountKeyFor(''))
    expect(accountKeyFor(null)).toBe(accountKeyFor(undefined))
  })
})

describe('syncKeyFor', () => {
  it('keys per signed-in user and collapses everything else', () => {
    expect(syncKeyFor('8d17005d-0e0f-4c1a-9b2b-2b7f9d0b1a2c')).toBe('u:8d17005d-0e0f-4c1a-9b2b-2b7f9d0b1a2c')
    expect(syncKeyFor(undefined)).toBe('u:anonymous')
    expect(syncKeyFor('')).toBe('u:anonymous')
  })
})
