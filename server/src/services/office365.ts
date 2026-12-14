// Office 365 / Microsoft 365 mail through Microsoft Graph.
//
// Why Graph and not SMTP AUTH with XOAUTH2: Microsoft is retiring Basic auth
// for SMTP AUTH in Exchange Online, and SMTP AUTH with an app token needs
// SMTP AUTH enabled per mailbox plus a service principal registered in
// Exchange PowerShell. Graph `sendMail` only needs an Entra ID app with the
// application permission `Mail.Send` and admin consent, talks plain HTTPS
// (443), and needs no extra dependency (Node's fetch).
//
// Flow: client credentials -> access token (cached until shortly before it
// expires) -> POST /users/{mailbox}/sendMail. The client secret and the
// token never appear in logs, errors or API responses.

import type { MailNachricht, MailTransport } from './mail.js'
import { zerlegeAbsender } from './smtp-einstellung.js'

export interface Office365Zugang {
  tenantId: string
  clientId: string
  clientSecret: string
}

type Fetch = typeof fetch

const LOGIN = 'https://login.microsoftonline.com'
const GRAPH = 'https://graph.microsoft.com/v1.0'
const TIMEOUT_MS = 30_000

/** Error with a short German text for the admin UI; never carries secrets. */
export class Office365Fehler extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message)
    this.name = 'Office365Fehler'
  }
}

// ---------- Error texts ----------

/** Maps Entra ID (AADSTS) token errors to an explanation. */
export function tokenFehlerText(status: number, body: unknown): Office365Fehler {
  const b = (body ?? {}) as { error?: unknown; error_codes?: unknown; error_description?: unknown }
  const codes = Array.isArray(b.error_codes) ? b.error_codes.map(String) : []
  const desc = typeof b.error_description === 'string' ? b.error_description : ''
  const hat = (c: string) => codes.includes(c) || desc.includes(`AADSTS${c}`)
  const aadsts = codes[0]
    ? `AADSTS${codes[0]}`
    : typeof b.error === 'string'
      ? b.error
      : `HTTP ${status}`
  if (hat('7000222')) {
    return new Office365Fehler(
      'Office 365: Der geheime Clientschlüssel ist abgelaufen. In Entra ID einen neuen anlegen und hier eintragen.',
      aadsts,
    )
  }
  if (hat('7000215') || hat('7000216')) {
    return new Office365Fehler(
      'Office 365: Der geheime Clientschlüssel ist falsch. Den Wert (nicht die Geheimnis-ID) aus Entra ID eintragen.',
      aadsts,
    )
  }
  if (hat('700016')) {
    return new Office365Fehler(
      'Office 365: Keine App mit dieser Client-ID in diesem Tenant gefunden.',
      aadsts,
    )
  }
  if (hat('90002') || hat('900023') || hat('90013')) {
    return new Office365Fehler(
      'Office 365: Tenant nicht gefunden. Verzeichnis-ID (Tenant-ID) prüfen.',
      aadsts,
    )
  }
  if (hat('700024') || hat('7000112')) {
    return new Office365Fehler('Office 365: Die App ist deaktiviert oder nicht zugelassen.', aadsts)
  }
  return new Office365Fehler(
    `Office 365: Anmeldung bei Microsoft fehlgeschlagen (${aadsts}).`,
    aadsts,
  )
}

/** Maps Graph sendMail errors to an explanation. */
export function sendeFehlerText(status: number, body: unknown, postfach: string): Office365Fehler {
  const err = ((body ?? {}) as { error?: { code?: unknown } }).error
  const code = typeof err?.code === 'string' ? err.code : `HTTP ${status}`
  if (status === 401 || status === 403 || code === 'ErrorAccessDenied') {
    return new Office365Fehler(
      'Office 365: Keine Berechtigung zum Senden. Der App fehlt die Anwendungsberechtigung „Mail.Send“ (Microsoft Graph) mit Administratorzustimmung, oder eine Zugriffsrichtlinie sperrt dieses Postfach.',
      code,
    )
  }
  if (status === 404 || code === 'ErrorInvalidUser' || code === 'ResourceNotFound') {
    return new Office365Fehler(
      `Office 365: Postfach ${postfach} nicht gefunden. Absender muss ein bestehendes Postfach im Tenant sein.`,
      code,
    )
  }
  if (code === 'MailboxNotEnabledForRESTAPI' || code === 'MailboxNotHostedInExchangeOnline') {
    return new Office365Fehler(
      `Office 365: Postfach ${postfach} hat keine Exchange-Online-Lizenz oder liegt nicht in Exchange Online.`,
      code,
    )
  }
  if (code === 'ErrorSendAsDenied') {
    return new Office365Fehler(
      'Office 365: Senden im Namen dieser Adresse ist nicht erlaubt.',
      code,
    )
  }
  if (status === 429) {
    return new Office365Fehler(
      'Office 365: Zu viele Anfragen, Microsoft drosselt. Später erneut versuchen.',
      code,
    )
  }
  if (status === 400) {
    return new Office365Fehler(
      `Office 365: Microsoft hat die Mail abgelehnt (${code}). Empfänger und Absender prüfen.`,
      code,
    )
  }
  return new Office365Fehler(`Office 365: Versand fehlgeschlagen (${code}).`, code)
}

function netzFehler(err: unknown, ziel: string): Office365Fehler {
  const e = err as { name?: unknown; cause?: { code?: unknown } }
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
    return new Office365Fehler(
      `Office 365: Keine Antwort von ${ziel} (Zeitüberschreitung).`,
      'TIMEOUT',
    )
  }
  const code = typeof e?.cause?.code === 'string' ? e.cause.code : 'NETZ'
  return new Office365Fehler(
    `Office 365: ${ziel} nicht erreichbar (${code}). Ausgehendes HTTPS (Port 443) vom Server prüfen.`,
    code,
  )
}

async function json(r: Response): Promise<unknown> {
  try {
    return await r.json()
  } catch {
    return null
  }
}

// ---------- Token ----------

interface Token {
  wert: string
  bis: number
}

/** Fetches an app-only token for Microsoft Graph (client credentials). */
export async function holeToken(z: Office365Zugang, f: Fetch = fetch): Promise<Token> {
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: z.clientId,
    client_secret: z.clientSecret,
    scope: 'https://graph.microsoft.com/.default',
  })
  let r: Response
  try {
    r = await f(`${LOGIN}/${encodeURIComponent(z.tenantId)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (err) {
    throw netzFehler(err, 'login.microsoftonline.com')
  }
  const b = await json(r)
  if (!r.ok) throw tokenFehlerText(r.status, b)
  const t = b as { access_token?: unknown; expires_in?: unknown }
  if (typeof t?.access_token !== 'string') {
    throw new Office365Fehler(
      'Office 365: Microsoft hat kein Zugriffstoken geliefert.',
      'KEIN_TOKEN',
    )
  }
  const sekunden = typeof t.expires_in === 'number' ? t.expires_in : Number(t.expires_in) || 3600
  // Renew one minute early.
  return { wert: t.access_token, bis: Date.now() + Math.max(60, sekunden - 60) * 1000 }
}

// ---------- Transport ----------

/**
 * MailTransport for Graph. One instance per saved configuration (mail.ts
 * rebuilds it after every save), so the cached token never outlives the
 * credentials it was issued for.
 */
export class Office365Transport implements MailTransport {
  private token: Token | null = null

  constructor(
    private readonly zugang: Office365Zugang,
    private readonly f: Fetch = fetch,
  ) {}

  private async gueltigesToken(): Promise<string> {
    if (!this.token || this.token.bis <= Date.now()) {
      this.token = await holeToken(this.zugang, this.f)
    }
    return this.token.wert
  }

  async sendMail(n: MailNachricht): Promise<void> {
    const { name, adresse } = zerlegeAbsender(n.from)
    const nachricht = {
      message: {
        subject: n.subject,
        body: { contentType: 'Text', content: n.text },
        toRecipients: n.to.map((a) => ({ emailAddress: { address: a } })),
        from: { emailAddress: name ? { name, address: adresse } : { address: adresse } },
      },
      saveToSentItems: false,
    }
    const url = `${GRAPH}/users/${encodeURIComponent(adresse)}/sendMail`
    let r: Response
    for (let versuch = 0; ; versuch++) {
      const token = await this.gueltigesToken()
      try {
        r = await this.f(url, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify(nachricht),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        })
      } catch (err) {
        throw netzFehler(err, 'graph.microsoft.com')
      }
      // A token revoked early: fetch a fresh one once.
      if (r.status === 401 && versuch === 0) {
        this.token = null
        continue
      }
      break
    }
    if (r.status === 202 || r.ok) return
    throw sendeFehlerText(r.status, await json(r), adresse)
  }
}
