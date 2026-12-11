// Derived sync state for the header indicator, the error banner and the
// sync panel. Pure computeds over the sync store, so several components can
// call it without sharing state.

import { computed, toValue, type MaybeRefOrGetter } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAuthStore } from '../stores/auth'
import { useBuchungStore } from '../stores/buchung'
import { useSyncStore } from '../stores/sync'
import { zaehleAbweichungen } from '../services/sync/worker'
import { version } from '../version'

export function useSyncAnzeige(onlineQuelle: MaybeRefOrGetter<boolean>) {
  const { t } = useI18n()
  const auth = useAuthStore()
  const buchung = useBuchungStore()
  const sync = useSyncStore()
  const online = computed(() => toValue(onlineQuelle))

  const nichtGespeicherteBuchungen = computed(() =>
    buchung.buchungen.filter((b) => b.nichtGespeichert === true),
  )

  const syncBannerSichtbar = computed(
    () =>
      online.value &&
      (auth.hat('entwicklung')
        ? sync.status.status === 'error' ||
          sync.status.status === 'offline' ||
          sync.status.status === 'origin-unavailable' ||
          sync.status.quarantined > 0 ||
          nichtGespeicherteBuchungen.value.length > 0 ||
          (sync.status.diagnostics?.findings.some((f) => f.level === 'error') ?? false)
        : sync.status.status === 'error' ||
          sync.status.status === 'offline' ||
          sync.status.status === 'origin-unavailable'),
  )

  /**
   * Build a human-readable one-liner from the structured failure data. The
   * banner used to read only `lastError`, which could be empty (or reset by a
   * successful count refresh) and left the user with "unknown error".
   */
  const syncFehlerDetail = computed((): string | null => {
    const st = sync.status
    const f = st.lastFailure
    const message = st.lastError ?? f?.message ?? null
    const code = st.lastErrorCode ?? f?.code ?? null
    // Nicht-Admins sehen nur eine kurze, dezente Meldung ohne technische Details.
    if (!auth.hat('entwicklung')) {
      return message ?? t('app.sync.fehlerUnbekannt')
    }
    // Fallback: der konkrete Befund aus der Fehleranalyse.
    const befund = st.diagnostics?.findings.find((x) => x.level === 'error')
    if (!message && !code && !befund) return null

    const parts: string[] = []
    if (code) parts.push(`[${code}]`)
    if (message) parts.push(message)
    if (!message && befund) parts.push(befund.text)
    if (f?.status !== null && f?.status !== undefined) parts.push(`HTTP ${f.status}`)
    const sample = f?.sampleErrors?.[0]
    if (sample && !(message ?? '').includes(sample.message)) {
      parts.push(`${sample.code}: ${sample.message}`)
    }
    const step = f?.source ?? st.lastStep
    if (step) parts.push(`Schritt: ${step}`)
    return parts.join(' · ')
  })

  const syncBannerText = computed((): string => {
    const parts: string[] = []
    if (!auth.hat('entwicklung')) {
      if (syncFehlerDetail.value) {
        parts.push(t('app.sync.fehler', { fehler: syncFehlerDetail.value }))
      } else {
        parts.push(t('app.sync.fehlerKurz'))
      }
      return parts.join(' · ')
    }
    if (nichtGespeicherteBuchungen.value.length > 0) {
      parts.push(
        t('app.sync.nichtGespeichert', { anzahl: nichtGespeicherteBuchungen.value.length }),
      )
    }
    if (syncFehlerDetail.value) {
      parts.push(t('app.sync.fehler', { fehler: syncFehlerDetail.value }))
    }
    if (sync.status.quarantined > 0) {
      parts.push(t('app.sync.quarantaene', { anzahl: sync.status.quarantined }))
    } else if (parts.length === 0 && sync.status.pending > 0) {
      parts.push(t('app.sync.ausstehend', { anzahl: sync.status.pending }))
    }
    if (parts.length > 0) return parts.join(' · ')
    return t('app.sync.fehler', { fehler: t('app.sync.fehlerUnbekannt') })
  })

  const syncZustand = computed<
    | 'offline'
    | 'error'
    | 'syncing'
    | 'diverged'
    | 'pending'
    | 'stale'
    | 'synced'
    | 'origin-unavailable'
  >(() => {
    const st = sync.status
    if (!online.value) return 'offline'
    if (st.status === 'origin-unavailable') return 'origin-unavailable'
    if (st.status === 'offline' || st.status === 'error') return 'error'
    if (st.status === 'syncing') return 'syncing'
    if (st.pending > 0) return 'pending'
    const diff = zaehleAbweichungen(st.localCounts, st.serverCounts)
    if (diff > 0) return 'diverged'
    if (st.lastSyncAt) {
      const alterMs = Date.now() - new Date(st.lastSyncAt).getTime()
      if (alterMs > 5 * 60_000) return 'stale'
    }
    return 'synced'
  })

  const syncZustandLabel = computed((): string => {
    switch (syncZustand.value) {
      case 'offline':
        return 'Offline'
      case 'origin-unavailable':
        return 'Server nicht erreichbar'
      case 'error':
        return 'Sync-Fehler'
      case 'syncing':
        return 'Synchronisiere…'
      case 'pending':
        return `${sync.status.pending} ausstehend`
      case 'diverged':
        return 'DBs divergieren'
      case 'stale':
        return 'Sync veraltet'
      case 'synced':
        return 'DBs synchron'
    }
    return ''
  })

  const syncZustandTitel = computed(() => {
    const basis = `DB-Sync: ${syncZustandLabel.value}`
    if (lastErrorMitVersion.value) return `${basis} — ${lastErrorMitVersion.value}`
    // Auch ohne harten Fehler den konkreten Befund zeigen (Tooltip).
    const befund = sync.status.diagnostics?.findings.find(
      (f) => f.level === 'error' || f.level === 'warn',
    )
    if (befund) return `${basis} — ${befund.text}`
    return basis
  })

  const lastErrorMitVersion = computed(() => {
    if (!syncFehlerDetail.value) return null
    return `${syncFehlerDetail.value} (v${version})`
  })

  /**
   * Hinweis auf eine geleerte Server-DB: den Server stören unbekannte
   * Referenzen (UNKNOWN_REFERENCE), und er enthält weniger Daten als die
   * lokale IndexedDB. Inkrementeller Sync kann das nicht heilen — die
   * referenzierten Stammdaten stehen nur lokal und würden nie erneut
   * gepusht. Admins reparieren das über Einstellungen → Entwicklung →
   * „Server aus lokalen Daten aufbauen" (services/sync/reseed-server.ts).
   */
  const serverVermutlichGeleert = computed((): boolean => {
    const st = sync.status
    const l = st.localCounts
    const c = st.serverCounts
    if (!l || !c) return false
    if (l.artikel <= c.artikel && l.buchungen <= c.buchungen) return false
    const inFailure = (st.lastFailure?.sampleErrors ?? []).some(
      (e) => e.code === 'UNKNOWN_REFERENCE',
    )
    const inQuarantine = st.quarantinedItems.some((q) =>
      (q.quarantineReason ?? '').includes('UNKNOWN_REFERENCE'),
    )
    return inFailure || inQuarantine
  })

  return {
    nichtGespeicherteBuchungen,
    syncBannerSichtbar,
    syncFehlerDetail,
    syncBannerText,
    syncZustand,
    syncZustandLabel,
    syncZustandTitel,
    lastErrorMitVersion,
    serverVermutlichGeleert,
  }
}
