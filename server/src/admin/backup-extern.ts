// Offsite copy of backups to an S3-compatible bucket (AWS, MinIO,
// Backblaze B2, Hetzner, Wasabi, ...).
//
// Design:
//   * No SDK: a single PUT, a list and a delete are all we need. AWS
//     Signature V4 is ~60 lines with node:crypto and is covered by the
//     known-answer vectors from the AWS documentation (see tests).
//   * Credentials come ONLY from the environment (.env), never from the
//     database: a DB dump must not carry the key to its own offsite copy,
//     and an admin UI must not be able to redirect backups elsewhere.
//   * Path-style URLs (`<endpoint>/<bucket>/<key>`): supported by every
//     S3-compatible service, no wildcard DNS needed.
//   * After each upload the bucket prefix is rotated to BACKUP_S3_KEEP
//     copies. Only objects named `castel-backup-*.zip` under the prefix
//     are ever deleted.

import { createHash, createHmac } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'
import { Readable } from 'node:stream'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { getDb } from '../db/client.js'
import { einstellungen } from '../db/schema.js'
import { config } from '../config/config.js'

export interface S3Ziel {
  /** Base URL without trailing slash, e.g. https://s3.eu-central-1.amazonaws.com */
  endpoint: string
  bucket: string
  region: string
  accessKeyId: string
  secretAccessKey: string
  /** Key prefix, empty or ending with '/'. */
  prefix: string
  keep: number
}

/** Builds the target from config; null = offsite copy not configured. */
export function s3ZielAusConfig(c: typeof config = config): S3Ziel | null {
  if (!c.BACKUP_S3_ENDPOINT || !c.BACKUP_S3_BUCKET) return null
  if (!c.BACKUP_S3_ACCESS_KEY_ID || !c.BACKUP_S3_SECRET_ACCESS_KEY) return null
  let prefix = c.BACKUP_S3_PREFIX.replace(/^\/+/, '')
  if (prefix !== '' && !prefix.endsWith('/')) prefix += '/'
  return {
    endpoint: c.BACKUP_S3_ENDPOINT.replace(/\/+$/, ''),
    bucket: c.BACKUP_S3_BUCKET,
    region: c.BACKUP_S3_REGION,
    accessKeyId: c.BACKUP_S3_ACCESS_KEY_ID,
    secretAccessKey: c.BACKUP_S3_SECRET_ACCESS_KEY,
    prefix,
    keep: c.BACKUP_S3_KEEP,
  }
}

// ---------- Signature V4 ----------

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

/** RFC 3986 encoding as required by SigV4 (encodeURIComponent misses !'()*). */
function uriEncode(s: string): string {
  return encodeURIComponent(s).replace(
    /[!'()*]/g,
    (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase(),
  )
}

/** Encodes every path segment, keeps the slashes. */
export function kanonischerPfad(pfad: string): string {
  return pfad.split('/').map(uriEncode).join('/')
}

function sha256Hex(s: string | Buffer): string {
  return createHash('sha256').update(s).digest('hex')
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest()
}

export interface SignaturAnfrage {
  method: string
  /** Unencoded absolute path, e.g. `/bucket/castel/x.zip`. */
  pfad: string
  query: Record<string, string>
  /** Must contain host, x-amz-date and x-amz-content-sha256. */
  headers: Record<string, string>
  payloadHash: string
  region: string
  accessKeyId: string
  secretAccessKey: string
}

/** Returns the Authorization header value for an S3 request (SigV4). */
export function signiere(a: SignaturAnfrage): string {
  const amzDate = a.headers['x-amz-date'] ?? a.headers['X-Amz-Date']
  if (!amzDate) throw new Error('x-amz-date fehlt')
  const datum = amzDate.slice(0, 8)
  const h = Object.entries(a.headers)
    .map(([k, v]) => [k.toLowerCase(), v.trim().replace(/\s+/g, ' ')] as const)
    .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
  const signedHeaders = h.map(([k]) => k).join(';')
  const query = Object.entries(a.query)
    .map(([k, v]) => [uriEncode(k), uriEncode(v)] as const)
    .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')
  const kanonisch = [
    a.method,
    kanonischerPfad(a.pfad),
    query,
    h.map(([k, v]) => `${k}:${v}\n`).join(''),
    signedHeaders,
    a.payloadHash,
  ].join('\n')
  const scope = `${datum}/${a.region}/s3/aws4_request`
  const zuSignieren = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(kanonisch)].join('\n')
  const kDate = hmac('AWS4' + a.secretAccessKey, datum)
  const kSigning = hmac(hmac(hmac(kDate, a.region), 's3'), 'aws4_request')
  const signatur = createHmac('sha256', kSigning).update(zuSignieren).digest('hex')
  return (
    `AWS4-HMAC-SHA256 Credential=${a.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signatur}`
  )
}

function amzJetzt(now: Date): string {
  return now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
}

async function anfrage(
  ziel: S3Ziel,
  method: 'GET' | 'PUT' | 'DELETE',
  key: string,
  query: Record<string, string>,
  body: { stream: () => Readable; bytes: number; sha256: string } | null,
): Promise<Response> {
  const url = new URL(ziel.endpoint)
  const basisPfad = url.pathname.replace(/\/+$/, '')
  const pfad = `${basisPfad}/${ziel.bucket}${key === '' ? '' : '/' + key}`
  const payloadHash = body?.sha256 ?? EMPTY_SHA256
  const headers: Record<string, string> = {
    host: url.host,
    'x-amz-date': amzJetzt(new Date()),
    'x-amz-content-sha256': payloadHash,
  }
  if (body) headers['content-length'] = String(body.bytes)
  headers.authorization = signiere({
    method,
    pfad,
    query,
    headers,
    payloadHash,
    region: ziel.region,
    accessKeyId: ziel.accessKeyId,
    secretAccessKey: ziel.secretAccessKey,
  })
  const qs = Object.entries(query)
    .map(([k, v]) => `${uriEncode(k)}=${uriEncode(v)}`)
    .join('&')
  const ziel_url = `${url.origin}${kanonischerPfad(pfad)}${qs ? '?' + qs : ''}`
  const init: RequestInit & { duplex?: 'half' } = {
    method,
    headers,
    signal: AbortSignal.timeout(30 * 60_000),
  }
  if (body) {
    init.body = Readable.toWeb(body.stream()) as unknown as ReadableStream
    init.duplex = 'half'
  }
  return await fetch(ziel_url, init)
}

async function fehlerText(res: Response): Promise<string> {
  const text = await res.text().catch(() => '')
  const code = /<Code>([^<]{1,100})<\/Code>/.exec(text)?.[1]
  return `S3 ${res.status}${code ? ' ' + code : ''}`
}

async function dateiSha256(pfad: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(pfad)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/** Uploads a local backup file as `<prefix><name>`. */
export async function ladeHoch(ziel: S3Ziel, pfad: string, name: string): Promise<string> {
  const key = ziel.prefix + name
  const bytes = statSync(pfad).size
  const sha256 = await dateiSha256(pfad)
  const res = await anfrage(
    ziel,
    'PUT',
    key,
    {},
    {
      stream: () => createReadStream(pfad),
      bytes,
      sha256,
    },
  )
  if (!res.ok) throw new Error(`Upload fehlgeschlagen: ${await fehlerText(res)}`)
  await res.arrayBuffer().catch(() => undefined)
  return key
}

export interface S3Objekt {
  key: string
  size: number
}

function xmlUnescape(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

/** Lists all objects under the prefix (ListObjectsV2, paginated). */
export async function listeExtern(ziel: S3Ziel): Promise<S3Objekt[]> {
  const out: S3Objekt[] = []
  let token: string | null = null
  for (let seite = 0; seite < 100; seite++) {
    const query: Record<string, string> = { 'list-type': '2', prefix: ziel.prefix }
    if (token) query['continuation-token'] = token
    const res = await anfrage(ziel, 'GET', '', query, null)
    if (!res.ok) throw new Error(`Liste fehlgeschlagen: ${await fehlerText(res)}`)
    const xml = await res.text()
    for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const block = m[1] ?? ''
      const key = /<Key>([\s\S]*?)<\/Key>/.exec(block)?.[1]
      const size = /<Size>(\d+)<\/Size>/.exec(block)?.[1]
      if (key !== undefined) out.push({ key: xmlUnescape(key), size: Number(size ?? 0) })
    }
    const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml)
    token = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1] ?? null
    if (!truncated || !token) break
    token = xmlUnescape(token)
  }
  return out
}

const BACKUP_NAME_RE = /^castel-backup-[A-Za-z0-9._-]{1,80}\.zip$/

/**
 * Keeps the newest `ziel.keep` backups under the prefix and deletes the
 * rest. The file names carry an ISO timestamp, so the name order is the
 * age order. Objects that are not castel backups are never touched.
 */
export async function rotiereExtern(ziel: S3Ziel): Promise<string[]> {
  const backups = (await listeExtern(ziel))
    .filter(
      (o) => o.key.startsWith(ziel.prefix) && BACKUP_NAME_RE.test(o.key.slice(ziel.prefix.length)),
    )
    .map((o) => o.key)
    .sort()
    .reverse()
  const weg = backups.slice(ziel.keep)
  for (const key of weg) {
    const res = await anfrage(ziel, 'DELETE', key, {}, null)
    if (!res.ok && res.status !== 404) {
      throw new Error(`Löschen fehlgeschlagen: ${await fehlerText(res)}`)
    }
    await res.arrayBuffer().catch(() => undefined)
  }
  return weg
}

// ---------- Status (in einstellungen, survives restarts) ----------

const STATUS_KEY = 'backup.extern.letzter'
const DOWNLOAD_KEY = 'backup.letzterDownload'

export interface ExternStatus {
  ok: boolean
  at: string
  key?: string
  fehler?: string
}

async function schreibe(key: string, value: string): Promise<void> {
  await getDb().execute(sql`
    INSERT INTO einstellungen (key, user_id, value, geaendert_am)
    VALUES (${key}, NULL, ${value}, NOW())
    ON CONFLICT (key) WHERE (user_id IS NULL) DO UPDATE
      SET value = EXCLUDED.value,
          geaendert_am = EXCLUDED.geaendert_am
  `)
}

async function lese(key: string): Promise<string | null> {
  const rows = await getDb()
    .select({ value: einstellungen.value })
    .from(einstellungen)
    .where(and(eq(einstellungen.key, key), isNull(einstellungen.userId)))
    .limit(1)
  return rows[0]?.value ?? null
}

export async function leseExternStatus(): Promise<ExternStatus | null> {
  const raw = await lese(STATUS_KEY)
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as ExternStatus
    return typeof v.ok === 'boolean' && typeof v.at === 'string' ? v : null
  } catch {
    return null
  }
}

/** Remembers the last download of a backup file (hint without offsite copy). */
export async function merkeDownload(now: Date = new Date()): Promise<void> {
  await schreibe(DOWNLOAD_KEY, now.toISOString())
}

export async function leseLetztenDownload(): Promise<string | null> {
  return await lese(DOWNLOAD_KEY)
}

type Log = { info: (...a: unknown[]) => void; error: (...a: unknown[]) => void }

/**
 * Copies a freshly written backup offsite, if configured. Never throws:
 * a failed upload must not turn a successful local backup into a failure.
 * The result is stored for the status display.
 */
export async function sichereExtern(
  pfad: string,
  name: string,
  log: Log,
  ziel: S3Ziel | null = s3ZielAusConfig(),
): Promise<ExternStatus | null> {
  if (!ziel) return null
  const at = new Date().toISOString()
  let status: ExternStatus
  try {
    const key = await ladeHoch(ziel, pfad, name)
    const geloescht = await rotiereExtern(ziel)
    log.info({ key, geloescht: geloescht.length }, '[backup-extern] hochgeladen')
    status = { ok: true, at, key }
  } catch (e) {
    const fehler = e instanceof Error ? e.message : String(e)
    log.error({ err: e }, '[backup-extern] fehlgeschlagen')
    status = { ok: false, at, fehler }
  }
  await schreibe(STATUS_KEY, JSON.stringify(status)).catch((e: unknown) =>
    log.error({ err: e }, '[backup-extern] Status nicht gespeichert'),
  )
  return status
}
