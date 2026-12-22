// Auth-Store: Server-first mit Offline-Fallback.
//
// Login-Flow:
//   1. Versuch gegen POST /api/auth/login
//   2. Bei Erfolg: JWT speichern, PBKDF2-Hash der Credentials für Offline-Fallback speichern
//   3. Bei Netzwerk-Fehler (kein Response): Offline-Fallback versuchen
//   4. Wenn auch das fehlschlägt → User-Fehler "offline und nicht gecached"
//
// Logout: löscht JWT und Session, lässt aber Credential-Cache intakt (für späteres Offline-Login).

import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { ApiError, apiFetch, getApiBaseUrl, setGlobalToken, setOn401Handler } from '../auth/api'
import { checkDeviceReset } from '../services/sync/worker'
import { erneuereToken, jwtAblauf, jwtIstFrisch, setTokenListener } from '../auth/refresh'
import { AuthError } from '../auth/errors'
import {
  credLesen,
  credSchreiben,
  jwtLesen,
  jwtSchreiben,
  offlineLoginMoeglich,
  sessionLesen,
  sessionSchreiben,
  type SessionInfo,
} from '../auth/session'
import { hasheText, webCryptoVerfuegbar } from '../auth/crypto'
import { insecureHttpErlaubt } from '../auth/runtime-config'
import {
  aendereEigenesPasswortServer,
  aendereAnzeigenameServer,
  aendereRollenServer,
  loescheUserServer,
  holeAktiveUserliste,
  holeEigenesUser,
  holeSetupStatus,
  legeUserAnServer,
  setzeAktivServer,
  setzePasswortServer,
  type LoginAntwort,
  type UserDto,
} from '../auth/users'
import {
  berechtigungenFuer,
  normalisiereRollen,
  type Permission,
  type Rolle,
} from '../domain/rollen'

export interface LoginOptions {
  /** Wenn true: bei Netzwerk-Fehler den lokalen PBKDF2-Cache verwenden. */
  offlineFallback?: boolean
  /**
   * "Angemeldet bleiben" (default true): the server sets a persistent
   * refresh cookie, the device stays signed in for months while in use.
   */
  geraetMerken?: boolean
}

/** Renew the JWT proactively when it has less than this left. */
const ERNEUERN_VOR_ABLAUF_MS = 2 * 60 * 60 * 1000
/** How often an open app checks its JWT. */
const PRUEF_INTERVALL_MS = 10 * 60 * 1000

export const useAuthStore = defineStore('auth', () => {
  // ---------- State ----------
  const session = ref<SessionInfo | null>(sessionLesen())
  const istAngemeldet = computed(() => session.value !== null && jwtLesen() !== null)
  /**
   * Rollen-Stack des eingeloggten Users. Aeltere Sessions kennen nur die
   * Einzelrolle — daraus wird der Stack abgeleitet.
   */
  const rollen = computed<Rolle[]>(() => {
    if (!session.value) return []
    if (session.value.rollen && session.value.rollen.length > 0) {
      return normalisiereRollen(session.value.rollen)
    }
    return normalisiereRollen(session.value.rolle)
  })
  const istAdmin = computed(() => rollen.value.includes('admin'))
  /**
   * Legacy-Einzelrolle ('admin' | 'user') — fuer Anzeigen, die nur eine
   * Rolle kennen. Die echte Berechtigungsfrage stellt `hat()`.
   */
  const rolle = computed<'admin' | 'user' | null>(() => {
    if (!session.value) return null
    return istAdmin.value ? 'admin' : 'user'
  })
  /**
   * Effektive Berechtigungen. Normalerweise liefert der Server die fertige
   * Liste (Login / `/api/auth/me`); fehlt sie (Session aus einer aelteren
   * Version), wird sie lokal aus der Matrix berechnet.
   */
  const berechtigungen = computed<Permission[]>(() => {
    const serverListe = session.value?.berechtigungen
    if (serverListe && serverListe.length > 0) return serverListe
    return berechtigungenFuer(rollen.value)
  })
  /** true, wenn der User die Berechtigung hat. */
  function hat(berechtigung: Permission): boolean {
    return berechtigungen.value.includes(berechtigung)
  }
  const userId = computed(() => session.value?.userId ?? null)
  const email = computed(() => session.value?.email ?? null)
  const anzeigename = computed(() => session.value?.anzeigename ?? '')
  // Author name written into bookings. Never empty: users created before
  // display names became mandatory have `anzeigename = ''`, so fall back to
  // the e-mail (then user id) instead of the meaningless literal 'unbekannt'.
  const erstelltVon = computed(() => {
    const name = session.value?.anzeigename?.trim()
    if (name) return name
    const mail = session.value?.email?.trim()
    if (mail) return mail
    return session.value?.userId ?? 'unbekannt'
  })
  const mussPasswortAendern = computed(() => session.value?.mustChangePassword === true)

  // Server-User-State:
  //   null  = unbekannt (Boot oder Server nicht erreichbar)
  //   true  = Server hat mindestens einen User (normaler Login-Modus)
  //   false = Server meldet setupRequired (DB leer, Setup-Modus noetig)
  // Wichtig: ein Netzwerk-Fehler darf NICHT zu `false` fuehren, sonst
  // wuerde Offline-Boot in den Setup-Modus rutschen und offline Login
  // unmoeglich machen. Wir setzen den State daher nur bei ERFOLGREICHER
  // Server-Antwort und lassen ihn sonst unveraendert.
  const serverHatUser = ref<boolean | null>(null)

  async function pruefeServerUserState(): Promise<boolean | null> {
    try {
      const status = await holeSetupStatus()
      const next = !status.setupRequired
      serverHatUser.value = next
      return next
    } catch {
      // Server nicht erreichbar oder API-Fehler — State bewusst NICHT
      // auf false setzen. Bleibt auf dem letzten bekannten Wert
      // (typischerweise null beim ersten Boot).
      return serverHatUser.value
    }
  }

  // ---------- Login ----------

  async function anmelden(
    emailInput: string,
    passwort: string,
    opts: LoginOptions = {},
  ): Promise<void> {
    const trimmedEmail = emailInput.trim().toLowerCase()
    if (!trimmedEmail) {
      throw new AuthError('auth.email.required', 'E-Mail erforderlich')
    }
    if (!passwort) {
      throw new AuthError('auth.password.required', 'Passwort erforderlich')
    }

    // HTTP mode without HTTPS: SubtleCrypto is missing in insecure browser
    // contexts (http:// on an IP). The login itself would work, but without
    // an explicit operator opt-in the app must not silently slip into a
    // degraded mode — the user gets a clear, actionable message instead.
    if (!webCryptoVerfuegbar() && !insecureHttpErlaubt()) {
      throw new AuthError(
        'auth.insecure_context',
        'Diese Installation laeuft ohne HTTPS. Bitte HTTPS einrichten oder ALLOW_INSECURE_HTTP=true setzen.',
      )
    }

    let serverAntwort: LoginAntwort | null = null
    let netzwerkFehler: unknown = null

    try {
      serverAntwort = await apiFetch<LoginAntwort>('/api/auth/login', {
        method: 'POST',
        body: {
          email: trimmedEmail,
          password: passwort,
          geraetMerken: opts.geraetMerken !== false,
        },
        noLogoutOn401: true,
      })
    } catch (e) {
      // Wenn Server sagt "401", ist das ein echter Auth-Fehler — kein Netzwerkproblem.
      // Wir unterscheiden über ApiError vs. sonstiges (fetch-Failure, DNS-Fehler,
      // CORS, etc.). Letzteres ist "Server nicht erreichbar" — egal welcher konkrete
      // Grund (z. B. "getaddrinfo ENOTFOUND db" aus dem Reverse-Proxy / Dev-Stack).
      if (e instanceof ApiError) {
        // Server hat geantwortet, aber mit Auth-Fehler. Wir geben die
        // Server-Message 1:1 weiter, damit z. B. "falsches Passwort"
        // oder "Account deaktiviert" in der vom Server gelieferten Sprache
        // erscheint (Server liefert DE).
        throw new AuthError('auth.unknown', e.message)
      }
      netzwerkFehler = e
    }

    if (serverAntwort) {
      jwtSchreiben(serverAntwort.token)
      setGlobalToken(serverAntwort.token)
      // Erfolgreicher Server-Login: Server hat definitiv einen User.
      serverHatUser.value = true

      // Offline cache: store the PBKDF2 hash of the credentials.
      // The cache is OPTIONAL (it enables offline login). If hashing fails —
      // e.g. because SubtleCrypto is missing in an insecure context — the
      // successful server login must NOT fail because of it.
      try {
        const hashed = await hasheText(passwort)
        credSchreiben({
          email: trimmedEmail,
          passwordHash: hashed.hash,
          salt: hashed.salt,
          iterations: hashed.iterations,
          cachedAt: new Date().toISOString(),
        })
      } catch {
        // No offline cache — the login still succeeds.
      }

      // JWT-Expiry aus dem Token dekodieren (Base64-URL, ohne Validierung)
      const jwtExpiresAt =
        parseJwtExpiry(serverAntwort.token)?.toISOString() ?? inHours(12).toISOString()

      const s: SessionInfo = {
        userId: serverAntwort.user.id,
        email: serverAntwort.user.email,
        rolle: serverAntwort.user.rolle,
        rollen: serverAntwort.user.rollen,
        berechtigungen: serverAntwort.user.berechtigungen,
        anzeigename: serverAntwort.user.anzeigename,
        loginAm: new Date().toISOString(),
        mustChangePassword: serverAntwort.user.mustChangePassword,
        jwtExpiresAt,
      }
      sessionSchreiben(s)
      session.value = s
      // Geraete-Reset-Flag sofort pruefen, nicht erst beim naechsten Sync-Tick.
      void checkDeviceReset(getApiBaseUrl(), serverAntwort.token)
      return
    }

    // ---------- Offline-Fallback ----------
    if (!opts.offlineFallback) {
      throw new AuthError(
        'auth.server.unreachable',
        'Server nicht erreichbar. Bitte Internetverbindung prüfen.',
      )
    }
    const ok = await offlineLoginMoeglich(trimmedEmail, passwort)
    if (!ok) {
      throw new AuthError(
        'auth.offline.no_cache',
        'Offline-Login nicht möglich: kein gecachter Eintrag oder falsches Passwort.',
      )
    }
    // Wir haben das Passwort verifiziert. JWT ist aber möglicherweise abgelaufen.
    const cached = credLesen(trimmedEmail)
    if (!cached) {
      throw new AuthError('auth.cache.lost', 'Interner Fehler: Credential-Cache verloren.')
    }
    const jwt = jwtLesen()
    if (!jwt) {
      throw new AuthError(
        'auth.jwt.missing',
        'Offline-Login möglich, aber kein JWT mehr im Cache. Bitte zuerst online anmelden.',
      )
    }
    const expires = parseJwtExpiry(jwt)
    if (expires && expires.getTime() < Date.now()) {
      throw new AuthError(
        'auth.jwt.expired',
        'JWT abgelaufen. Bitte online anmelden, um neuen Token zu erhalten.',
      )
    }
    // Rekonstruieren der Session aus JWT (wir vertrauen hier dem JWT, weil wir
    // gerade erfolgreich das Passwort verifiziert haben — das ist sicherer als
    // ein abgelaufener Token).
    setGlobalToken(jwt)
    const role = jwtRolle(jwt) ?? 'user'
    const sub = jwtSub(jwt) ?? ''
    const s: SessionInfo = {
      userId: sub,
      email: trimmedEmail,
      rolle: role,
      rollen: jwtRollen(jwt) ?? [role],
      berechtigungen: jwtBerechtigungen(jwt),
      anzeigename: session.value?.anzeigename,
      loginAm: new Date().toISOString(),
      mustChangePassword: false,
      jwtExpiresAt: (expires ?? inHours(12)).toISOString(),
    }
    sessionSchreiben(s)
    session.value = s
    void netzwerkFehler // unterdrückt unused warning
  }

  async function abmelden(): Promise<void> {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' })
    } catch {
      // Ignorieren — wir löschen lokal trotzdem.
    }
    jwtSchreiben(null)
    setGlobalToken(null)
    sessionSchreiben(null)
    session.value = null
    // Nach Logout: Server-User-State neu pruefen. Wenn die DB in der
    // Zwischenzeit leer ist (z. B. docker compose down -v), springt der
    // State auf false und der Router/LoginView reagieren entsprechend.
    // Bei Offline schlaegt der Fetch fehl und der State bleibt wie er
    // war (idempotent).
    void pruefeServerUserState()
  }

  // ---------- Passwort-Änderung ----------

  async function aendereEigenesPasswortMit(
    altesPasswort: string,
    neuesPasswort: string,
  ): Promise<void> {
    if (!session.value) {
      throw new AuthError('auth.unknown', 'nicht angemeldet')
    }
    let neuesToken: string | null
    try {
      neuesToken = await aendereEigenesPasswortServer(altesPasswort, neuesPasswort)
    } catch (e) {
      if (e instanceof ApiError) {
        // Server hat geantwortet (4xx/5xx). Die Message stammt vom Server
        // (z. B. "Altes Passwort falsch") und ist bereits deutsch. Wir
        // reichen sie als AuthError mit dem change_failed-Code weiter,
        // damit authFehlerText genau diese Message anzeigt — und NICHT
        // den generischen "Server nicht erreichbar"-Text.
        throw new AuthError('auth.password.change_failed', e.message)
      }
      // Echter Netzwerk-/Fetch-Fehler (DNS, CORS, "Failed to fetch", ...):
      // rohe Browsermeldung NICHT durchreichen — die View uebersetzt den
      // Code via authFehlerText.
      throw new AuthError(
        'auth.network',
        'Server nicht erreichbar. Bitte Internetverbindung prüfen.',
      )
    }
    // The change invalidates every JWT issued before, including ours.
    if (neuesToken) {
      jwtSchreiben(neuesToken)
      uebernimmToken(neuesToken)
    }
    // Lokal: mustChangePassword-Flag entfernen, neue Credentials hashen
    if (session.value) {
      sessionSchreiben({ ...session.value, mustChangePassword: false })
      session.value = { ...session.value, mustChangePassword: false }
    }
    // Same as at login: the offline cache is optional, the password on the
    // server is already changed.
    try {
      const hashed = await hasheText(neuesPasswort)
      credSchreiben({
        email: session.value?.email ?? '',
        passwordHash: hashed.hash,
        salt: hashed.salt,
        iterations: hashed.iterations,
        cachedAt: new Date().toISOString(),
      })
    } catch {
      // No offline cache in an insecure context.
    }
  }

  // ---------- Admin-Operationen ----------

  async function aktiveUserliste(): Promise<UserDto[]> {
    return holeAktiveUserliste()
  }

  async function neuerUser(input: {
    email: string
    passwort: string
    rollen: Rolle[]
    anzeigename?: string
  }): Promise<void> {
    await legeUserAnServer({
      email: input.email,
      password: input.passwort,
      rollen: input.rollen,
      anzeigename: input.anzeigename,
    })
  }

  async function aendereRollen(userId: string, neueRollen: Rolle[]): Promise<void> {
    await aendereRollenServer(userId, neueRollen)
  }

  async function aendereAnzeigename(userId: string, anzeigename: string): Promise<void> {
    await aendereAnzeigenameServer(userId, anzeigename)
  }

  async function setzeAktiv(id: string, aktiv: boolean): Promise<void> {
    await setzeAktivServer(id, aktiv)
  }

  async function setzePasswortFuer(userId: string, neuesPasswort: string): Promise<void> {
    await setzePasswortServer(userId, neuesPasswort)
  }

  async function loescheUser(userId: string): Promise<void> {
    await loescheUserServer(userId)
  }

  // ---------- Initialisierung: gespeichertes JWT beim Start setzen ----------

  /**
   * Aktualisiert die Session vom Server (Rollen, Berechtigungen, Anzeigename).
   * Wird beim Start und nach einer Rollenaenderung aufgerufen — so wirkt eine
   * Rollenaenderung sofort, ohne dass der User sich neu anmelden muss.
   */
  async function aktualisiereSession(): Promise<void> {
    if (!session.value) return
    try {
      const user = await holeEigenesUser()
      const s: SessionInfo = {
        ...session.value,
        rolle: user.rolle,
        rollen: user.rollen,
        berechtigungen: user.berechtigungen,
        anzeigename: user.anzeigename ?? session.value.anzeigename,
        mustChangePassword: user.mustChangePassword,
      }
      sessionSchreiben(s)
      session.value = s
    } catch {
      // Offline oder Server nicht erreichbar — die lokale Session bleibt.
    }
  }

  /** Applies a renewed JWT (refresh cookie) to the running session. */
  function uebernimmToken(token: string): void {
    setGlobalToken(token)
    if (!session.value) return
    const ablauf = parseJwtExpiry(token)
    const s: SessionInfo = {
      ...session.value,
      jwtExpiresAt: (ablauf ?? inHours(12)).toISOString(),
    }
    sessionSchreiben(s)
    session.value = s
  }

  /**
   * Keeps the session alive without asking for the password: shortly before
   * the JWT expires (or after it expired while the device was off/offline)
   * the refresh cookie is traded for a new one. The user is only signed out
   * when the server refuses the renewal AND the JWT is already expired —
   * a refused renewal with a still valid JWT (e.g. cookie blocked by a
   * misconfigured proxy) must not end a working session early.
   */
  async function halteSitzungFrisch(): Promise<void> {
    if (!session.value) return
    const jwt = jwtLesen()
    if (!jwt) return
    if (jwtIstFrisch(jwt, ERNEUERN_VOR_ABLAUF_MS)) return
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return
    const ergebnis = await erneuereToken(getApiBaseUrl())
    if (ergebnis !== 'ungueltig') return
    const ablauf = jwtAblauf(jwtLesen())
    if (ablauf !== null && ablauf <= Date.now()) {
      await abmelden()
    }
  }

  let pruefTimer: ReturnType<typeof setInterval> | null = null

  function init(): void {
    const jwt = jwtLesen()
    if (jwt) setGlobalToken(jwt)
    setTokenListener(uebernimmToken)
    // Renew first (an expired JWT after a weekend would make the following
    // /me call fail), then refresh roles and permissions from the server
    // (e.g. after a role change by an admin).
    if (jwt) {
      void halteSitzungFrisch().finally(() => {
        void aktualisiereSession()
      })
    }
    if (typeof window !== 'undefined' && pruefTimer === null) {
      pruefTimer = setInterval(() => void halteSitzungFrisch(), PRUEF_INTERVALL_MS)
      window.addEventListener('online', () => void halteSitzungFrisch())
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') void halteSitzungFrisch()
      })
    }
    // 401 von beliebigen API-Calls: Server-User-State neu pruefen.
    // Damit reagiert die PWA auch dann auf "Server hat keinen User
    // mehr", wenn das mitten in einer aktiven Session passiert
    // (DB wurde extern geleert). Der eigentliche Redirect wird dann
    // von der naechsten Router-Navigation bzw. der naechsten
    // LoginView-Mount uebernommen.
    setOn401Handler(() => {
      void pruefeServerUserState()
    })
  }

  return {
    session,
    istAngemeldet,
    rolle,
    rollen,
    istAdmin,
    berechtigungen,
    hat,
    userId,
    email,
    anzeigename,
    erstelltVon,
    mussPasswortAendern,
    serverHatUser,
    pruefeServerUserState,
    anmelden,
    abmelden,
    aktualisiereSession,
    halteSitzungFrisch,
    aendereEigenesPasswortMit,
    aktiveUserliste,
    neuerUser,
    aendereRollen,
    aendereAnzeigename,
    setzeAktiv,
    setzePasswortFuer,
    loescheUser,
    init,
  }
})

// ---------- JWT-Helfer (kein Verify, nur Payload lesen) ----------

interface JwtPayload {
  sub: string
  email?: string
  rolle?: 'admin' | 'user'
  rollen?: Rolle[]
  berechtigungen?: Permission[]
  exp?: number
  iat?: number
}

function decodeBase64Url(s: string): string {
  // base64url → base64
  const padded = s + '='.repeat((4 - (s.length % 4)) % 4)
  return atob(padded.replace(/-/g, '+').replace(/_/g, '/'))
}

export function parseJwt(token: string): JwtPayload | null {
  const parts = token.split('.')
  if (parts.length !== 3 || !parts[1]) return null
  try {
    return JSON.parse(decodeBase64Url(parts[1])) as JwtPayload
  } catch {
    return null
  }
}

export function parseJwtExpiry(token: string): Date | null {
  const p = parseJwt(token)
  if (!p?.exp) return null
  return new Date(p.exp * 1000)
}

function jwtRolle(token: string): 'admin' | 'user' | null {
  return parseJwt(token)?.rolle ?? null
}

function jwtRollen(token: string): Rolle[] | undefined {
  const rollen = parseJwt(token)?.rollen
  if (!rollen || !Array.isArray(rollen)) return undefined
  return normalisiereRollen(rollen)
}

function jwtBerechtigungen(token: string): Permission[] | undefined {
  const berechtigungen = parseJwt(token)?.berechtigungen
  if (!berechtigungen || !Array.isArray(berechtigungen)) return undefined
  return berechtigungen
}

function jwtSub(token: string): string | null {
  return parseJwt(token)?.sub ?? null
}

function inHours(h: number): Date {
  return new Date(Date.now() + h * 60 * 60 * 1000)
}
