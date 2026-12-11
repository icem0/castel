// The banner warns when the oldest open outbox entry is older than 24 hours.

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import OutboxAlterBanner from '../OutboxAlterBanner.vue'
import { i18n } from '../../i18n'
import { getDb, resetDbForTests } from '../../db/database'
import { clearLocalDbForTests } from '../../services/sync/reset-local-db'
import type { OutboxEintrag } from '../../db/types'

let pinia: Pinia

function router() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { template: '<div />' } },
      {
        path: '/einstellungen/geraet',
        name: 'einstellungen-geraet',
        component: { template: '<div />' },
      },
    ],
  })
}

async function outbox(createdAt: string, patch: Partial<OutboxEintrag> = {}): Promise<void> {
  await getDb().outbox.add({
    id: `o-${createdAt}`,
    entity: 'buchung',
    op: 'create',
    payload: '{}',
    createdAt,
    syncedAt: null,
    attempts: 0,
    lastError: null,
    quarantinedAt: null,
    ...patch,
  } as OutboxEintrag)
}

async function montiere() {
  const wrapper = mount(OutboxAlterBanner, { global: { plugins: [pinia, router(), i18n] } })
  await flushPromises()
  await new Promise<void>((r) => setTimeout(r, 20))
  await flushPromises()
  return wrapper
}

describe('OutboxAlterBanner', () => {
  beforeEach(async () => {
    resetDbForTests()
    await clearLocalDbForTests()
    pinia = createPinia()
    setActivePinia(pinia)
  })
  afterEach(() => {
    resetDbForTests()
  })

  it('zeigt nichts bei frischen Änderungen', async () => {
    await outbox(new Date(Date.now() - 60 * 60 * 1000).toISOString())
    const w = await montiere()
    expect(w.find('.outbox-alter-banner').exists()).toBe(false)
  })

  it('warnt bei Änderungen älter als 24 Stunden und verlinkt die Geräteseite', async () => {
    await outbox(new Date(Date.now() - 30 * 60 * 60 * 1000).toISOString())
    const w = await montiere()
    const banner = w.find('.outbox-alter-banner')
    expect(banner.exists()).toBe(true)
    expect(banner.text()).toContain('30')
    expect(banner.find('a').attributes('href')).toBe('/einstellungen/geraet')
  })

  it('ignoriert alte, aber schon übertragene Einträge', async () => {
    await outbox(new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString(), {
      syncedAt: new Date().toISOString(),
    })
    const w = await montiere()
    expect(w.find('.outbox-alter-banner').exists()).toBe(false)
  })
})
