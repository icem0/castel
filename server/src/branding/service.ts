// Branding images: storage in `branding_bilder` plus the synced version
// marker `branding.bilder` in `einstellungen`.
//
// The marker is a global settings row written only by the server (it is not
// in the push whitelist `EINSTELLUNG_KEYS`, so clients can read but never
// write it). It maps each slot to the SHA-256 of its image (or null), which
// the PWA uses to build cache-busting URLs. Because it travels through the
// normal settings sync, the PWA knows the current logos offline too.

import { createHash, randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { getDb } from '../db/client.js'
import { auditLog, brandingBilder } from '../db/schema.js'
import { BRANDING_ARTEN, pruefeBrandingBild, type BrandingArt } from './bild.js'

export const BRANDING_BILDER_KEY = 'branding.bilder'

export type BrandingVersionen = Record<BrandingArt, string | null>

export interface BrandingBild {
  contentType: string
  daten: Buffer
  sha256: string
}

export async function leseBrandingBild(art: BrandingArt): Promise<BrandingBild | null> {
  const rows = await getDb()
    .select({
      contentType: brandingBilder.contentType,
      daten: brandingBilder.daten,
      sha256: brandingBilder.sha256,
    })
    .from(brandingBilder)
    .where(eq(brandingBilder.art, art))
    .limit(1)
  return rows[0] ?? null
}

export async function leseBrandingVersionen(): Promise<BrandingVersionen> {
  const rows = await getDb()
    .select({ art: brandingBilder.art, sha256: brandingBilder.sha256 })
    .from(brandingBilder)
  const versionen = Object.fromEntries(BRANDING_ARTEN.map((a) => [a, null])) as BrandingVersionen
  for (const r of rows) {
    if ((BRANDING_ARTEN as readonly string[]).includes(r.art)) {
      versionen[r.art as BrandingArt] = r.sha256
    }
  }
  return versionen
}

/** Rewrites the synced marker so every client pulls the new versions. */
async function schreibeVersionsMarker(): Promise<BrandingVersionen> {
  const versionen = await leseBrandingVersionen()
  await getDb().execute(sql`
    INSERT INTO einstellungen (key, user_id, value, geaendert_am)
    VALUES (${BRANDING_BILDER_KEY}, NULL, ${JSON.stringify(versionen)}, NOW())
    ON CONFLICT (key) WHERE (user_id IS NULL) DO UPDATE
      SET value = EXCLUDED.value,
          geaendert_am = EXCLUDED.geaendert_am
  `)
  return versionen
}

export async function speichereBrandingBild(
  art: BrandingArt,
  daten: Buffer,
  benutzerId: string,
): Promise<BrandingVersionen> {
  const contentType = pruefeBrandingBild(art, daten)
  const sha256 = createHash('sha256').update(daten).digest('hex').slice(0, 16)
  const jetzt = new Date()
  const db = getDb()
  await db
    .insert(brandingBilder)
    .values({
      art,
      contentType,
      daten,
      sha256,
      groesse: daten.length,
      geaendertAm: jetzt,
      geaendertVon: benutzerId,
    })
    .onConflictDoUpdate({
      target: brandingBilder.art,
      set: { contentType, daten, sha256, groesse: daten.length, geaendertAm: jetzt, geaendertVon: benutzerId },
    })
  await db.insert(auditLog).values({
    id: randomUUID(),
    aktion: 'update',
    entitaet: 'einstellung',
    entitaetId: `${BRANDING_BILDER_KEY}#${art}`,
    benutzerId,
    daten: { op: 'upload', art, contentType, groesse: daten.length, sha256 },
    zeit: jetzt,
  })
  return schreibeVersionsMarker()
}

export async function loescheBrandingBild(
  art: BrandingArt,
  benutzerId: string,
): Promise<BrandingVersionen> {
  const db = getDb()
  await db.delete(brandingBilder).where(eq(brandingBilder.art, art))
  await db.insert(auditLog).values({
    id: randomUUID(),
    aktion: 'delete',
    entitaet: 'einstellung',
    entitaetId: `${BRANDING_BILDER_KEY}#${art}`,
    benutzerId,
    daten: { op: 'delete', art },
    zeit: new Date(),
  })
  return schreibeVersionsMarker()
}
