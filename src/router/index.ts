// Router-Konfiguration gemäß PLAN §8, erweitert um Auth-Routen.
//
// Auth-Guards:
//   - /login ist IMMER erreichbar
//   - alle anderen Routen erfordern eine aktive Session (JWT im localStorage)
//   - Admin-Routen benötigen zusätzlich die passende Berechtigung
//     (`meta.requiresPermission`) — die Rollen-Matrix liegt im Server,
//     der Client fragt die Rechte über den Auth-Store ab.
//   - Wenn der Server nachweislich KEINEN User hat (auth.serverHatUser
//     === false), wird jede Navigation auf /login gezwungen — die
//     LoginView schaltet dann inline in den Setup-Modus. Wichtig: nur
//     reagieren wenn der State DEFINITIV false ist, nicht bei null
//     (offline/unknown), damit Offline-Login nicht in den Setup-Modus
//     rutscht.

import { createRouter, createWebHistory, type RouteRecordRaw } from 'vue-router'
import { useAuthStore } from '../stores/auth'
import { useSettingsStore } from '../stores/settings'
import { istMobilLayout, sollMobilenScannerStarten } from '../services/layout'
import type { Permission } from '../domain/rollen'

declare module 'vue-router' {
  interface RouteMeta {
    /** Route ohne Login erreichbar. */
    public?: boolean
    /** Erforderliche Berechtigungen (alle müssen vorhanden sein). */
    requiresPermission?: Permission[]
  }
}

// Views used right after start and in the warehouse quick path (scan,
// booking, article lookup) stay in the main chunk. All others are loaded on
// demand, which keeps the start bundle small on older handhelds. The
// service worker precaches every chunk (`globPatterns` in vite.config.ts),
// so lazy views also open offline.
import DashboardView from '../views/DashboardView.vue'
import ArtikelListView from '../views/ArtikelListView.vue'
const ArtikelFormView = () => import('../views/ArtikelFormView.vue')
import ArtikelDetailView from '../views/ArtikelDetailView.vue'
const BuchungListView = () => import('../views/BuchungListView.vue')
import BuchungFormView from '../views/BuchungFormView.vue'
const KommissionView = () => import('../views/KommissionView.vue')
const StandortListView = () => import('../views/StandortListView.vue')
const SettingsView = () => import('../views/SettingsView.vue')
const AccountView = () => import('../views/AccountView.vue')
const DarstellungView = () => import('../views/DarstellungView.vue')
const BenachrichtigengView = () => import('../views/BenachrichtigengView.vue')
const GeneralView = () => import('../views/GeneralView.vue')
const DevelopmentView = () => import('../views/DevelopmentView.vue')
const BuchungenLoeschenView = () => import('../views/BuchungenLoeschenView.vue')
const UpdateHilfeView = () => import('../views/UpdateHilfeView.vue')
const ArtikelTypenView = () => import('../views/ArtikelTypenView.vue')
const AkkuTypenView = () => import('../views/AkkuTypenView.vue')
const AkkutauschView = () => import('../views/AkkutauschView.vue')
const KommissionenView = () => import('../views/KommissionenView.vue')
const ArtikelKatalogeView = () => import('../views/ArtikelKatalogeView.vue')
const ImportView = () => import('../views/ImportView.vue')
import LoginView from '../views/LoginView.vue'
const PasswortAendernView = () => import('../views/PasswortAendernView.vue')
const UserVerwaltungView = () => import('../views/UserVerwaltungView.vue')
const RollenView = () => import('../views/RollenView.vue')
import BarcodeScanView from '../views/BarcodeScanView.vue'
const BarcodeErzeugenView = () => import('../views/BarcodeErzeugenView.vue')
const InfoView = () => import('../views/InfoView.vue')
const MindestbestandPanelView = () => import('../views/MindestbestandPanelView.vue')
const InventurView = () => import('../views/InventurView.vue')
const InventurArchivView = () => import('../views/InventurArchivView.vue')
const BackupView = () => import('../views/BackupView.vue')
const GeraetView = () => import('../views/GeraetView.vue')
const ApiKeysView = () => import('../views/ApiKeysView.vue')
const HerstellerView = () => import('../views/HerstellerView.vue')

const routes: RouteRecordRaw[] = [
  // Auth-Routen (kein Login nötig)
  { path: '/login', name: 'login', component: LoginView, meta: { public: true } },
  { path: '/passwort-aendern', name: 'passwort-aendern', component: PasswortAendernView },

  // Geschützte Routen
  { path: '/', name: 'dashboard', component: DashboardView },
  { path: '/artikel', name: 'artikel', component: ArtikelListView },
  {
    // Neuen Artikel anlegen: Stammdaten-Pflege ist Lager-Sache
    // ('artikel.schreiben') — der Basis-User darf nur lesen.
    path: '/artikel/neu',
    name: 'artikel-neu',
    component: ArtikelFormView,
    meta: { requiresPermission: ['artikel.schreiben'] },
  },
  {
    path: '/artikel/:id',
    name: 'artikel-detail',
    component: ArtikelDetailView,
    props: true,
  },
  { path: '/buchungen', name: 'buchungen', component: BuchungListView },
  {
    path: '/buchung/neu',
    name: 'buchung-neu',
    component: BuchungFormView,
    meta: { requiresPermission: ['buchung.erstellen'] },
  },
  {
    path: '/kommission/:buchungId',
    name: 'kommission',
    component: KommissionView,
    props: true,
    // Rebooking to another project is a storno plus a new booking.
    meta: { requiresPermission: ['buchung.erstellen', 'buchung.storno'] },
  },
  {
    // Standorte anlegen/umbenennen: das darf der Lagerist (Lager-Sache),
    // das Loeschen bleibt Admin-Sache.
    path: '/standorte',
    name: 'standorte',
    component: StandortListView,
    meta: { requiresPermission: ['standort.schreiben'] },
  },
  { path: '/einstellungen', name: 'einstellungen', component: SettingsView },
  {
    // Personal, per-user settings (language, theme, sign-out) — every signed-in
    // role may manage its own account.
    path: '/einstellungen/account',
    name: 'einstellungen-account',
    component: AccountView,
  },
  {
    // Alarm tracking is not admin-only: every role may follow its minimum-stock
    // alarms and enable the signal itself (role-based default off for users).
    path: '/einstellungen/benachrichtigengs',
    name: 'einstellungen-benachrichtigengs',
    component: BenachrichtigengView,
  },
  {
    // Global (app-wide) admin settings: standard location, company name,
    // barcode format, Akkutausch toggle.
    path: '/einstellungen/general',
    name: 'einstellungen-general',
    component: GeneralView,
    meta: { requiresPermission: ['globalEinstellung'] },
  },
  {
    // Server-wide appearance (accent, background, gradient, logos, app icon).
    // Admin-only; light/dark and language stay personal (Account).
    path: '/einstellungen/darstellung',
    name: 'einstellungen-darstellung',
    component: DarstellungView,
    meta: { requiresPermission: ['globalEinstellung'] },
  },
  {
    // Old per-device appearance page.
    path: '/einstellungen/erscheinung',
    redirect: '/einstellungen/darstellung',
  },
  {
    path: '/einstellungen/api-keys',
    name: 'einstellungen-api-keys',
    component: ApiKeysView,
    meta: { requiresPermission: ['apiKey.verwalten'] },
  },
  { path: '/info', name: 'info', component: InfoView },
  {
    path: '/einstellungen/user',
    name: 'einstellungen-user',
    component: UserVerwaltungView,
    meta: { requiresPermission: ['benutzer.verwalten'] },
  },
  {
    path: '/einstellungen/rollen',
    name: 'einstellungen-rollen',
    component: RollenView,
    meta: { requiresPermission: ['benutzer.verwalten'] },
  },
  {
    path: '/einstellungen/artikel-typen',
    name: 'einstellungen-artikel-typen',
    component: ArtikelTypenView,
    meta: { requiresPermission: ['stammdaten.verwalten'] },
  },
  {
    path: '/einstellungen/akku-typen',
    name: 'einstellungen-akku-typen',
    component: AkkuTypenView,
    meta: { requiresPermission: ['stammdaten.verwalten'] },
  },
  {
    path: '/einstellungen/kommissionen',
    name: 'einstellungen-kommissionen',
    component: KommissionenView,
    meta: { requiresPermission: ['stammdaten.verwalten'] },
  },
  {
    path: '/einstellungen/artikel-kataloge',
    name: 'einstellungen-artikel-kataloge',
    component: ArtikelKatalogeView,
    meta: { requiresPermission: ['katalog.lesen'] },
  },
  {
    // The alarm log is tracking, not configuration: every role may follow
    // which items are under minimum stock, ordered and replenished again.
    // Writing (mindestbestand config) stays admin-only in the panel itself.
    path: '/einstellungen/mindestbestand',
    name: 'einstellungen-mindestbestand',
    component: MindestbestandPanelView,
  },
  {
    path: '/einstellungen/hersteller',
    name: 'einstellungen-hersteller',
    component: HerstellerView,
    meta: { requiresPermission: ['stammdaten.verwalten'] },
  },
  {
    // Inventur-Stichtag, Abschluss und Archiv. Jeder mit `inventur.lesen`
    // darf den Stand sehen; das Setzen des Stichtags braucht `inventur.stichtag`.
    path: '/einstellungen/inventur',
    name: 'einstellungen-inventur',
    component: InventurView,
    meta: { requiresPermission: ['inventur.lesen'] },
  },
  {
    // Dediziertes Buchungsarchiv mit Zeitraumfilter, Pagination und CSV-Export.
    // Benötigt `inventur.lesen` (gleich wie die Inventur-Hauptseite).
    path: '/einstellungen/inventur/archiv',
    name: 'einstellungen-inventur-archiv',
    component: InventurArchivView,
    meta: { requiresPermission: ['inventur.lesen'] },
  },
  {
    path: '/einstellungen/backup',
    name: 'einstellungen-backup',
    component: BackupView,
    meta: { requiresPermission: ['backup.verwalten'] },
  },
  {
    // Device-local storage: reachable for every role. The local IndexedDB is
    // a disposable mirror — a user must always be able to rebuild it.
    path: '/einstellungen/geraet',
    name: 'einstellungen-geraet',
    component: GeraetView,
  },
  {
    path: '/einstellungen/entwicklung',
    name: 'einstellungen-entwicklung',
    component: DevelopmentView,
    meta: { requiresPermission: ['entwicklung'] },
  },
  {
    path: '/einstellungen/entwicklung/buchungen-loeschen',
    name: 'einstellungen-entwicklung-buchungen-loeschen',
    component: BuchungenLoeschenView,
    meta: { requiresPermission: ['entwicklung'] },
  },
  {
    path: '/einstellungen/update-hilfe',
    name: 'einstellungen-update-hilfe',
    component: UpdateHilfeView,
    meta: { requiresPermission: ['entwicklung'] },
  },
  {
    path: '/import',
    name: 'import',
    component: ImportView,
    meta: { requiresPermission: ['import.fuehren'] },
  },
  { path: '/scan', name: 'scan', component: BarcodeScanView },
  {
    path: '/etiketten',
    name: 'etiketten',
    component: BarcodeErzeugenView,
    meta: { requiresPermission: ['etikett.drucken'] },
  },
  { path: '/akkutausch', name: 'akkutausch', component: AkkutauschView },
  { path: '/:pathMatch(.*)*', redirect: '/' },
]

export const router = createRouter({
  history: createWebHistory(),
  routes,
  // Scroll-Position explizit und deterministisch: neuer Route -> nach oben,
  // Back/Forward -> gespeicherte Position. iOS stellt sonst seine eigene
  // Scroll-Restoration wieder her und der Layout wirkt nach einem
  // Bottom-Nav-Tap, als wuerde es springen.
  scrollBehavior(_to, _from, savedPosition) {
    return savedPosition ?? { top: 0 }
  },
})

// One-shot marker: only the first authenticated navigation (app boot or the
// redirect after login) may send mobile users to the scanner. Tapping the
// dashboard in the bottom nav afterwards must keep working normally.
let scannerStartErledigt = false

router.beforeEach((to) => {
  const auth = useAuthStore()
  const settings = useSettingsStore()
  const isPublic = to.meta.public === true
  const requiredPermissions = to.meta.requiresPermission ?? []

  if (!auth.istAngemeldet) scannerStartErledigt = false

  // Server hat keinen User → erzwinge /login (zeigt Setup-Modus inline).
  // Greift nur bei DEFINITIVEM false, nicht bei null (offline/unknown).
  if (auth.serverHatUser === false && to.name !== 'login') {
    return { name: 'login' }
  }

  if (isPublic) return true
  if (!auth.istAngemeldet) {
    return { name: 'login', query: { redirect: to.fullPath } }
  }
  // One-time password: the server refuses everything else until it is replaced.
  if (auth.mussPasswortAendern) {
    return to.name === 'passwort-aendern' ? true : { name: 'passwort-aendern' }
  }
  // Berechtigungs-Gate: die Route verlangt eine (oder mehrere) Berechtigungen.
  if (requiredPermissions.length > 0 && !requiredPermissions.every((p) => auth.hat(p))) {
    return { name: 'dashboard' }
  }

  // Akkutausch is opt-in. The App.vue watcher catches the case where the
  // setting finishes loading after this guard ran.
  if (
    settings.geladen &&
    !settings.settings.akkutauschAktiv &&
    (to.name === 'akkutausch' || to.name === 'einstellungen-akku-typen')
  ) {
    return { name: 'dashboard' }
  }

  if (
    sollMobilenScannerStarten({
      angemeldet: auth.istAngemeldet,
      bereitsGestartet: scannerStartErledigt,
      // The scanner start is made for booking; read-only users keep the dashboard.
      mobil: istMobilLayout() && auth.hat('buchung.erstellen'),
      routeName: to.name,
    })
  ) {
    scannerStartErledigt = true
    return { name: 'scan', replace: true }
  }
  scannerStartErledigt = true
  return true
})
