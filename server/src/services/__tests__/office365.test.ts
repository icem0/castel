// Office 365 via Microsoft Graph: token flow, request shape, token reuse,
// and readable errors that never contain the client secret.

import { describe, expect, it } from 'vitest'
import {
  Office365Fehler,
  Office365Transport,
  sendeFehlerText,
  tokenFehlerText,
} from '../office365.js'

const ZUGANG = {
  tenantId: 'contoso.onmicrosoft.com',
  clientId: '11111111-2222-3333-4444-555555555555',
  clientSecret: 'Sehr~Geheimes.Client-Secret',
}

interface Aufruf {
  url: string
  init: RequestInit
}

function fakeFetch(antworten: Array<{ status: number; body?: unknown }>) {
  const aufrufe: Aufruf[] = []
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    aufrufe.push({ url: String(url), init: init ?? {} })
    const a = antworten.shift()
    if (!a) throw new Error('unerwarteter Aufruf')
    return new Response(a.body === undefined ? null : JSON.stringify(a.body), { status: a.status })
  }) as typeof fetch
  return { f, aufrufe }
}

const TOKEN_OK = { status: 200, body: { access_token: 'tok-1', expires_in: 3599 } }
const MAIL = {
  from: 'Castel Lager <lager@contoso.com>',
  to: ['a@contoso.com', 'b@contoso.com'],
  subject: 'Betreff',
  text: 'Hallo',
}

describe('Office365Transport', () => {
  it('holt ein Token und sendet über Graph an das Absender-Postfach', async () => {
    const { f, aufrufe } = fakeFetch([TOKEN_OK, { status: 202 }])
    await new Office365Transport(ZUGANG, f).sendMail(MAIL)

    expect(aufrufe[0]?.url).toBe(
      'https://login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0/token',
    )
    const form = new URLSearchParams(String(aufrufe[0]?.init.body))
    expect(form.get('grant_type')).toBe('client_credentials')
    expect(form.get('scope')).toBe('https://graph.microsoft.com/.default')
    expect(form.get('client_id')).toBe(ZUGANG.clientId)

    expect(aufrufe[1]?.url).toBe(
      'https://graph.microsoft.com/v1.0/users/lager%40contoso.com/sendMail',
    )
    expect((aufrufe[1]?.init.headers as Record<string, string>).authorization).toBe('Bearer tok-1')
    const body = JSON.parse(String(aufrufe[1]?.init.body))
    expect(body.message.subject).toBe('Betreff')
    expect(body.message.body).toEqual({ contentType: 'Text', content: 'Hallo' })
    expect(body.message.toRecipients).toHaveLength(2)
    expect(body.message.from.emailAddress).toEqual({
      name: 'Castel Lager',
      address: 'lager@contoso.com',
    })
    expect(body.saveToSentItems).toBe(false)
  })

  it('nutzt das Token für weitere Mails wieder', async () => {
    const { f, aufrufe } = fakeFetch([TOKEN_OK, { status: 202 }, { status: 202 }])
    const t = new Office365Transport(ZUGANG, f)
    await t.sendMail(MAIL)
    await t.sendMail(MAIL)
    expect(aufrufe.filter((a) => a.url.includes('/token'))).toHaveLength(1)
  })

  it('holt bei 401 einmal ein neues Token', async () => {
    const { f, aufrufe } = fakeFetch([
      TOKEN_OK,
      { status: 401, body: { error: { code: 'InvalidAuthenticationToken' } } },
      { status: 200, body: { access_token: 'tok-2', expires_in: 3599 } },
      { status: 202 },
    ])
    await new Office365Transport(ZUGANG, f).sendMail(MAIL)
    expect((aufrufe[3]?.init.headers as Record<string, string>).authorization).toBe('Bearer tok-2')
  })

  it('falsches Secret: verständliche Meldung ohne das Secret', async () => {
    const { f } = fakeFetch([
      {
        status: 401,
        body: {
          error: 'invalid_client',
          error_codes: [7000215],
          error_description: 'AADSTS7000215: Invalid client secret provided.',
        },
      },
    ])
    const err = await new Office365Transport(ZUGANG, f).sendMail(MAIL).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Office365Fehler)
    expect((err as Error).message).toContain('Clientschlüssel ist falsch')
    expect((err as Error).message).not.toContain(ZUGANG.clientSecret)
  })

  it('fehlende Berechtigung beim Senden', async () => {
    const { f } = fakeFetch([
      TOKEN_OK,
      { status: 403, body: { error: { code: 'ErrorAccessDenied' } } },
    ])
    const err = await new Office365Transport(ZUGANG, f).sendMail(MAIL).catch((e: unknown) => e)
    expect((err as Error).message).toContain('Mail.Send')
  })

  it('Netzfehler wird als nicht erreichbar gemeldet', async () => {
    const f = (async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
    }) as typeof fetch
    const err = await new Office365Transport(ZUGANG, f).sendMail(MAIL).catch((e: unknown) => e)
    expect((err as Error).message).toContain(
      'login.microsoftonline.com nicht erreichbar (ENOTFOUND)',
    )
  })
})

describe('Fehlertexte', () => {
  it('ordnet AADSTS-Codes zu', () => {
    expect(tokenFehlerText(400, { error_codes: [7000222] }).message).toContain('abgelaufen')
    expect(tokenFehlerText(400, { error_codes: [700016] }).message).toContain('Client-ID')
    expect(tokenFehlerText(400, { error_codes: [90002] }).message).toContain('Tenant')
    expect(tokenFehlerText(500, null).message).toContain('HTTP 500')
  })

  it('ordnet Graph-Fehler zu', () => {
    expect(
      sendeFehlerText(404, { error: { code: 'ErrorInvalidUser' } }, 'x@y.de').message,
    ).toContain('x@y.de nicht gefunden')
    expect(
      sendeFehlerText(400, { error: { code: 'MailboxNotEnabledForRESTAPI' } }, 'x@y.de').message,
    ).toContain('Exchange-Online-Lizenz')
    expect(sendeFehlerText(429, null, 'x@y.de').message).toContain('drosselt')
  })
})
