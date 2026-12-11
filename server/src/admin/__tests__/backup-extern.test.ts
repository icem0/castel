// Offsite backup copy (backup-extern.ts).
//
// * signiere(): known-answer vectors from the AWS documentation
//   ("Signature Calculations for the Authorization Header: Transferring
//   Payload in a Single Chunk"). If these pass, the signature matches
//   what S3 computes.
// * ladeHoch/listeExtern/rotiereExtern: against an in-process fake S3
//   that speaks the same path-style protocol and checks every request
//   for a valid signature over what actually arrived.

import { createServer, type IncomingMessage, type Server } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  kanonischerPfad,
  ladeHoch,
  listeExtern,
  rotiereExtern,
  s3ZielAusConfig,
  signiere,
  type S3Ziel,
} from '../backup-extern.js'
import { config } from '../../config/config.js'

const AWS = {
  region: 'us-east-1',
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
}
const LEER = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const HOST = 'examplebucket.s3.amazonaws.com'
const DATUM = '20130524T000000Z'

function signatur(auth: string): string {
  return /Signature=([0-9a-f]{64})$/.exec(auth)?.[1] ?? ''
}

describe('signiere (AWS-Testvektoren)', () => {
  it('GET Object mit Range', () => {
    const auth = signiere({
      ...AWS,
      method: 'GET',
      pfad: '/test.txt',
      query: {},
      headers: {
        host: HOST,
        range: 'bytes=0-9',
        'x-amz-content-sha256': LEER,
        'x-amz-date': DATUM,
      },
      payloadHash: LEER,
    })
    expect(auth).toContain('Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request')
    expect(auth).toContain('SignedHeaders=host;range;x-amz-content-sha256;x-amz-date')
    expect(signatur(auth)).toBe('f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41')
  })

  it('PUT Object mit Sonderzeichen im Pfad', () => {
    const hash = createHash('sha256').update('Welcome to Amazon S3.').digest('hex')
    const auth = signiere({
      ...AWS,
      method: 'PUT',
      pfad: '/test$file.text',
      query: {},
      headers: {
        date: 'Fri, 24 May 2013 00:00:00 GMT',
        host: HOST,
        'x-amz-content-sha256': hash,
        'x-amz-date': DATUM,
        'x-amz-storage-class': 'REDUCED_REDUNDANCY',
      },
      payloadHash: hash,
    })
    expect(signatur(auth)).toBe('98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd')
  })

  it('GET Bucket lifecycle (Query ohne Wert)', () => {
    const auth = signiere({
      ...AWS,
      method: 'GET',
      pfad: '/',
      query: { lifecycle: '' },
      headers: { host: HOST, 'x-amz-content-sha256': LEER, 'x-amz-date': DATUM },
      payloadHash: LEER,
    })
    expect(signatur(auth)).toBe('fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543')
  })

  it('GET Bucket list objects (Query sortiert)', () => {
    const auth = signiere({
      ...AWS,
      method: 'GET',
      pfad: '/',
      query: { prefix: 'J', 'max-keys': '2' },
      headers: { host: HOST, 'x-amz-content-sha256': LEER, 'x-amz-date': DATUM },
      payloadHash: LEER,
    })
    expect(signatur(auth)).toBe('34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7')
  })

  it('kodiert Pfadsegmente, laesst Schraegstriche stehen', () => {
    expect(kanonischerPfad('/b/castel/a b(1).zip')).toBe('/b/castel/a%20b%281%29.zip')
  })
})

describe('s3ZielAusConfig', () => {
  const basis = {
    ...config,
    BACKUP_S3_ENDPOINT: 'https://s3.example.com/',
    BACKUP_S3_BUCKET: 'b',
    BACKUP_S3_ACCESS_KEY_ID: 'k',
    BACKUP_S3_SECRET_ACCESS_KEY: 's',
    BACKUP_S3_PREFIX: 'castel',
  }

  it('ist aus, solange etwas fehlt', () => {
    expect(s3ZielAusConfig({ ...basis, BACKUP_S3_BUCKET: undefined })).toBeNull()
    expect(s3ZielAusConfig({ ...basis, BACKUP_S3_SECRET_ACCESS_KEY: undefined })).toBeNull()
  })

  it('normalisiert Endpoint und Praefix', () => {
    const z = s3ZielAusConfig(basis)
    expect(z?.endpoint).toBe('https://s3.example.com')
    expect(z?.prefix).toBe('castel/')
  })
})

// ---------- Fake S3 ----------

type Objekt = { body: Buffer }
const objekte = new Map<string, Objekt>()
const fehler: string[] = []
let server: Server
let ziel: S3Ziel

function lies(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const teile: Buffer[] = []
    req.on('data', (c: Buffer) => teile.push(c))
    req.on('end', () => resolve(Buffer.concat(teile)))
    req.on('error', reject)
  })
}

function pruefeSignatur(req: IncomingMessage, body: Buffer): boolean {
  const auth = String(req.headers.authorization ?? '')
  const signed = /SignedHeaders=([^,]+)/.exec(auth)?.[1]?.split(';') ?? []
  const headers: Record<string, string> = {}
  for (const h of signed) headers[h] = String(req.headers[h] ?? '')
  const hash = createHash('sha256').update(body).digest('hex')
  if (headers['x-amz-content-sha256'] !== hash) return false
  const url = new URL(req.url ?? '/', 'http://x')
  const query: Record<string, string> = {}
  url.searchParams.forEach((v, k) => (query[k] = v))
  const erwartet = signiere({
    ...AWS,
    accessKeyId: ziel.accessKeyId,
    secretAccessKey: ziel.secretAccessKey,
    region: ziel.region,
    method: req.method ?? 'GET',
    pfad: decodeURIComponent(url.pathname),
    query,
    headers,
    payloadHash: hash,
  })
  return erwartet === auth
}

beforeAll(async () => {
  server = createServer((req, res) => {
    void (async () => {
      const body = await lies(req)
      if (!pruefeSignatur(req, body)) {
        fehler.push(`${req.method} ${req.url}`)
        res.writeHead(403).end('<Error><Code>SignatureDoesNotMatch</Code></Error>')
        return
      }
      const url = new URL(req.url ?? '/', 'http://x')
      const [, bucket, ...rest] = decodeURIComponent(url.pathname).split('/')
      const key = rest.join('/')
      if (bucket !== 'castel-bucket') {
        res.writeHead(404).end('<Error><Code>NoSuchBucket</Code></Error>')
        return
      }
      if (req.method === 'PUT') {
        objekte.set(key, { body })
        res.writeHead(200).end()
      } else if (req.method === 'DELETE') {
        objekte.delete(key)
        res.writeHead(204).end()
      } else if (req.method === 'GET' && key === '') {
        const prefix = url.searchParams.get('prefix') ?? ''
        const start = Number(url.searchParams.get('continuation-token') ?? 0)
        const keys = [...objekte.keys()].filter((k) => k.startsWith(prefix)).sort()
        const seite = keys.slice(start, start + 2)
        const weiter = start + 2 < keys.length
        res
          .writeHead(200, { 'content-type': 'application/xml' })
          .end(
            `<?xml version="1.0"?><ListBucketResult>` +
              seite
                .map(
                  (k) =>
                    `<Contents><Key>${k.replace(/&/g, '&amp;')}</Key><Size>${objekte.get(k)?.body.length}</Size></Contents>`,
                )
                .join('') +
              `<IsTruncated>${weiter}</IsTruncated>` +
              (weiter ? `<NextContinuationToken>${start + 2}</NextContinuationToken>` : '') +
              `</ListBucketResult>`,
          )
      } else {
        res.writeHead(400).end()
      }
    })()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  ziel = {
    endpoint: `http://127.0.0.1:${port}`,
    bucket: 'castel-bucket',
    region: 'eu-central-1',
    accessKeyId: 'test-key',
    secretAccessKey: 'test-secret',
    prefix: 'castel/',
    keep: 2,
  }
})

afterAll(() => {
  server.close()
})

beforeEach(() => {
  objekte.clear()
  fehler.length = 0
})

function datei(name: string, inhalt: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'castel-s3-'))
  const pfad = join(dir, name)
  writeFileSync(pfad, inhalt)
  return pfad
}

describe('Upload und Rotation gegen Fake-S3', () => {
  it('laedt die Datei signiert unter dem Praefix hoch', async () => {
    const name = 'castel-backup-2026-12-01T03-00-00-000Z.zip'
    const key = await ladeHoch(ziel, datei(name, 'PK zip inhalt'), name)
    expect(key).toBe(`castel/${name}`)
    expect(objekte.get(key)?.body.toString()).toBe('PK zip inhalt')
    expect(fehler).toEqual([])
  })

  it('listet ueber mehrere Seiten', async () => {
    for (const k of ['castel/a', 'castel/b', 'castel/c', 'anders/d']) {
      objekte.set(k, { body: Buffer.from('x') })
    }
    const liste = await listeExtern(ziel)
    expect(liste.map((o) => o.key)).toEqual(['castel/a', 'castel/b', 'castel/c'])
  })

  it('behaelt die neuesten Backups und rührt fremde Objekte nicht an', async () => {
    const tage = ['01', '02', '03', '04']
    for (const t of tage) {
      objekte.set(`castel/castel-backup-2026-12-${t}T03-00-00-000Z.zip`, { body: Buffer.from(t) })
    }
    objekte.set('castel/notiz.txt', { body: Buffer.from('bleibt') })
    objekte.set('anderes/castel-backup-2026-01-01T00-00-00-000Z.zip', { body: Buffer.from('x') })
    const weg = await rotiereExtern(ziel)
    expect(weg.sort()).toEqual([
      'castel/castel-backup-2026-12-01T03-00-00-000Z.zip',
      'castel/castel-backup-2026-12-02T03-00-00-000Z.zip',
    ])
    expect([...objekte.keys()].sort()).toEqual([
      'anderes/castel-backup-2026-01-01T00-00-00-000Z.zip',
      'castel/castel-backup-2026-12-03T03-00-00-000Z.zip',
      'castel/castel-backup-2026-12-04T03-00-00-000Z.zip',
      'castel/notiz.txt',
    ])
    expect(fehler).toEqual([])
  })

  it('meldet einen falschen Schluessel als Fehler mit S3-Code', async () => {
    const name = 'castel-backup-x.zip'
    await expect(ladeHoch({ ...ziel, bucket: 'falsch' }, datei(name, 'x'), name)).rejects.toThrow(
      'S3 404 NoSuchBucket',
    )
  })
})
