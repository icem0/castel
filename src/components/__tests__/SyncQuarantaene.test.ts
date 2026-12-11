// Rejected sync ops: one readable message per server code and the
// matching actions (send again / discard or take the server version).

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createI18n } from 'vue-i18n'
import SyncQuarantaene from '../SyncQuarantaene.vue'
import de from '../../locales/de-DE'
import type { QuarantinedItem } from '../../services/sync/worker'

const worker = vi.hoisted(() => ({
  releaseQuarantine: vi.fn(async () => {}),
  discardQuarantine: vi.fn(async () => {}),
}))
vi.mock('../../services/sync/worker', () => worker)

const i18n = createI18n({ legacy: false, locale: 'de-DE', messages: { 'de-DE': de } })

function item(lastError: string, entity = 'buchung'): QuarantinedItem {
  return {
    outboxId: 'o1',
    entity,
    op: 'create',
    payloadId: 'abcdef1234',
    attempts: 5,
    lastError,
    quarantinedAt: '2026-12-11T10:00:00Z',
    quarantineReason: 'Nach 5 Fehlversuchen stillgelegt',
    createdAt: '2026-12-11T09:00:00Z',
  }
}

function mountMit(items: QuarantinedItem[]) {
  return mount(SyncQuarantaene, { props: { items }, global: { plugins: [i18n] } })
}

beforeEach(() => {
  setActivePinia(createPinia())
  worker.releaseQuarantine.mockClear()
  worker.discardQuarantine.mockClear()
  vi.spyOn(window, 'confirm').mockReturnValue(true)
})

describe('SyncQuarantaene', () => {
  it('ist ohne Eintraege unsichtbar', () => {
    expect(mountMit([]).find('[data-test="sync-quarantaene"]').exists()).toBe(false)
  })

  it('NEGATIVE_BESTAND: nennt Bestand und Menge, verwirft die Buchung nach Rueckfrage', async () => {
    const w = mountMit([
      item('NEGATIVE_BESTAND: Entnahme würde Bestand negativ machen: aktuell 2, angefordert 5'),
    ])
    const zeile = w.get('[data-test="ablehnung-NEGATIVE_BESTAND"]')
    expect(zeile.text()).toContain('nur 2 vorhanden')
    expect(zeile.text()).toContain('sollten 5')
    const knopf = zeile.get('[data-test="ablehnung-verwerfen"]')
    expect(knopf.text()).toBe('Buchung verwerfen')
    await knopf.trigger('click')
    await flushPromises()
    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('nie an den Server'))
    expect(worker.discardQuarantine).toHaveBeenCalledWith('o1')
  })

  it('NEGATIVE_BESTAND: erneut senden gibt das Item frei', async () => {
    const w = mountMit([item('NEGATIVE_BESTAND: aktuell 0, angefordert 1')])
    await w.get('[data-test="ablehnung-erneut"]').trigger('click')
    await flushPromises()
    expect(worker.releaseQuarantine).toHaveBeenCalledWith('o1')
  })

  it('CONFLICT: bietet erneut senden und Server-Fassung uebernehmen', async () => {
    const w = mountMit([item('CONFLICT: Umlagerungspartner fehlt', 'artikel')])
    const zeile = w.get('[data-test="ablehnung-CONFLICT"]')
    expect(zeile.get('[data-test="ablehnung-erneut"]').text()).toBe('Meine Änderung erneut senden')
    const uebernehmen = zeile.get('[data-test="ablehnung-verwerfen"]')
    expect(uebernehmen.text()).toBe('Server-Fassung übernehmen')
    await uebernehmen.trigger('click')
    await flushPromises()
    expect(worker.discardQuarantine).toHaveBeenCalledWith('o1')
  })

  it('VALIDATION: verstaendlicher Text, Servertext nur in den Details', () => {
    const w = mountMit([item('VALIDATION: menge: muss > 0 sein')])
    const zeile = w.get('[data-test="ablehnung-VALIDATION"]')
    expect(zeile.get('.text').text()).toContain('ungültig oder nicht erlaubt')
    expect(zeile.get('.text').text()).not.toContain('menge:')
    expect(zeile.get('details').text()).toContain('menge: muss > 0 sein')
  })

  it('verwirft nichts, wenn die Rueckfrage abgelehnt wird', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    const w = mountMit([item('VALIDATION: x')])
    await w.get('[data-test="ablehnung-verwerfen"]').trigger('click')
    await flushPromises()
    expect(worker.discardQuarantine).not.toHaveBeenCalled()
  })
})
