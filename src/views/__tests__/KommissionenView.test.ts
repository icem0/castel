// Tests der Kommissionen-Verwaltung: An-/Abpinnen.
//
// Angepinnte Kommissionen stehen oben (alphabetisch), danach alle übrigen
// (alphabetisch). Der Pin landet in der globalen Einstellung
// `kommissionenAngepinnt`; beim Entfernen einer Kommission fällt ihr Pin weg.

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import KommissionenView from '../KommissionenView.vue'
import { useSettingsStore } from '../../stores/settings'
import { resetDbForTests } from '../../db/database'
import { clearLocalDbForTests } from '../../services/sync/reset-local-db'
import { sessionSchreiben } from '../../auth/session'
import { jetztIso } from '../../domain/ids'
import { i18n } from '../../i18n'

let pinia: Pinia

async function warteAufStore(): Promise<void> {
  await flushPromises()
  await new Promise<void>((r) => setTimeout(r, 60))
  await flushPromises()
}

function titel(w: ReturnType<typeof mount>): string[] {
  return w.findAll('.kommission-list .row-title').map((e) => e.text())
}

describe('KommissionenView — anpinnen', () => {
  beforeEach(async () => {
    resetDbForTests()
    await clearLocalDbForTests()
    pinia = createPinia()
    setActivePinia(pinia)
    sessionSchreiben({
      userId: 'admin-1',
      email: 'admin@example.com',
      rolle: 'admin',
      anzeigename: 'Admin',
      loginAm: jetztIso(),
      mustChangePassword: false,
      jwtExpiresAt: jetztIso(),
    })
  })

  afterEach(async () => {
    await clearLocalDbForTests()
  })

  it('pinnt eine Kommission an und wieder ab', async () => {
    const settings = useSettingsStore(pinia)
    settings.start()
    await settings.setKommissionen(['Charlie', 'Alpha', 'Bravo'])
    await warteAufStore()

    const w = mount(KommissionenView, { global: { plugins: [pinia, i18n] } })
    await warteAufStore()
    expect(titel(w)).toEqual(['Alpha', 'Bravo', 'Charlie'])

    // Pin "Charlie" → moves to the top.
    const knoepfe = w.findAll('.pin-knopf')
    await knoepfe[2]!.trigger('click')
    await warteAufStore()
    expect(settings.settings.kommissionenAngepinnt).toEqual(['Charlie'])
    expect(titel(w)).toEqual(['Charlie', 'Alpha', 'Bravo'])
    expect(w.findAll('.pin-knopf')[0]!.attributes('aria-pressed')).toBe('true')

    // Unpin again → back to the plain alphabetical order.
    await w.findAll('.pin-knopf')[0]!.trigger('click')
    await warteAufStore()
    expect(settings.settings.kommissionenAngepinnt).toEqual([])
    expect(titel(w)).toEqual(['Alpha', 'Bravo', 'Charlie'])
    settings.stop()
  })

  it('entfernt den Pin zusammen mit der Kommission', async () => {
    const settings = useSettingsStore(pinia)
    settings.start()
    await settings.setKommissionen(['Alpha', 'Bravo'])
    await settings.setKommissionenAngepinnt(['Bravo'])
    await warteAufStore()

    const w = mount(KommissionenView, { global: { plugins: [pinia, i18n] } })
    await warteAufStore()
    expect(titel(w)).toEqual(['Bravo', 'Alpha'])

    await w.findAll('.kommission-list button.danger')[0]!.trigger('click')
    await warteAufStore()
    expect(settings.settings.kommissionen).toEqual(['Alpha'])
    expect(settings.settings.kommissionenAngepinnt).toEqual([])
    settings.stop()
  })
})
