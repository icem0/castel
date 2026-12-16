import { afterEach, describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import BuchungListView from '../BuchungListView.vue'
import DashboardView from '../DashboardView.vue'
import { i18n } from '../../i18n'
import { useArtikelStore } from '../../stores/artikel'
import { useStandortStore } from '../../stores/standort'
import { useBuchungStore } from '../../stores/buchung'
import { sessionSchreiben } from '../../auth/session'
import type { Artikel, Buchung, Standort } from '../../db/types'

const router = createRouter({
  history: createMemoryHistory(),
  routes: [{ path: '/:pathMatch(.*)*', component: { template: '<div />' } }],
})

const artikel: Artikel = {
  id: 'a1',
  sharePointId: null,
  titel: 'Schraube',
  status: 'verfuegbar',
  typ: 'Material',
  lieferant: null,
  verpackungseinheit: 10,
  mindestbestand: 20,
  nachbestellHinweis: null,
  bestellnummer: null,
  barcode: null,
  etikettenNeu: false,
  listenpreis: 199,
  einkaufspreis: 500,
  herstellerId: null,
  bestellstatus: 'offen',
  bestelltAm: null,
  bestelltVon: null,
  geaendertAm: '2026-10-01T10:00:00.000Z',
  erstelltAm: '2026-10-01T10:00:00.000Z',
}

const standort: Standort = {
  id: 's1',
  name: 'Lager',
  typ: 'lager',
  projekt: null,
  kennzeichen: null,
  standard: true,
  archiviert: false,
  geaendertAm: '2026-10-01T10:00:00.000Z',
  erstelltAm: '2026-10-01T10:00:00.000Z',
}

const buchung: Buchung = {
  id: 'b1',
  artikelId: 'a1',
  standortId: 's1',
  standortZielId: null,
  typ: 'einlagerung',
  menge: 10,
  paarId: null,
  projekt: null,
  kommentar: 'Für Baustelle Nord, Rest zurück',
  mitteilungAn: null,
  storno: false,
  stornoVon: null,
  storniertDurch: null,
  serverId: null,
  erstelltAm: '2026-10-01T10:00:00.000Z',
  clientEingabeAm: '2026-10-01T10:00:00.000Z',
  erstelltVon: 'admin',
}

function mountMit(komponente: typeof BuchungListView | typeof DashboardView) {
  sessionSchreiben({
    userId: 'u1',
    email: 'admin@example.com',
    rolle: 'admin',
    anzeigename: 'Admin',
    loginAm: '2026-10-01T10:00:00.000Z',
    mustChangePassword: false,
    jwtExpiresAt: '2026-10-02T10:00:00.000Z',
  })
  const pinia = createPinia()
  setActivePinia(pinia)
  useArtikelStore(pinia).artikel = [artikel]
  useStandortStore(pinia).standorte = [standort]
  useBuchungStore(pinia).buchungen = [buchung]
  return mount(komponente, {
    global: { plugins: [pinia, i18n, router] },
  })
}

describe('Buchungskommentare werden angezeigt', () => {
  afterEach(() => {
    sessionSchreiben(null)
  })

  it('shows the comment as a full-width row below its booking, not as a column', () => {
    const wrapper = mountMit(BuchungListView)
    expect(wrapper.find('thead').text()).not.toContain('Kommentar')
    const spalten = wrapper.findAll('thead th').length
    const zelle = wrapper.find('.kommentar-zeile td')
    expect(zelle.text()).toBe('Für Baustelle Nord, Rest zurück')
    expect(zelle.attributes('colspan')).toBe(String(spalten))
  })

  it('shows the comment in the latest bookings on the dashboard', () => {
    const wrapper = mountMit(DashboardView)
    expect(wrapper.find('.buchung-kommentar').text()).toBe('Für Baustelle Nord, Rest zurück')
  })
})
