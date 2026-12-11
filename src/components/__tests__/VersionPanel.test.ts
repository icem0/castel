// Build info panel split out of App.vue: admins get an update check when
// it opens, other users do not; it closes via its own button.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createI18n } from 'vue-i18n'
import VersionPanel from '../VersionPanel.vue'
import de from '../../locales/de-DE'
import { useAuthStore } from '../../stores/auth'

const upd = vi.hoisted(() => ({ checkUpdate: vi.fn() }))
vi.mock('../../services/admin/update-check', () => upd)

const i18n = createI18n({ legacy: false, locale: 'de-DE', messages: { 'de-DE': de } })

function mountPanel() {
  return mount(VersionPanel, {
    global: { plugins: [i18n], stubs: { UpdateMenu: true, RouterLink: true } },
  })
}

beforeEach(() => {
  setActivePinia(createPinia())
  upd.checkUpdate.mockReset()
  upd.checkUpdate.mockResolvedValue({ error: null })
})

describe('VersionPanel', () => {
  it('prueft fuer Admins beim Oeffnen auf Updates', async () => {
    const auth = useAuthStore()
    vi.spyOn(auth, 'istAdmin', 'get').mockReturnValue(true)
    mountPanel()
    await flushPromises()
    expect(upd.checkUpdate).toHaveBeenCalledTimes(1)
  })

  it('prueft fuer andere Nutzer nicht', async () => {
    mountPanel()
    await flushPromises()
    expect(upd.checkUpdate).not.toHaveBeenCalled()
  })

  it('schliesst ueber den eigenen Button', async () => {
    const w = mountPanel()
    const schliessen = w.findAll('button').find((b) => b.text() === 'Schließen')
    await schliessen?.trigger('click')
    expect(w.emitted('schliessen')).toHaveLength(1)
  })
})
