// Tests for the global appearance setting `erscheinung` ("Darstellung").
//
// Admin-only (global slot), and the value is validated strictly because it
// ends up in CSS custom properties on every client.

import { describe, expect, it } from 'vitest'
import { resolvePush } from '../sync/resolver.js'
import { pruefeErscheinung } from '../domain/erscheinung.js'
import { pushPayloadSchema } from '../domain/validierung.js'

interface Captured {
  inserts: Array<Record<string, unknown>>
  updates: Array<Record<string, unknown>>
}

function makeMockDb(captured: Captured, existing: Array<Record<string, unknown>> = []): never {
  const chainableInsert = {
    values: (value: Record<string, unknown>) => {
      captured.inserts.push(value)
      return Promise.resolve()
    },
  }
  const chainableUpdate = {
    set: (value: Record<string, unknown>) => {
      captured.updates.push(value)
      return { where: () => Promise.resolve() }
    },
  }
  const txMock = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => Promise.resolve(existing),
        }),
      }),
    }),
    insert: () => chainableInsert,
    update: () => chainableUpdate,
  }
  return {
    transaction: (fn: (tx: typeof txMock) => Promise<void>) => fn(txMock),
  } as never
}

const GUELTIG = JSON.stringify({
  akzent: '#f97316',
  hintergrund: null,
  verlauf: { aktiv: true, farbe: '#1e3a5f', winkel: 160, art: 'linear' },
})

function op(value: string, userId: string | null = null) {
  return {
    op: 'upsert' as const,
    entity: 'einstellung' as const,
    payload: { key: 'erscheinung' as const, userId, value, geaendertAm: '2026-12-11T10:00:00.000Z' },
  }
}

describe('pruefeErscheinung', () => {
  it('accepts the shape the PWA writes', () => {
    expect(pruefeErscheinung(GUELTIG)).toBeNull()
  })

  it('rejects CSS injection, unknown fields and out-of-range numbers', () => {
    const basis = JSON.parse(GUELTIG) as Record<string, unknown>
    for (const kaputt of [
      { ...basis, akzent: 'red; background: url(x)' },
      { ...basis, akzent: '#FFF' },
      { ...basis, extra: 1 },
      { ...basis, verlauf: { aktiv: true, farbe: '#000000', winkel: 400, art: 'linear' } },
      { ...basis, verlauf: { aktiv: true, farbe: '#000000', winkel: 10, art: 'conic' } },
    ]) {
      expect(pruefeErscheinung(JSON.stringify(kaputt))).not.toBeNull()
    }
    expect(pruefeErscheinung('{')).not.toBeNull()
    expect(pruefeErscheinung('x'.repeat(2000))).not.toBeNull()
  })
})

describe('resolvePush — Einstellung erscheinung (Admin-only, global)', () => {
  it('is part of the push whitelist', () => {
    expect(pushPayloadSchema.safeParse({ ops: [op(GUELTIG)] }).success).toBe(true)
  })

  it('rejects non-admins', async () => {
    const captured: Captured = { inserts: [], updates: [] }
    const result = await resolvePush(makeMockDb(captured), [op(GUELTIG)], 'u1', 'user')
    expect(result.errors[0]?.code).toBe('VALIDATION')
    expect(captured.inserts).toHaveLength(0)
  })

  it('rejects a per-user slot even for admins', async () => {
    const captured: Captured = { inserts: [], updates: [] }
    const result = await resolvePush(makeMockDb(captured), [op(GUELTIG, 'u9')], 'u9', 'admin')
    expect(result.errors.length).toBeGreaterThan(0)
    expect(captured.inserts).toHaveLength(0)
  })

  it('rejects an invalid value from an admin', async () => {
    const captured: Captured = { inserts: [], updates: [] }
    const kaputt = GUELTIG.replace('#f97316', 'expression(alert(1))')
    const result = await resolvePush(makeMockDb(captured), [op(kaputt)], 'u9', 'admin')
    expect(result.errors[0]?.code).toBe('VALIDATION')
    expect(captured.inserts).toHaveLength(0)
  })

  it('stores a valid value from an admin', async () => {
    const captured: Captured = { inserts: [], updates: [] }
    const result = await resolvePush(makeMockDb(captured), [op(GUELTIG)], 'u9', 'admin')
    expect(result.errors).toHaveLength(0)
    expect(captured.inserts[0]).toMatchObject({ key: 'erscheinung', userId: null, value: GUELTIG })
  })
})
