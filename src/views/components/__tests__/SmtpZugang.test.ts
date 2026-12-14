import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import SmtpZugang, { type SmtpZustand } from '../SmtpZugang.vue'
import de from '../../../locales/de-DE'

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('../../../auth/api', () => ({ apiFetch }))

const i18n = createI18n({ legacy: false, locale: 'de-DE', messages: { 'de-DE': de } })

function smtp(teil: Partial<SmtpZustand> = {}): SmtpZustand {
  return {
    quelle: 'ui',
    aktiv: true,
    konfiguriert: true,
    host: 'smtp.example.com',
    port: 587,
    benutzer: 'castel',
    absender: 'castel@example.com',
    sammelStunde: 7,
    passwortGesetzt: true,
    passwortUnlesbar: false,
    ...teil,
  }
}

function koerper(): Record<string, unknown> {
  const put = apiFetch.mock.calls.find((c) => c[0] === '/api/admin/mail/smtp')
  return JSON.parse(put?.[1].body)
}

beforeEach(() => {
  apiFetch.mockReset()
  apiFetch.mockResolvedValue({})
})

describe('SmtpZugang', () => {
  it('ohne neues Passwort wird keins mitgeschickt (gespeichertes bleibt)', async () => {
    const w = mount(SmtpZugang, { props: { smtp: smtp() }, global: { plugins: [i18n] } })
    await w.get('[data-test="smtp-host"]').setValue('mail.example.org')
    await w.get('[data-test="smtp-form"]').trigger('submit')
    await flushPromises()
    expect(koerper()).toEqual({
      aktiv: true,
      host: 'mail.example.org',
      port: 587,
      benutzer: 'castel',
      absender: 'castel@example.com',
      sammelStunde: 7,
    })
    expect(w.emitted('gespeichert')).toHaveLength(1)
  })

  it('neues Passwort wird gesendet, danach ist das Feld leer', async () => {
    const w = mount(SmtpZugang, { props: { smtp: smtp() }, global: { plugins: [i18n] } })
    await w.get('[data-test="smtp-passwort"]').setValue('neu-geheim')
    await w.get('[data-test="smtp-form"]').trigger('submit')
    await flushPromises()
    expect(koerper()['passwort']).toBe('neu-geheim')
    expect((w.get('[data-test="smtp-passwort"]').element as HTMLInputElement).value).toBe('')
  })

  it('Passwort entfernen schickt einen leeren Wert', async () => {
    const w = mount(SmtpZugang, { props: { smtp: smtp() }, global: { plugins: [i18n] } })
    await w.get('[data-test="smtp-passwort-weg"]').setValue(true)
    await w.get('[data-test="smtp-form"]').trigger('submit')
    await flushPromises()
    expect(koerper()['passwort']).toBe('')
  })

  it('ungültiger Host oder Absender sperrt das Speichern', async () => {
    const w = mount(SmtpZugang, { props: { smtp: smtp() }, global: { plugins: [i18n] } })
    await w.get('[data-test="smtp-host"]').setValue('kein host')
    expect(w.get('[data-test="smtp-speichern"]').attributes('disabled')).toBeDefined()
    await w.get('[data-test="smtp-host"]').setValue('smtp.example.com')
    await w.get('[data-test="smtp-absender"]').setValue('ohne-at')
    expect(w.get('[data-test="smtp-speichern"]').attributes('disabled')).toBeDefined()
  })

  it('zeigt Hinweis bei Werten aus der .env und bei unlesbarem Passwort', () => {
    const w = mount(SmtpZugang, {
      props: { smtp: smtp({ quelle: 'env', passwortUnlesbar: true }) },
      global: { plugins: [i18n] },
    })
    expect(w.get('[data-test="smtp-env"]').text()).toContain('.env')
    w.get('[data-test="smtp-unlesbar"]')
  })
})
