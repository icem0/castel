// Branding routes of the admin "Darstellung" page.
//
// Public (no auth — <img>, <link rel="icon"> and the web app manifest never
// send an Authorization header, and the login page needs the logo too):
//   GET /api/branding/bild/:art            image bytes, versioned via ?v=
//   GET /api/branding/manifest.webmanifest manifest with the custom icon
//
// Admin (`globalEinstellung`), registered inside the JWT block:
//   PUT    /api/branding/bild/:art  multipart upload (one file)
//   DELETE /api/branding/bild/:art  back to the built-in default

import type { FastifyInstance, FastifyReply } from 'fastify'
import { and, eq, isNull } from 'drizzle-orm'
import { getDb } from '../db/client.js'
import { einstellungen } from '../db/schema.js'
import { BRANDING_MAX_BYTES, BrandingFehler, istBrandingArt } from './bild.js'
import {
  leseBrandingBild,
  leseBrandingVersionen,
  loescheBrandingBild,
  speichereBrandingBild,
} from './service.js'
import { erscheinungSchema } from '../domain/erscheinung.js'

function fehlerAntwort(reply: FastifyReply, err: BrandingFehler): FastifyReply {
  return reply.code(err.status).send({ code: err.code, message: err.message })
}

async function globaleEinstellung(key: string): Promise<string | null> {
  const rows = await getDb()
    .select({ value: einstellungen.value })
    .from(einstellungen)
    .where(and(eq(einstellungen.key, key), isNull(einstellungen.userId)))
    .limit(1)
  return rows[0]?.value ?? null
}

/** Public delivery. Must be registered outside the `requireAuth` block. */
export async function brandingPublicRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Params: { art: string }; Querystring: { v?: string } }>(
    '/api/branding/bild/:art',
    async (req, reply) => {
      const { art } = req.params
      if (!istBrandingArt(art)) return reply.code(404).send({ code: 'NOT_FOUND' })
      const bild = await leseBrandingBild(art)
      if (!bild) return reply.code(404).send({ code: 'NOT_FOUND' })
      // Versioned URLs (?v=<sha>) never change content → cache for a year.
      const versioniert = req.query.v === bild.sha256
      return reply
        .header('Content-Type', bild.contentType)
        .header('Content-Security-Policy', "default-src 'none'; sandbox")
        .header('X-Content-Type-Options', 'nosniff')
        .header('ETag', `"${bild.sha256}"`)
        .header(
          'Cache-Control',
          versioniert ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
        )
        .send(bild.daten)
    },
  )

  app.get('/api/branding/manifest.webmanifest', async (_req, reply) => {
    const [versionen, firma, erscheinungRoh] = await Promise.all([
      leseBrandingVersionen(),
      globaleEinstellung('companyName'),
      globaleEinstellung('erscheinung'),
    ])
    let hintergrund = '#0f1218'
    let akzent = '#0b3d91'
    if (erscheinungRoh) {
      try {
        const e = erscheinungSchema.safeParse(JSON.parse(erscheinungRoh))
        if (e.success) {
          hintergrund = e.data.hintergrund ?? hintergrund
          akzent = e.data.akzent ?? akzent
        }
      } catch {
        // keep defaults
      }
    }
    const icon = (art: 'icon192' | 'icon512', kante: number, fallback: string) => {
      const v = versionen[art]
      return {
        src: v ? `/api/branding/bild/${art}?v=${v}` : fallback,
        sizes: `${kante}x${kante}`,
        type: 'image/png',
        purpose: 'any',
      }
    }
    const name = firma ? `${firma} @ castel` : 'castel'
    return reply
      .header('Content-Type', 'application/manifest+json')
      .header('Cache-Control', 'no-cache')
      .send({
        id: '/',
        name,
        short_name: firma || 'castel',
        description: 'Offline-fähige Lagerverwaltung auf Basis IndexedDB.',
        lang: 'de-DE',
        start_url: '/',
        scope: '/',
        // Mirrors the static manifest in vite.config.ts.
        display: 'fullscreen',
        display_override: ['fullscreen', 'standalone'],
        orientation: 'portrait',
        background_color: hintergrund,
        theme_color: akzent,
        icons: [
          icon('icon192', 192, '/castel-logo.png'),
          icon('icon512', 512, '/castel-logo.png'),
        ],
      })
  })
}

/** Admin routes. Registered inside the JWT block (multipart is available there). */
export async function brandingAdminRoutes(app: FastifyInstance): Promise<void> {
  app.put<{ Params: { art: string } }>(
    '/api/branding/bild/:art',
    { preHandler: app.requirePermission('globalEinstellung') },
    async (req, reply) => {
      const { art } = req.params
      if (!istBrandingArt(art)) return reply.code(404).send({ code: 'NOT_FOUND' })
      const file = await req.file()
      if (!file) return reply.code(400).send({ code: 'NO_FILE', message: 'kein Bild hochgeladen' })
      const chunks: Buffer[] = []
      let laenge = 0
      for await (const chunk of file.file) {
        laenge += (chunk as Buffer).length
        if (laenge > BRANDING_MAX_BYTES) {
          return reply.code(413).send({
            code: 'PAYLOAD_TOO_LARGE',
            message: `Bild zu groß (maximal ${BRANDING_MAX_BYTES} Bytes)`,
          })
        }
        chunks.push(chunk as Buffer)
      }
      if (file.file.truncated) {
        return reply.code(413).send({
          code: 'PAYLOAD_TOO_LARGE',
          message: `Bild zu groß (maximal ${BRANDING_MAX_BYTES} Bytes)`,
        })
      }
      try {
        const versionen = await speichereBrandingBild(
          art,
          Buffer.concat(chunks),
          req.authUser?.sub ?? 'unknown',
        )
        return reply.send({ versionen })
      } catch (err) {
        if (err instanceof BrandingFehler) return fehlerAntwort(reply, err)
        throw err
      }
    },
  )

  app.delete<{ Params: { art: string } }>(
    '/api/branding/bild/:art',
    { preHandler: app.requirePermission('globalEinstellung') },
    async (req, reply) => {
      const { art } = req.params
      if (!istBrandingArt(art)) return reply.code(404).send({ code: 'NOT_FOUND' })
      const versionen = await loescheBrandingBild(art, req.authUser?.sub ?? 'unknown')
      return reply.send({ versionen })
    },
  )
}
