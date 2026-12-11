// Sync panel split out of App.vue: loads fresh details when it opens,
// shows the derived state and closes via its own button.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createI18n } from 'vue-i18n'
import SyncPanel from '../SyncPanel.vue'
import de from '../../locales/de-DE'
import { useSyncStore } from '../../stores/sync'

const i18n = createI18n({ legacy: false, locale: 'de-DE', messages: { 'de-DE': de } })

function mountPanel(online = true) {
  return mount(SyncPanel, {
    props: { online },
    global: { plugins: [i18n], stubs: { SyncDiagnostics: true, SyncQuarantaene: true } },
  })
}

beforeEach(() => {
  setActivePinia(createPinia())
})

describe('SyncPanel', () => {
  it('laedt beim Oeffnen den Status neu', async () => {
    const sync = useSyncStore()
    const refresh = vi.spyOn(sync, 'refresh').mockResolvedValue()
    mountPanel()
    await flushPromises()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('zeigt offline als Zustand', async () => {
    const sync = useSyncStore()
    vi.spyOn(sync, 'refresh').mockResolvedValue()
    const w = mountPanel(false)
    await flushPromises()
    expect(w.find('.sync-panel-state').text()).toBe('Offline')
  })

  it('meldet einen Fehler beim Laden', async () => {
    const sync = useSyncStore()
    vi.spyOn(sync, 'refresh').mockRejectedValue(new Error('weg'))
    const w = mountPanel()
    await flushPromises()
    expect(w.text()).toContain('Konnte Server-Status nicht abrufen')
  })

  it('schliesst ueber den eigenen Button', async () => {
    const sync = useSyncStore()
    vi.spyOn(sync, 'refresh').mockResolvedValue()
    const w = mountPanel()
    await flushPromises()
    const schliessen = w.findAll('button').find((b) => b.text() === 'Schließen')
    await schliessen?.trigger('click')
    expect(w.emitted('schliessen')).toHaveLength(1)
  })
})
