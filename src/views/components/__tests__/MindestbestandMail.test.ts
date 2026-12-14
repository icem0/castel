import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import MindestbestandMail from '../MindestbestandMail.vue'
import de from '../../../locales/de-DE'

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('../../../auth/api', () => ({ apiFetch }))

const i18n = createI18n({ legacy: false, locale: 'de-DE', messages: { 'de-DE': de } })

function zustand(konfiguriert: boolean) {
  return {
    smtp: {
      quelle: 'ui',
      aktiv: konfiguriert,
      konfiguriert,
      host: konfiguriert ? 'smtp.example.com' : null,
      port: 587,
      benutzer: '',
      absender: 'castel@example.com',
      sammelStunde: 7,
      passwortGesetzt: false,
      passwortUnlesbar: false,
      methode: 'smtp',
      tenantId: '',
      clientId: '',
      clientSecretGesetzt: false,
      clientSecretUnlesbar: false,
    },
    einstellung: { modus: 'taeglich', empfaenger: [] },
    empfaenger: ['admin@example.com'],
    letzterVersand: null,
  }
}

beforeEach(() => apiFetch.mockReset())

describe('MindestbestandMail', () => {
  it('ohne SMTP: Hinweis, Testmail gesperrt', async () => {
    apiFetch.mockResolvedValue(zustand(false))
    const w = mount(MindestbestandMail, { global: { plugins: [i18n] } })
    await flushPromises()
    expect(w.get('[data-test="mail-aus"]').text()).toContain('Mailserver')
    expect(w.get('[data-test="mail-test"]').attributes('disabled')).toBeDefined()
  })

  it('speichert Modus und Empfaenger, ungueltige Adresse sperrt den Knopf', async () => {
    apiFetch.mockImplementation(async (pfad: string) =>
      pfad === '/api/admin/mail' ? zustand(true) : {},
    )
    const w = mount(MindestbestandMail, { global: { plugins: [i18n] } })
    await flushPromises()
    expect(w.get('[data-test="mail-empfaenger"]').element).toBeTruthy()
    await w.get('[data-test="mail-empfaenger"]').setValue('lager@example.com\nkaputt')
    w.get('[data-test="mail-ungueltig"]')
    expect(w.get('[data-test="mail-speichern"]').attributes('disabled')).toBeDefined()

    await w.get('[data-test="mail-empfaenger"]').setValue('lager@example.com, chef@example.com')
    await w.get('[data-test="mail-modus"]').setValue('sofort')
    await w.get('[data-test="mail-speichern"]').trigger('click')
    await flushPromises()
    const put = apiFetch.mock.calls.find((c) => c[0] === '/api/admin/mail/einstellung')
    expect(JSON.parse(put?.[1].body)).toEqual({
      modus: 'sofort',
      empfaenger: ['lager@example.com', 'chef@example.com'],
    })
  })

  it('Testmail meldet die Empfaenger', async () => {
    apiFetch.mockImplementation(async (pfad: string) =>
      pfad === '/api/admin/mail/test' ? { ok: true, an: ['admin@example.com'] } : zustand(true),
    )
    const w = mount(MindestbestandMail, { global: { plugins: [i18n] } })
    await flushPromises()
    await w.get('[data-test="mail-test"]').trigger('click')
    await flushPromises()
    expect(w.text()).toContain('Testmail verschickt an admin@example.com')
  })
})
