/* eslint-disable vue/one-component-per-file */
import { afterEach, describe, expect, it } from 'vitest'
import { defineComponent, h } from 'vue'
import { mount, type VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import HilfeButton from '../HilfeButton.vue'
import { i18n } from '../../i18n'
import { useSeitenHilfe } from '../../composables/useSeitenHilfe'

const leer = { template: '<div />' }
const MitZusatz = defineComponent({
  setup() {
    useSeitenHilfe(() => [{ titel: 'Punkt A', text: 'Erklärung A' }])
    return () => h('div')
  },
})

function baueRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'dashboard', component: leer },
      { path: '/scan', name: 'scan', component: leer },
      { path: '/info', name: 'info', component: leer },
    ],
  })
}

let w: VueWrapper | null = null
afterEach(() => {
  w?.unmount()
  w = null
  document.body.innerHTML = ''
})

async function mountAuf(pfad: string, extra?: ReturnType<typeof defineComponent>) {
  i18n.global.locale.value = 'de-DE'
  const router = baueRouter()
  await router.push(pfad)
  await router.isReady()
  const Wurzel = defineComponent({
    setup: () => () => [h(HilfeButton), extra ? h(extra) : null],
  })
  w = mount(Wurzel, { attachTo: document.body, global: { plugins: [i18n, router] } })
  return { router }
}

const panel = () => document.body.querySelector('[data-test="hilfe-panel"]')

describe('HilfeButton', () => {
  it('shows a labelled, question-mark help button', async () => {
    await mountAuf('/')
    const btn = w!.get('[data-test="hilfe-button"]')
    expect(btn.text()).toContain('Hilfe')
    expect(btn.html()).toContain('data-icon="hilfe"')
    expect(panel()).toBeNull()
  })

  it('opens the help of the current page and closes on Escape', async () => {
    await mountAuf('/')
    await w!.get('[data-test="hilfe-button"]').trigger('click')
    expect(panel()?.textContent).toContain('Kurzübersicht über Bestand')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await w!.vm.$nextTick()
    expect(panel()).toBeNull()
  })

  it('falls back to a general hint on pages without own text', async () => {
    await mountAuf('/scan')
    await w!.get('[data-test="hilfe-button"]').trigger('click')
    expect(panel()?.textContent).toContain('noch keinen eigenen Hilfetext')
  })

  it('lists extra sections registered by the page', async () => {
    await mountAuf('/', MitZusatz)
    await w!.get('[data-test="hilfe-button"]').trigger('click')
    expect(panel()?.textContent).toContain('Punkt A')
    expect(panel()?.textContent).toContain('Erklärung A')
  })

  it('closes when the route changes', async () => {
    const { router } = await mountAuf('/')
    await w!.get('[data-test="hilfe-button"]').trigger('click')
    expect(panel()).not.toBeNull()
    await router.push('/scan')
    await w!.vm.$nextTick()
    expect(panel()).toBeNull()
  })
})
