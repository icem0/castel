<script setup lang="ts">
import { erneuereToken } from './auth/refresh'
import { onMounted, onBeforeUnmount, ref, watchEffect, computed, watch } from 'vue'
import { RouterLink, useRouter, useRoute } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useSettingsStore } from './stores/settings'
import { useStandortStore } from './stores/standort'
import { useArtikelStore } from './stores/artikel'
import { useScannerWedge } from './composables/useScannerWedge'
import { findeArtikelZuCode } from './domain/scanner-wedge'
import { scanFeedback } from './services/scanner/feedback'
import { wedgeAktiv } from './services/scanner/einstellungen'
import { useArtikelStandortMindestbestandStore } from './stores/artikelStandortMindestbestand'
import { useHerstellerStore } from './stores/hersteller'
import { useBuchungStore } from './stores/buchung'
import { useProjektStore } from './stores/projekt'
import { useAuditStore } from './stores/audit'
import { useAuthStore } from './stores/auth'
import { useRollenStore } from './stores/rollen'
import { useSyncStore } from './stores/sync'
import { useToastStore } from './stores/toast'
import { getDb } from './db/database'
import type { InventurStichtag } from './db/types'
import { berechneInventurErinnerung, istAbgeschlossen } from './domain/inventur/erinnerung'
import { getApiBaseUrl } from './auth/api'
import { applyBrandingIcons, applyErscheinung, applyTheme } from './theme'
import { brandingBildUrl } from './services/branding/branding'

import { istMobilLayout, MOBILE_LAYOUT_QUERY } from './services/layout'
import { version, commit } from './version'
import OnboardingTutorial from './components/OnboardingTutorial.vue'
import AppToast from './components/AppToast.vue'
import MindestbestandGlocke from './views/components/MindestbestandGlocke.vue'
import AppIcon from './components/AppIcon.vue'
import HilfeButton from './components/HilfeButton.vue'
import OutboxAlterBanner from './components/OutboxAlterBanner.vue'
import SyncPanel from './components/SyncPanel.vue'
import VersionPanel from './components/VersionPanel.vue'
import { useSyncAnzeige } from './composables/useSyncAnzeige'

// Responsive Layout-Umschaltung: <html data-layout="mobile|desktop">.
// CSS nutzt das, um Bottom-Nav, FAB und Mobile-spezifische Helfer zu zeigen/verbergen.
const layoutModus = ref<'mobile' | 'desktop'>('desktop')

function aktualisiereLayout(): void {
  const istSchmal = istMobilLayout()
  layoutModus.value = istSchmal ? 'mobile' : 'desktop'
  document.documentElement.setAttribute('data-layout', layoutModus.value)
}

let mql: MediaQueryList | null = null
function onMqlChange(): void {
  aktualisiereLayout()
}

const { t } = useI18n()
const router = useRouter()
const route = useRoute()

const settings = useSettingsStore()
const standort = useStandortStore()
const artikel = useArtikelStore()
const artikelMindestbestand = useArtikelStandortMindestbestandStore()
const hersteller = useHerstellerStore()
const buchung = useBuchungStore()
const projekt = useProjektStore()
const audit = useAuditStore()
const auth = useAuthStore()
const rollenStore = useRollenStore()

// Keyboard-wedge scanner on every page: a known code opens the booking
// form of the item (or its page, without the right to book), an unknown one the scan view's "not found" dialog.
useScannerWedge(
  (code) => {
    scanFeedback('scan')
    const treffer = findeArtikelZuCode(artikel.artikel, code)
    if (treffer && !auth.hat('buchung.erstellen')) {
      void router.push(`/artikel/${treffer.id}`)
    } else if (treffer) {
      void router.push({ name: 'buchung-neu', query: { artikelId: treffer.id, from: 'scan' } })
    } else {
      void router.push({ name: 'scan', query: { code } })
    }
  },
  () => auth.istAngemeldet && wedgeAktiv.value,
)
const sync = useSyncStore()
const toast = useToastStore()
// Public-Routen zeigen kein Header-Layout.
const istPublicRoute = computed(() => route.meta.public === true)

const online = ref(navigator.onLine)
function onOnline(): void {
  online.value = true
}
function onOffline(): void {
  online.value = false
}

// On mobile, returning to the foreground puts the user back into the scan
// workflow. Forms with unsaved input are excluded so a short app switch does
// not discard what the user was typing.
function onForeground(): void {
  if (document.visibilityState !== 'visible') return
  if (!auth.istAngemeldet || !istMobilLayout() || !auth.hat('buchung.erstellen')) return
  if (route.meta.public === true) return
  if (route.name === 'scan') return
  if (
    route.name === 'buchung-neu' ||
    route.name === 'artikel-neu' ||
    route.name === 'passwort-aendern'
  ) {
    return
  }
  void router.replace({ name: 'scan' })
}

const versionOffen = ref(false)

// ---------------------------------------------------------------------------
// Inventur-Stichtag-Countdown im Menü (nur für inventur.erstellen).
// Zeigt die Tage bis zum nächsten Stichtag, sobald der Alarm aktiv ist.
// ---------------------------------------------------------------------------
const inventurStichteLokal = ref<InventurStichtag[]>([])
const inventurCountdown = ref<{ tage: number | null; aktiv: boolean }>({ tage: null, aktiv: false })
let inventurCountdownTimer: ReturnType<typeof setInterval> | null = null

async function ladeInventurStichte(): Promise<void> {
  try {
    const db = getDb()
    inventurStichteLokal.value = await db.inventurStichtage.toArray()
    berechneInventurCountdown()
  } catch {
    // DB evtl. noch nicht bereit — bei Next-Tick erneut versuchen.
  }
}

function berechneInventurCountdown(): void {
  if (!auth.hat('inventur.erstellen')) {
    inventurCountdown.value = { tage: null, aktiv: false }
    return
  }
  const stichtagWert = settings.settings.inventurStichtag ?? null
  const vorlauf = settings.settings.inventurVorlaufTage ?? 14
  if (!stichtagWert) {
    inventurCountdown.value = { tage: null, aktiv: false }
    return
  }
  const abgeschlossen = istAbgeschlossen(stichtagWert, inventurStichteLokal.value)
  const er = berechneInventurErinnerung(stichtagWert, vorlauf, abgeschlossen, new Date())
  inventurCountdown.value = {
    tage: er.tageBisStichtag,
    aktiv: er.aktiv,
  }
}

function starteInventurCountdownTimer(): void {
  if (inventurCountdownTimer !== null) return
  inventurCountdownTimer = setInterval(() => {
    berechneInventurCountdown()
  }, 60 * 1000)
}

function stoppeInventurCountdownTimer(): void {
  if (inventurCountdownTimer !== null) {
    clearInterval(inventurCountdownTimer)
    inventurCountdownTimer = null
  }
}
function toggleVersion(): void {
  // VersionPanel runs the update check itself when it mounts (admins only).
  versionOffen.value = !versionOffen.value
}
function closeVersion(): void {
  versionOffen.value = false
}

function onDocumentClick(e: MouseEvent): void {
  if (!versionOffen.value && !syncPanelOffen.value) return
  const ziel = e.target as HTMLElement | null
  if (!ziel) return
  if (versionOffen.value && !ziel.closest('.version-badge, .version-panel')) closeVersion()
  if (syncPanelOffen.value && !ziel.closest('.sync-indicator, .sync-panel')) closeSyncPanel()
}

// Theme is a per-user setting. The store is refreshed via Dexie liveQuery,
// so the document switches as soon as the local write lands — no server
// round-trip needed.
// The server-wide appearance (accent, background, gradient — admin page
// "Darstellung") is layered on top; `systemTon` re-runs the effect when the OS switches light/dark
// while the design is set to `auto`.
const systemTon = ref(0)
if (typeof window !== 'undefined' && window.matchMedia) {
  window
    .matchMedia('(prefers-color-scheme: light)')
    .addEventListener?.('change', () => systemTon.value++)
}
watchEffect(() => {
  void systemTon.value
  applyTheme(settings.settings.theme)
  applyErscheinung(settings.settings.erscheinung, settings.settings.theme)
})
watchEffect(() => {
  applyBrandingIcons(settings.settings.brandingBilder)
})

// Banner logo from the admin "Darstellung", else the built-in one.
const brandLogo = computed(() => {
  const v = settings.settings.brandingBilder.logoBanner
  return v ? brandingBildUrl('logoBanner', v) : '/castel-logo.png'
})

// The appearance used to be device-local; drop the leftover value.
try {
  localStorage.removeItem('castel.erscheinung')
} catch {
  // storage blocked — nothing to clean up
}

// The Akkutausch tool is opt-in. When the setting is off (or an admin just
// disabled it), leave its routes immediately. Waiting for `geladen` prevents
// a redirect while the local setting row is still being loaded.
watch(
  () => [settings.geladen, settings.settings.akkutauschAktiv, route.name] as const,
  ([geladen, aktiv, name]) => {
    if (!geladen || aktiv) return
    if (name === 'akkutausch' || name === 'einstellungen-akku-typen') {
      void router.replace({ name: 'dashboard' })
    }
  },
)

onMounted(() => {
  // Stores nur dann starten, wenn eine Session existiert. Das verhindert
  // data-leaks zwischen Login-Versuchen.
  if (auth.istAngemeldet) {
    settings.start()
    standort.start()
    artikel.start()
    artikelMindestbestand.start()
    hersteller.start()
    buchung.start()
    projekt.start()
    audit.start()
    void ladeInventurStichte()
    starteInventurCountdownTimer()
  }
  aktualisiereLayout()
  mql = window.matchMedia(MOBILE_LAYOUT_QUERY)
  mql.addEventListener('change', onMqlChange)
  window.addEventListener('online', onOnline)
  window.addEventListener('offline', onOffline)
  window.addEventListener('click', onDocumentClick)
  document.addEventListener('visibilitychange', onForeground)
})

onBeforeUnmount(() => {
  settings.stop()
  standort.stop()
  artikel.stop()
  artikelMindestbestand.stop()
  hersteller.stop()
  buchung.stop()
  projekt.stop()
  audit.stop()
  stoppeInventurCountdownTimer()
  if (mql) mql.removeEventListener('change', onMqlChange)
  window.removeEventListener('online', onOnline)
  window.removeEventListener('offline', onOffline)
  window.removeEventListener('click', onDocumentClick)
  document.removeEventListener('visibilitychange', onForeground)
})

// Countdown neu berechnen, wenn sich relevante Settings/Rechte ändern.
watchEffect(() => {
  // Trackt: auth.hat, settings.settings.inventurStichtag, settings.settings.inventurVorlaufTage
  void auth.hat('inventur.erstellen')
  void settings.settings.inventurStichtag
  void settings.settings.inventurVorlaufTage
  berechneInventurCountdown()
})

// An admin reset the password while this device was signed in: /me reports it,
// the router guard only runs on navigation — so navigate.
watch(
  () => auth.mussPasswortAendern,
  (muss) => {
    if (muss) void router.push({ name: 'passwort-aendern' })
  },
)

// Wenn sich der Login-Status ändert, Stores entsprechend starten/stoppen.
// While a forced password change is pending the server refuses everything else.
watchEffect(() => {
  if (auth.istAngemeldet && !auth.mussPasswortAendern) {
    settings.start()
    standort.start()
    artikel.start()
    artikelMindestbestand.start()
    hersteller.start()
    buchung.start()
    projekt.start()
    audit.start()
    sync.start({
      apiBase: getApiBaseUrl(),
      getToken: () => (auth.session?.jwtExpiresAt ? localStorage.getItem('castel.auth.jwt') : null),
      intervalSek: 30,
      onAuthRevoked: () => {
        void (async () => {
          // The worker already tried to renew the token. Ask once more: only
          // a session the server really refuses ends here — a network hiccup
          // must not throw the user back to the login screen.
          const ergebnis = await erneuereToken(getApiBaseUrl())
          if (ergebnis === 'ok') {
            void sync.syncNow(getApiBaseUrl(), () => localStorage.getItem('castel.auth.jwt'))
            return
          }
          if (ergebnis === 'offline') return
          // Session refused. Clear the auth store; the router then sends us
          // to the login view.
          void auth.abmelden()
          if (router.currentRoute.value.name !== 'login') {
            void router.push({
              name: 'login',
              query: { redirect: router.currentRoute.value.fullPath },
            })
          }
        })()
      },
    })
  } else {
    settings.stop()
    standort.stop()
    artikel.stop()
    artikelMindestbestand.stop()
    hersteller.stop()
    buchung.stop()
    projekt.stop()
    audit.stop()
    sync.stop()
  }
})

// ---------- Onboarding-Tutorial ----------
// Wird nur einmal pro Geräte+User-Lifecycle gezeigt — und zwar NUR
// für Erstnutzer (`settings.settings.firstLoginDone === false`).
//
// Zwei Gates, BEIDE müssen passen, damit das Modal aufgeht:
//
//  1. Erstnutzer-Gate (`firstLoginDone`): ist die per-User-Zeile
//     `[firstLoginDone, <userId>] = 'true'` gesetzt, zeigen wir das
//     Modal NIE mehr automatisch. Das ist die zuverlässige Bremse gegen
//     das "blitzt kurz auf und ist wieder weg"-Symptom: selbst wenn die
//     lokale DB die `onboardingSeen=true`-Zeile noch nicht hat (Sync
//     hängt, IndexedDB leer, Offline-Modus), bleibt das Modal zu.
//
//  2. Server-Bestätigung: bei Erstnutzern warten wir zusätzlich auf
//     den ersten Sync-Lauf (oder eine Frist), bevor wir das Modal
//     zeigen. Damit kann ein gerade laufender Pull noch eine
//     `onboardingSeen=true`-Zeile nachliefern.
//
// Nach dem ersten Modal-Aufruf — egal ob der User es akzeptiert, später
// schließt oder einfach wegnavigiert — schreiben wir `firstLoginDone =
// true` (per-User, cross-device-sync). Damit ist die Erstnutzer-Phase
// beendet und das Modal kommt nie wieder automatisch. Über /info →
// "Tutorial erneut zeigen" kann der User es jederzeit manuell öffnen;
// das schreibt NUR `onboardingSeen=false`, nicht `firstLoginDone`.
//
// Verhalten nach F5/Refresh: das Modal öffnet frühestens 1,5s nach
// dem ersten Trigger. In dieser Zeit hat der Server-Pull Zeit, eine
// eventuelle `firstLoginDone=true` oder `onboardingSeen=true`-Zeile
// nachzuliefern. Wenn die ankommt, killt sie den Verzögerungs-Timer
// und das Modal bleibt zu. Wenn nicht, ist der User wirklich Erstnutzer
// und wir zeigen das Modal.
const tutorialOffen = ref(false)
let tutorialTriggeredFor: string | null = null
let firstLoginDoneMarkerGeschrieben: string | null = null
const ONBOARDING_VERZOEGERUNG_MS = 1500
let verzoegerungsTimer: ReturnType<typeof setTimeout> | null = null

function clearVerzoegerungsTimer(): void {
  if (verzoegerungsTimer !== null) {
    clearTimeout(verzoegerungsTimer)
    verzoegerungsTimer = null
  }
}

function starteVerzoegerungsTimer(): void {
  if (verzoegerungsTimer !== null) return
  if (tutorialTriggeredFor === auth.userId) return
  console.log('[onboarding] starteVerzoegerungsTimer: 1,5s warten', {
    istAngemeldet: auth.istAngemeldet,
    userId: auth.userId,
    geladen: settings.geladen,
    onboardingSeen: settings.settings.onboardingSeen,
    firstLoginDone: settings.settings.firstLoginDone,
  })
  verzoegerungsTimer = setTimeout(() => {
    verzoegerungsTimer = null
    console.log('[onboarding] Timer abgelaufen, pruefeUndOeffneTutorial()')
    pruefeUndOeffneTutorial()
  }, ONBOARDING_VERZOEGERUNG_MS)
}

// Öffnet das Modal, falls ALLE Gates passen. Idempotent: ein bereits
// getriggerter User wird nicht nochmal getriggert.
function pruefeUndOeffneTutorial(): void {
  const userId = auth.userId
  if (!auth.istAngemeldet) {
    console.log('[onboarding] pruefe: NICHT angemeldet, skip')
    return
  }
  if (settings.geladen !== true) {
    console.log('[onboarding] pruefe: settings.geladen !== true, skip')
    return
  }
  if (settings.settings.firstLoginDone === true) {
    console.log('[onboarding] pruefe: firstLoginDone=true, blockiere')
    clearVerzoegerungsTimer()
    tutorialOffen.value = false
    return
  }
  if (settings.settings.onboardingSeen === true) {
    console.log('[onboarding] pruefe: onboardingSeen=true, blockiere')
    clearVerzoegerungsTimer()
    markiereFirstLoginDone(userId)
    return
  }
  if (tutorialTriggeredFor === userId) {
    console.log('[onboarding] pruefe: schon fuer diesen user getriggert, skip')
    return
  }
  console.log('[onboarding] pruefe: ALLE Gates passen, oeffne Modal', {
    userId,
    firstLoginDone: settings.settings.firstLoginDone,
    onboardingSeen: settings.settings.onboardingSeen,
  })
  tutorialTriggeredFor = userId
  // Erst das Modal öffnen, DANN den Marker schreiben. Wuerden wir den
  // Marker zuerst schreiben, feuert Watcher #1 sofort (firstLoginDone=true)
  // und setzt tutorialOffen wieder auf false — das Modal blinkt auf und
  // ist sofort weg, bevor der User es sieht.
  tutorialOffen.value = true
  markiereFirstLoginDone(userId)
}

function markiereFirstLoginDone(userId: string | null): void {
  if (userId === null) return
  if (firstLoginDoneMarkerGeschrieben === userId) return
  firstLoginDoneMarkerGeschrieben = userId
  void settings.setFirstLoginDone(true).catch(() => {
    // bewusst ignorieren
  })
}

watch(
  () => ({
    istAngemeldet: auth.istAngemeldet,
    userId: auth.userId,
    geladen: settings.geladen,
    gesehen: settings.settings.onboardingSeen,
    firstLoginDone: settings.settings.firstLoginDone,
  }),
  ({ istAngemeldet, userId, firstLoginDone, gesehen }) => {
    console.log('[onboarding] Watcher #1 (settings) feuert', {
      istAngemeldet,
      userId: auth.userId,
      geladen: settings.geladen,
      gesehen,
      firstLoginDone,
    })
    if (!istAngemeldet) {
      tutorialOffen.value = false
      tutorialTriggeredFor = null
      firstLoginDoneMarkerGeschrieben = null
      clearVerzoegerungsTimer()
      return
    }
    if (firstLoginDone === true || gesehen === true) {
      // Nicht schliessen, wenn wir gerade dieses Modal fuer diesen User
      // oeffnen (das Flag wird erst nach dem Oeffnen geschrieben).
      if (tutorialTriggeredFor === userId) return
      console.log('[onboarding] Watcher #1: blockiere (Flag true)')
      clearVerzoegerungsTimer()
      tutorialOffen.value = false
      return
    }
    if (settings.geladen === true) {
      starteVerzoegerungsTimer()
    }
  },
  { immediate: true },
)

// Sync-Status-Watcher: sobald der erste Pull durch ist (oder
// definitiv keiner mehr kommt), starten wir ggf. den Verzögerungs-Timer
// für die Modal-Anzeige. Der Timer gibt dem Pull + der Eventual-Check
// Zeit, sich zu beruhigen.
watch(
  () => ({
    status: sync.status.status,
    letzterSync: sync.status.lastSyncAt,
  }),
  ({ status, letzterSync }) => {
    console.log('[onboarding] Watcher #2 (sync) feuert', {
      status,
      letzterSync,
    })
    const syncBereit =
      letzterSync !== null ||
      status === 'offline' ||
      status === 'origin-unavailable' ||
      status === 'error'
    if (!syncBereit) return
    if (settings.geladen === true && auth.istAngemeldet) {
      starteVerzoegerungsTimer()
    }
  },
  { immediate: true },
)

function abmelden(): void {
  auth.abmelden()
  void router.push('/login')
}

const versionLabel = `v${version} · ${commit}`

// ---------- DB-Sync Indikator ----------

const syncPanelOffen = ref(false)

function toggleSyncPanel(): void {
  // SyncPanel refreshes the details itself when it mounts.
  syncPanelOffen.value = !syncPanelOffen.value
}

function closeSyncPanel(): void {
  syncPanelOffen.value = false
}

const { syncBannerSichtbar, syncFehlerDetail, syncBannerText, syncZustand, syncZustandTitel } =
  useSyncAnzeige(online)

const lastSyncToastAt = new Map<string, number>()
watch(
  () => sync.status.lastErrorFingerprint,
  (fingerprint) => {
    if (!fingerprint) return
    if (!auth.hat('entwicklung')) return
    const now = Date.now()
    if (now - (lastSyncToastAt.get(fingerprint) ?? 0) < 5 * 60_000) return
    lastSyncToastAt.set(fingerprint, now)
    toast.show({
      id: 'sync-fehler',
      text: t('app.sync.toastFehler', {
        fehler: syncFehlerDetail.value ?? t('app.sync.fehlerUnbekannt'),
      }),
      status: 'error',
      timeoutMs: 8_000,
    })
  },
)
</script>

<template>
  <!-- Public Routes (Login, Passwort vergessen, First-Run-Setup): kein Header. -->
  <template v-if="istPublicRoute">
    <RouterView />
  </template>

  <!-- Geschützte Routes: Header + Sidebar-Indikatoren -->
  <div v-else class="app-shell">
    <div v-if="!online" class="offline-banner" role="status" aria-live="polite">
      <span class="dot"></span>
      Offline – Daten werden lokal gespeichert und sind verfügbar.
    </div>
    <div v-else-if="syncBannerSichtbar" class="sync-error-banner" role="alert">
      <span class="sync-error-copy">
        <strong>{{ t('app.sync.bannerTitel') }}</strong>
        <span>{{ syncBannerText }}</span>
      </span>
      <button type="button" @click.stop="toggleSyncPanel">
        {{ t('app.sync.details') }}
      </button>
    </div>
    <OutboxAlterBanner />
    <header class="app-header">
      <div class="brand">
        <img :src="brandLogo" alt="" class="brand-logo" width="32" height="32" />
        <strong>{{
          settings.settings.companyName
            ? `${settings.settings.companyName} @ castel`
            : t('app.title')
        }}</strong>
      </div>
      <nav>
        <RouterLink to="/"> <AppIcon name="dashboard" />{{ t('app.nav.dashboard') }} </RouterLink>
        <RouterLink to="/artikel">
          <AppIcon name="artikel" />{{ t('app.nav.artikel') }}
        </RouterLink>
        <RouterLink to="/buchungen">
          <AppIcon name="buchungen" />{{ t('app.nav.buchungen') }}
        </RouterLink>
        <RouterLink to="/scan" class="scan-link">
          <AppIcon name="scan" />{{ t('app.nav.scan') }}
        </RouterLink>
        <RouterLink to="/einstellungen/mindestbestand">
          <AppIcon name="mindestbestand" />{{ t('app.nav.mindestbestand') }}
        </RouterLink>
        <RouterLink
          v-if="auth.hat('inventur.erstellen')"
          to="/einstellungen/inventur"
          class="inventur-countdown-link"
          :class="{ aktiv: inventurCountdown.aktiv }"
        >
          <AppIcon name="inventur" />
          {{ t('app.nav.inventur') }}
          <span
            v-if="inventurCountdown.aktiv && inventurCountdown.tage != null"
            class="countdown-badge"
          >
            {{ t('app.nav.inventurCountdown', { tage: inventurCountdown.tage }) }}
          </span>
        </RouterLink>
        <RouterLink v-if="settings.settings.akkutauschAktiv" to="/akkutausch">
          <AppIcon name="akkutausch" />{{ t('app.nav.akkutausch') }}
        </RouterLink>
      </nav>
      <div class="header-right">
        <HilfeButton v-if="auth.istAngemeldet" />
        <RouterLink
          to="/einstellungen"
          class="settings-link"
          :title="t('app.nav.einstellungen')"
          :aria-label="t('app.nav.einstellungen')"
        >
          <AppIcon name="einstellungen" />
        </RouterLink>
        <div v-if="auth.session" class="user-chip" :title="`Angemeldet als ${auth.session.email}`">
          <span class="user-role">{{
            auth.rollen.map((r) => rollenStore.titel(r)).join(' + ')
          }}</span>
          <span class="user-email">{{ auth.session.email }}</span>
          <button
            type="button"
            class="logout-btn"
            title="Abmelden"
            aria-label="Abmelden"
            @click="abmelden"
          >
            <AppIcon name="abmelden" />
          </button>
        </div>
        <button
          type="button"
          class="version-badge"
          :title="`Build ${commit}`"
          @click.stop="toggleVersion"
        >
          {{ versionLabel }}
        </button>
        <MindestbestandGlocke />
        <button
          type="button"
          class="sync-indicator"
          :class="`state-${syncZustand}`"
          :title="syncZustandTitel"
          @click.stop="toggleSyncPanel"
        >
          <span class="sync-dot" :class="`state-${syncZustand}`" aria-hidden="true"></span>
          <span class="sync-label">DB-Sync</span>
          <span
            v-if="sync.status.pending > 0"
            class="sync-indicator-badge"
            :title="t('app.sync.ausstehend', { anzahl: sync.status.pending })"
            :aria-label="t('app.sync.ausstehend', { anzahl: sync.status.pending })"
          >
            {{ sync.status.pending }}
          </span>
        </button>
      </div>
    </header>
    <main>
      <RouterView />
    </main>

    <!-- Onboarding-Tutorial (Modal). Wird pro User genau einmal nach dem
         ersten Login automatisch geöffnet, solange der per-User-Marker
         `onboardingSeen` nicht gesetzt ist. -->
    <OnboardingTutorial :offen="tutorialOffen" @schliessen="tutorialOffen = false" />

    <AppToast />

    <!-- Mobile Bottom-Nav + FAB-Scanner.
         Erscheint nur, wenn data-layout="mobile" gesetzt ist (siehe CSS). -->
    <nav v-if="auth.istAngemeldet" class="bottom-nav" aria-label="Hauptnavigation">
      <RouterLink to="/" exact-active-class="active">
        <AppIcon name="dashboard" />
        <span class="bn-label">{{ t('app.nav.dashboard') }}</span>
      </RouterLink>
      <RouterLink to="/artikel" active-class="active">
        <AppIcon name="artikel" />
        <span class="bn-label">{{ t('app.nav.artikel') }}</span>
      </RouterLink>
      <RouterLink to="/scan" class="bn-fab" aria-label="Barcode-Scanner öffnen">
        <AppIcon name="scan" />
        <span class="bn-label">Scan</span>
      </RouterLink>
      <RouterLink to="/buchungen" active-class="active">
        <AppIcon name="buchungen" />
        <span class="bn-label">{{ t('app.nav.buchungen') }}</span>
      </RouterLink>
      <RouterLink v-if="settings.settings.akkutauschAktiv" to="/akkutausch" active-class="active">
        <AppIcon name="akkutausch" />
        <span class="bn-label">{{ t('app.nav.akkutausch') }}</span>
      </RouterLink>
    </nav>

    <VersionPanel v-if="versionOffen" @schliessen="closeVersion" />

    <SyncPanel v-if="syncPanelOffen" :online="online" @schliessen="closeSyncPanel" />
  </div>
</template>

<style scoped>
.app-shell {
  min-height: var(--app-vh, 100vh);
  display: flex;
  flex-direction: column;
}

.offline-banner {
  background: var(--warning);
  color: #1a1206;
  text-align: center;
  padding: 0.45rem 1rem;
  font-size: 0.85rem;
  font-weight: 500;
  display: flex;
  gap: 0.5rem;
  align-items: center;
  justify-content: center;
}

.offline-banner .dot {
  width: 0.6rem;
  height: 0.6rem;
  background: #1a1206;
  border-radius: 50%;
  display: inline-block;
}

.sync-error-banner {
  background: rgba(248, 113, 113, 0.16);
  border-bottom: 1px solid rgba(248, 113, 113, 0.5);
  color: var(--text-strong);
  padding: 0.45rem 1rem;
  font-size: 0.82rem;
  display: flex;
  gap: 1rem;
  align-items: center;
  justify-content: center;
}

.sync-error-copy {
  display: flex;
  gap: 0.4rem;
  align-items: baseline;
  flex-wrap: wrap;
  min-width: 0;
}

.sync-error-copy span {
  overflow-wrap: anywhere;
}

.sync-error-banner button {
  flex: 0 0 auto;
  padding: 0.2rem 0.6rem;
  font-size: 0.78rem;
  border: 1px solid rgba(248, 113, 113, 0.6);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-strong);
  cursor: pointer;
  font-family: inherit;
}

.app-header {
  display: flex;
  gap: 1.25rem;
  align-items: center;
  padding: 0.7rem 1.25rem;
  /* Im Android-Fullscreen (kein Browser-Chrome, kein Statusleiste) laeuft die
     WebView bis an den oberen Display-Rand. max() haelt den normalen Padding,
     env() schiebt den Header bei Cutout/Statusleiste nach unten. */
  padding-top: max(0.7rem, env(safe-area-inset-top, 0px));
  border-bottom: 1px solid var(--border);
  /* Slightly translucent so a background gradient shows through. */
  background: color-mix(in srgb, var(--bg-header) 88%, transparent);
  backdrop-filter: saturate(1.4) blur(14px);
  -webkit-backdrop-filter: saturate(1.4) blur(14px);
  position: sticky;
  top: 0;
  z-index: 10;
}

.brand {
  flex: none;
  display: flex;
  align-items: center;
  gap: 0.6rem;
}

.brand strong {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
  letter-spacing: 0.01em;
}

.brand-logo {
  width: auto;
  max-width: 120px;
  height: 32px;
  object-fit: contain;
  border-radius: var(--radius-sm);
}

.app-header nav {
  display: flex;
  gap: 0.25rem;
  flex: 1;
  /* Narrow desktop widths: scroll the nav instead of overlapping the brand. */
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
}

.app-header nav a {
  color: var(--text-muted);
  padding: 0.4rem 0.7rem;
  border-radius: var(--radius-sm);
  font-weight: 500;
  font-size: 0.92rem;
  text-decoration: none;
  display: inline-flex;
  align-items: center;
  transition:
    background 0.15s,
    color 0.15s;
}

.app-header nav a:hover {
  background: color-mix(in srgb, var(--accent) 8%, transparent);
  color: var(--text-strong);
  text-decoration: none;
}

.app-header nav a.router-link-active {
  background: var(--accent-bg);
  color: var(--accent-text);
}

.app-header nav .nav-group-label {
  align-self: center;
  color: var(--text-muted);
  opacity: 0.7;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  font-size: 0.6rem;
  font-weight: 600;
  padding: 0.2rem 0.55rem;
  pointer-events: none;
}

.app-header nav a.scan-link {
  background: var(--accent-bg);
  color: var(--accent-text);
  margin-left: 0.5rem;
}

.app-header nav a.scan-link:hover {
  background: var(--accent-hover);
  text-decoration: none;
}

.app-header nav a.scan-link.router-link-active {
  background: var(--accent);
  color: var(--on-accent);
}

.app-header nav a.inventur-countdown-link {
  position: relative;
  color: var(--text-muted);
  padding: 0.4rem 0.7rem;
  border-radius: var(--radius-sm);
  font-weight: 500;
  font-size: 0.92rem;
  text-decoration: none;
  transition:
    background 0.15s,
    color 0.15s;
}

.app-header nav a.inventur-countdown-link:hover {
  background: color-mix(in srgb, var(--accent) 8%, transparent);
  color: var(--text-strong);
}

.app-header nav a.inventur-countdown-link.router-link-active {
  background: var(--accent-bg);
  color: var(--accent-text);
}

.app-header nav a.inventur-countdown-link.aktiv {
  color: var(--danger);
}

.countdown-badge {
  display: inline-block;
  margin-left: 0.35rem;
  padding: 0.05rem 0.4rem;
  border-radius: var(--radius);
  font-size: 0.75rem;
  font-weight: 600;
  background: rgba(248, 113, 113, 0.15);
  color: var(--danger);
  border: 1px solid rgba(248, 113, 113, 0.35);
}

.header-right {
  display: flex;
  align-items: center;
  gap: 0.6rem;
}

.settings-link {
  --icon-trail: 0;
  --icon-size: 1.45rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  padding: 0;
  border-radius: var(--radius-sm);
  color: var(--text);
  background: transparent;
  transition:
    background 0.15s,
    color 0.15s;
  text-decoration: none;
}

.settings-link:hover {
  background: color-mix(in srgb, var(--accent) 8%, transparent);
  color: var(--text-strong);
  text-decoration: none;
}

.settings-link.router-link-active {
  background: var(--accent-bg);
  color: var(--accent-text);
}

.user-chip {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  background: var(--bg-input);
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 0.2rem 0.4rem 0.2rem 0.5rem;
  font-size: 0.78rem;
}

.user-role {
  background: var(--accent-bg);
  color: var(--accent-text);
  padding: 0.05rem 0.4rem;
  border-radius: 999px;
  font-weight: 600;
  text-transform: uppercase;
  font-size: 0.7rem;
}

.user-email {
  color: var(--text-strong);
  font-weight: 500;
  max-width: 12rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.logout-btn {
  --icon-trail: 0;
  --icon-size: 1rem;
  background: transparent;
  border: none;
  padding: 0.25rem;
  font-size: 1rem;
  color: var(--text-muted);
  cursor: pointer;
  border-radius: 999px;
  line-height: 1;
}

.logout-btn:hover {
  background: color-mix(in srgb, var(--danger) 15%, transparent);
  color: var(--danger);
}

.sync-indicator {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  background: var(--bg-input);
  color: var(--text-muted);
  border: 1px solid var(--border-strong);
  padding: 0.4rem 0.75rem;
  border-radius: var(--radius-sm);
  font-size: 0.8rem;
  font-weight: 600;
  cursor: pointer;
  font-family: inherit;
}

.sync-indicator:hover {
  background: var(--bg-card);
  color: var(--text-strong);
  border-color: var(--accent-border);
}

.sync-dot {
  width: 1.5rem;
  height: 1.5rem;
  border-radius: 50%;
  display: inline-block;
  background: var(--text-muted);
  position: relative;
}

.sync-dot.state-synced {
  background: var(--success);
  box-shadow:
    0 0 0 4px rgba(74, 222, 128, 0.25),
    0 0 14px 4px rgba(74, 222, 128, 0.55);
}

.sync-dot.state-syncing {
  background: #fbbf24;
  box-shadow:
    0 0 0 4px rgba(251, 191, 36, 0.28),
    0 0 14px 4px rgba(251, 191, 36, 0.55);
  animation: syncPulse 1.2s ease-in-out infinite;
}

.sync-dot.state-pending,
.sync-dot.state-stale,
.sync-dot.state-diverged {
  background: #f59e0b;
  box-shadow:
    0 0 0 4px rgba(245, 158, 11, 0.28),
    0 0 14px 4px rgba(245, 158, 11, 0.55);
  animation: syncPulse 1.2s ease-in-out infinite;
}

.sync-dot.state-offline,
.sync-dot.state-error,
.sync-dot.state-origin-unavailable {
  background: var(--danger);
  box-shadow:
    0 0 0 4px rgba(248, 113, 113, 0.3),
    0 0 14px 4px rgba(248, 113, 113, 0.6);
}

.sync-indicator.state-synced {
  border-color: rgba(74, 222, 128, 0.5);
  background: rgba(74, 222, 128, 0.08);
  color: var(--text-strong);
}

.sync-indicator.state-syncing {
  border-color: rgba(251, 191, 36, 0.55);
  background: rgba(251, 191, 36, 0.1);
  color: var(--text-strong);
}

.sync-indicator.state-pending,
.sync-indicator.state-stale,
.sync-indicator.state-diverged {
  border-color: rgba(245, 158, 11, 0.55);
  background: rgba(245, 158, 11, 0.1);
  color: var(--text-strong);
}

.sync-indicator.state-offline,
.sync-indicator.state-error,
.sync-indicator.state-origin-unavailable {
  border-color: rgba(248, 113, 113, 0.6);
  background: rgba(248, 113, 113, 0.12);
  color: var(--text-strong);
}

.sync-indicator-badge {
  background: #f59e0b;
  color: #1a1206;
  font-size: 0.75rem;
  font-weight: 700;
  padding: 0.1rem 0.45rem;
  border-radius: 999px;
  min-width: 1.5rem;
  text-align: center;
}

@keyframes syncPulse {
  0%,
  100% {
    transform: scale(1);
    opacity: 1;
  }
  50% {
    transform: scale(1.18);
    opacity: 0.85;
  }
}

@keyframes pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.4;
  }
}

.sync-counts {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.82rem;
  margin-bottom: 0.5rem;
  table-layout: fixed;
}

.sync-counts th,
.sync-counts td {
  text-align: left;
  padding: 0.3rem 0.4rem;
  border-bottom: 1px solid var(--border);
  overflow-wrap: anywhere;
}

.sync-counts th:nth-child(1),
.sync-counts td:nth-child(1) {
  width: 40%;
}

.sync-counts th:nth-child(2),
.sync-counts td:nth-child(2),
.sync-counts th:nth-child(3),
.sync-counts td:nth-child(3) {
  width: 22%;
  text-align: right;
}

.sync-counts th:nth-child(4),
.sync-counts td:nth-child(4) {
  width: 16%;
  text-align: right;
}

.sync-counts th {
  font-weight: 600;
  font-size: 0.72rem;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--text-muted);
}

.sync-counts td {
  font-family: var(--mono);
}

.sync-cache-confirm {
  margin-top: 0.75rem;
  padding: 0.75rem;
  background: var(--bg-input);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}

.sync-cache-confirm p {
  margin: 0 0 0.5rem;
  font-size: 0.85rem;
}

.sync-cache-confirm-detail {
  color: var(--text-muted);
  font-size: 0.78rem !important;
}

.version-badge {
  background: var(--bg-input);
  color: var(--text-muted);
  border: 1px solid var(--border-strong);
  padding: 0.3rem 0.55rem;
  border-radius: var(--radius-sm);
  font-family: var(--mono);
  font-size: 0.75rem;
  font-weight: 500;
  cursor: pointer;
}

.version-badge:hover {
  background: var(--bg-card);
  color: var(--text-strong);
  border-color: var(--accent-border);
}

main {
  flex: 1;
}

/* ============================================================
   Mobile Bottom-Nav
   ============================================================ */

.bottom-nav {
  display: none;
}

:root[data-layout='mobile'] .app-header {
  /* Auf Mobile nur Brand + Sync — Rest wandert in Bottom-Nav/Profil. */
  padding: 0.6rem 0.85rem;
  padding-top: max(0.6rem, env(safe-area-inset-top, 0px));
}

:root[data-layout='mobile'] .app-header nav {
  display: none;
}

:root[data-layout='mobile'] .user-chip .user-email {
  display: none;
}

:root[data-layout='mobile'] .version-badge {
  display: none;
}

:root[data-layout='mobile'] .bottom-nav {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 20;
  display: grid;
  grid-template-columns: repeat(5, 1fr);
  align-items: stretch;
  background: var(--bg-card);
  border-top: 1px solid var(--border);
  padding: 0.35rem 0.25rem calc(0.35rem + env(safe-area-inset-bottom));
  box-shadow: 0 -2px 8px rgba(0, 0, 0, 0.18);
}

:root[data-layout='mobile'] .bottom-nav a {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.35rem;
  text-decoration: none;
  color: var(--text-muted);
  border-radius: var(--radius-sm);
  padding: 0.35rem 0.25rem;
  font-size: 0.72rem;
  font-weight: 500;
  min-height: 2.75rem;
}

:root[data-layout='mobile'] .bottom-nav a.active {
  color: var(--accent-text);
}

/* Active tab: the icon sits in a tinted pill (same tint as .icon-tile). */

:root[data-layout='mobile'] .bottom-nav a.active:not(.bn-fab) .app-icon {
  box-sizing: content-box;
  padding: 0.2rem 0.85rem;
  border-radius: var(--radius-pill);
  background: var(--accent-bg);
}

:root[data-layout='mobile'] .bottom-nav a .bn-icon {
  font-size: 1.15rem;
  line-height: 1;
}

:root[data-layout='mobile'] .bottom-nav a .app-icon {
  width: 1.25rem;
  height: 1.25rem;
  margin: 0;
}

:root[data-layout='mobile'] .bottom-nav a.bn-fab {
  background: var(--accent);
  color: var(--on-accent);
  margin: -0.85rem 0.25rem 0;
  border-radius: 1rem;
  font-weight: 600;
  box-shadow: 0 4px 14px color-mix(in srgb, var(--accent) 40%, transparent);
  position: relative;
}

:root[data-layout='mobile'] .bottom-nav a.bn-fab .app-icon {
  width: 1.65rem;
  height: 1.65rem;
  margin: 0;
  stroke: var(--on-accent);
}

:root[data-layout='mobile'] .bottom-nav a.bn-fab:hover {
  background: var(--accent-hover);
  text-decoration: none;
  color: var(--on-accent);
}

@media (max-width: 720px) {
  .app-header {
    flex-wrap: wrap;
    gap: 0.5rem;
    padding: 0.6rem 0.75rem;
    padding-top: max(0.6rem, env(safe-area-inset-top, 0px));
  }

  .app-header nav {
    order: 3;
    flex-basis: 100%;
    justify-content: center;
    flex-wrap: wrap;
  }

  .brand {
    flex: 1 1 0;
    min-width: 0;
  }

  /* Sync-Panel: auf Mobile schmaler, sonst rutscht es aus dem Viewport. */

  /* Mindestbestand-Dropdown: bleibt Drop-Down-Logik, schmaler Rand. */

  .mindestbestand-dropdown {
    right: -0.5rem;
  }

  .user-email {
    display: none;
  }
}
</style>
