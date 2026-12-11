// Integration test for the branding routes: admin upload/delete, public
// delivery with safe headers, the synced version marker and the manifest.
//
// Requires a migrated Postgres and only runs with CASTEL_TEST_DB=1.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import fastifyMultipart from '@fastify/multipart'
import { and, eq, isNull } from 'drizzle-orm'
import { closeDb, getDb } from '../../db/client.js'
import { brandingBilder, einstellungen } from '../../db/schema.js'
import { brandingAdminRoutes, brandingPublicRoutes } from '../routes.js'
import { BRANDING_BILDER_KEY } from '../service.js'

const HAT_DB = process.env['CASTEL_TEST_DB'] === '1' && Boolean(process.env['DATABASE_URL'])

const BOUNDARY = '----castelBrandingTest'
let app: FastifyInstance
let erlaubt = true

/** 1x1 PNG. */
const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489' +
    '0000000a49444154789c6360000002000100ffff03000006000557bfabd4000000' +
    '0049454e44ae426082',
  'hex',
)

function multipart(inhalt: Buffer, mimetype = 'image/png'): Buffer {
  return Buffer.concat([
    Buffer.from(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="bild"; filename="logo.png"\r\nContent-Type: ${mimetype}\r\n\r\n`,
    ),
    inhalt,
    Buffer.from(`\r\n--${BOUNDARY}--\r\n`),
  ])
}

function hochladen(art: string, inhalt = PNG, mimetype = 'image/png') {
  return app.inject({
    method: 'PUT',
    url: `/api/branding/bild/${art}`,
    payload: multipart(inhalt, mimetype),
    headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
  })
}

async function marker(): Promise<Record<string, string | null> | null> {
  const rows = await getDb()
    .select({ value: einstellungen.value })
    .from(einstellungen)
    .where(and(eq(einstellungen.key, BRANDING_BILDER_KEY), isNull(einstellungen.userId)))
  return rows[0] ? (JSON.parse(rows[0].value) as Record<string, string | null>) : null
}

describe.skipIf(!HAT_DB)('Branding-Routen (Integration)', () => {
  beforeAll(async () => {
    app = Fastify({ logger: { level: 'error' } })
    await brandingPublicRoutes(app)
    await app.register(async (instance) => {
      instance.decorateRequest('authUser', null)
      instance.decorate('requirePermission', () => async (_req: unknown, reply: { code: (n: number) => { send: (b: unknown) => void } }) => {
        if (!erlaubt) reply.code(403).send({ code: 'FORBIDDEN' })
      })
      instance.addHook('onRequest', async (req) => {
        ;(req as { authUser?: unknown }).authUser = { sub: 'branding-test-admin', rolle: 'admin' }
      })
      await instance.register(fastifyMultipart, { limits: { fileSize: 1024 * 1024, files: 1 } })
      await brandingAdminRoutes(instance)
    })
    await app.ready()
    await getDb().delete(brandingBilder)
  })

  afterAll(async () => {
    await getDb().delete(brandingBilder)
    await getDb()
      .delete(einstellungen)
      .where(and(eq(einstellungen.key, BRANDING_BILDER_KEY), isNull(einstellungen.userId)))
    await app?.close()
    await closeDb()
  })

  it('uploads a logo, serves it with safe headers and updates the marker', async () => {
    const res = await hochladen('logoBanner')
    expect(res.statusCode).toBe(200)
    const v = (res.json() as { versionen: Record<string, string | null> }).versionen.logoBanner
    expect(v).toMatch(/^[0-9a-f]{16}$/)
    expect((await marker())?.logoBanner).toBe(v)

    const bild = await app.inject({ method: 'GET', url: `/api/branding/bild/logoBanner?v=${v}` })
    expect(bild.statusCode).toBe(200)
    expect(bild.headers['content-type']).toBe('image/png')
    expect(bild.headers['x-content-type-options']).toBe('nosniff')
    expect(bild.headers['content-security-policy']).toContain("default-src 'none'")
    expect(bild.headers['cache-control']).toContain('immutable')
    expect(bild.rawPayload.equals(PNG)).toBe(true)
  })

  it('ignores the client MIME type and rejects SVG', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
    const res = await hochladen('logoPdf', svg, 'image/png')
    expect(res.statusCode).toBe(415)
    expect((await marker())?.logoPdf ?? null).toBeNull()
  })

  it('rejects wrong icon sizes and unknown slots', async () => {
    expect((await hochladen('icon192')).statusCode).toBe(400)
    expect((await hochladen('favicon')).statusCode).toBe(404)
  })

  it('refuses uploads without the permission', async () => {
    erlaubt = false
    try {
      expect((await hochladen('logoPdf')).statusCode).toBe(403)
    } finally {
      erlaubt = true
    }
  })

  it('deletes back to the default', async () => {
    const res = await app.inject({ method: 'DELETE', url: '/api/branding/bild/logoBanner' })
    expect(res.statusCode).toBe(200)
    expect((await marker())?.logoBanner).toBeNull()
    const bild = await app.inject({ method: 'GET', url: '/api/branding/bild/logoBanner' })
    expect(bild.statusCode).toBe(404)
  })

  it('serves a manifest that falls back to the built-in icon', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/branding/manifest.webmanifest' })
    expect(res.statusCode).toBe(200)
    const m = res.json() as { icons: Array<{ src: string }> }
    expect(m.icons.map((i) => i.src)).toEqual(['/castel-logo.png', '/castel-logo.png'])
  })
})
