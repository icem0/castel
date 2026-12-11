// Tests für das Update-Menü (UpdateMenu.vue).
//
// Regression: "Beim Klick auf 'Auf Updates prüfen' passiert nichts."
// Ursache war, dass der Fehler nur im Block fuer ein vorhandenes Ergebnis
// gerendert wurde und der Button waehrend des Requests verschwand. Ein
// fehlgeschlagener Check sah damit komplett tot aus.
//
// Diese Tests sichern ab:
//   * der Pruef-Button ist IMMER vorhanden und klickbar
//   * der Fehler wird IMMER angezeigt (auch ohne Ergebnis)
//   * ein Klick loest 'pruefen' aus und propagiert NICHT zum Dokument
//     (sonst schliesst das Panel)
//   * ohne Update-Dienst gibt es keinen Start-Button, nur den Befehl
//   * mit Update-Dienst: Start nur nach Bestaetigung, Fortschritt sichtbar

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import UpdateMenu from '../UpdateMenu.vue'
import de from '../../locales/de-DE'
import type { UpdateCheck, UpdaterStatus } from '../../services/admin/update-check'

const api = vi.hoisted(() => ({
  status: { online: false, lastSeen: null, state: null } as UpdaterStatus,
  fetchUpdaterStatus: vi.fn(),
  startUpdate: vi.fn(),
  rollbackUpdate: vi.fn(),
}))

vi.mock('../../services/admin/update-check', async (orig) => ({
  ...(await orig<typeof import('../../services/admin/update-check')>()),
  fetchUpdaterStatus: api.fetchUpdaterStatus,
  startUpdate: api.startUpdate,
  rollbackUpdate: api.rollbackUpdate,
}))

beforeEach(() => {
  api.status = { online: false, lastSeen: null, state: null }
  api.fetchUpdaterStatus.mockReset().mockImplementation(async () => api.status)
  api.startUpdate.mockReset()
  api.rollbackUpdate.mockReset()
})

const i18n = createI18n({
  legacy: false,
  locale: 'de-DE',
  fallbackLocale: 'de-DE',
  messages: { 'de-DE': de },
})

function check(overrides: Partial<UpdateCheck> = {}): UpdateCheck {
  return {
    current: 'abc1234',
    latest: 'def5678',
    updateAvailable: true,
    commitsBehind: 2,
    commits: [],
    checkedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

type Props = {
  check?: UpdateCheck | null
  checkLaeuft?: boolean
  checkFehler?: string | null
}

function mountMit(props: Props = {}) {
  return mount(UpdateMenu, {
    props: {
      check: null,
      checkLaeuft: false,
      checkFehler: null,
      ...props,
    },
    global: { plugins: [i18n] },
  })
}

describe('UpdateMenu', () => {
  it('zeigt den Pruef-Button auch ohne Ergebnis an', () => {
    const wrapper = mountMit()
    const btn = wrapper.get('[data-test="update-pruefen"]')
    expect(btn.attributes('disabled')).toBeUndefined()
  })

  it('zeigt den Pruef-Button auch bei einem Fehler an', () => {
    const wrapper = mountMit({ checkFehler: 'GitHub API: HTTP 403' })
    wrapper.get('[data-test="update-pruefen"]')
    // Der Fehler ist sichtbar — er darf nicht im Ergebnis-Block versteckt sein.
    const fehler = wrapper.get('[data-test="update-fehler"]')
    expect(fehler.text()).toContain('GitHub API: HTTP 403')
  })

  it('laesst den Pruef-Button waehrend des Checks sichtbar (nur disabled)', () => {
    const wrapper = mountMit({ checkLaeuft: true })
    const btn = wrapper.get('[data-test="update-pruefen"]')
    expect(btn.attributes('disabled')).toBeDefined()
  })

  it('loest beim Klick "pruefen" aus und stoppt die Propagation', async () => {
    const wrapper = mountMit()
    const stopPropagation = vi.fn()
    await wrapper.get('[data-test="update-pruefen"]').trigger('click', { stopPropagation })
    expect(wrapper.emitted('pruefen')).toHaveLength(1)
    // Ohne .stop wuerde der Klick das Versions-Panel schliessen.
    expect(stopPropagation).toHaveBeenCalled()
  })

  it('zeigt Versionen und den Hinweis auf das Server-Update bei verfuegbarem Update', () => {
    const wrapper = mountMit({ check: check() })
    expect(wrapper.get('[data-test="update-versionen"]').text()).toContain('abc1234')
    expect(wrapper.get('[data-test="update-versionen"]').text()).toContain('def5678')
    wrapper.get('[data-test="update-verfuegbar"]')
    expect(wrapper.get('[data-test="update-befehl"]').text()).toContain(
      'docker compose pull && docker compose up -d',
    )
  })

  it('startet das Update mit Update-Dienst erst nach Bestaetigung', async () => {
    api.status = { online: true, lastSeen: '2026-12-11T10:00:00Z', state: null }
    api.startUpdate.mockImplementation(async () => {
      api.status = {
        online: true,
        lastSeen: null,
        state: {
          id: 'r1',
          phase: 'running',
          ok: null,
          step: 'pull',
          message: null,
          startedAt: null,
          finishedAt: null,
          versionBefore: null,
          versionAfter: null,
          log: null,
        },
      }
      return { requested: true, id: 'r1' }
    })
    const wrapper = mountMit({ check: check() })
    await flushPromises()
    expect(wrapper.find('[data-test="update-befehl"]').exists()).toBe(false)

    await wrapper.get('[data-test="update-start"]').trigger('click')
    expect(api.startUpdate).not.toHaveBeenCalled()
    wrapper.get('[data-test="update-dialog"]')

    await wrapper.get('[data-test="update-bestaetigen"]').trigger('click')
    await flushPromises()
    expect(api.startUpdate).toHaveBeenCalledWith({ ohneSicherung: false })
    expect(wrapper.get('[data-test="update-laeuft"]').text()).toContain('neue Version wird geladen')
    expect(wrapper.find('[data-test="update-start"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('zeigt einen fehlgeschlagenen Lauf mit Grund und Protokoll', async () => {
    api.status = {
      online: true,
      lastSeen: null,
      state: {
        id: 'r0',
        phase: 'failed',
        ok: false,
        step: 'pruefen',
        message: 'Konfiguration weicht ab',
        startedAt: null,
        finishedAt: null,
        versionBefore: null,
        versionAfter: null,
        log: 'zeile 1',
      },
    }
    const wrapper = mountMit({ check: check() })
    await flushPromises()
    expect(wrapper.get('[data-test="update-fehlgeschlagen"]').text()).toContain(
      'Konfiguration weicht ab',
    )
  })

  it('bietet nach gescheiterter Sicherung ein Update ohne Sicherung an', async () => {
    api.status = {
      online: true,
      lastSeen: null,
      state: {
        id: 'r0',
        phase: 'failed',
        ok: false,
        step: 'backup',
        message: 'pg_dump fehlgeschlagen',
        startedAt: null,
        finishedAt: null,
        versionBefore: null,
        versionAfter: null,
        log: null,
      },
    }
    api.startUpdate.mockResolvedValue({ requested: true, id: 'r1' })
    const wrapper = mountMit({ check: check() })
    await flushPromises()
    await wrapper.get('[data-test="update-ohne-sicherung"]').trigger('click')
    await flushPromises()
    expect(api.startUpdate).toHaveBeenCalledWith({ ohneSicherung: true })
    wrapper.unmount()
  })

  it('meldet eine automatische Rueckkehr und bietet die Rueckkehr per Klick an', async () => {
    api.status = {
      online: true,
      lastSeen: null,
      state: {
        id: 'r0',
        phase: 'failed',
        ok: false,
        step: 'health',
        message: 'API antwortet nicht',
        startedAt: null,
        finishedAt: null,
        versionBefore: null,
        versionAfter: null,
        backup: 'castel-backup-2026-12-11.zip',
        rolledBack: true,
        previousAvailable: true,
        log: null,
      },
    }
    api.rollbackUpdate.mockResolvedValue({ requested: true, id: 'r2' })
    const wrapper = mountMit({ check: check() })
    await flushPromises()
    wrapper.get('[data-test="update-zurueckgerollt"]')
    expect(wrapper.get('[data-test="update-backup"]').text()).toContain(
      'castel-backup-2026-12-11.zip',
    )
    await wrapper.get('[data-test="update-rueckkehr"]').trigger('click')
    expect(api.rollbackUpdate).not.toHaveBeenCalled()
    await wrapper.get('[data-test="update-rueckkehr-bestaetigen"]').trigger('click')
    await flushPromises()
    expect(api.rollbackUpdate).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('kopiert den Update-Befehl in die Zwischenablage', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const wrapper = mountMit({ check: check() })
    await wrapper.get('[data-test="update-kopieren"]').trigger('click')
    expect(writeText).toHaveBeenCalledWith('docker compose pull && docker compose up -d')
  })

  it('zeigt statt des Befehls einen Hinweis, solange das Image noch gebaut wird', () => {
    const wrapper = mountMit({ check: check({ imageReady: false }) })
    wrapper.get('[data-test="update-image-baut"]')
    expect(wrapper.find('[data-test="update-befehl"]').exists()).toBe(false)
  })

  it('listet offene PRs als noch nicht installierbar, auch wenn aktuell', () => {
    const wrapper = mountMit({
      check: check({
        updateAvailable: false,
        pendingPrs: [
          { number: 4, title: 'Facelifting', url: 'https://github.com/icem0/castel/pull/4' },
        ],
      }),
    })
    expect(wrapper.get('[data-test="update-offene-prs"]').text()).toContain('main')
    expect(wrapper.text()).toContain('#4')
    expect(wrapper.text()).toContain('Facelifting')
  })

  it('bietet ohne Update-Dienst keinen Start-Button an, nur den Befehl', async () => {
    const wrapper = mountMit({ check: check() })
    await flushPromises()
    wrapper.get('[data-test="update-updater-offline"]')
    expect(wrapper.find('[data-test="update-start"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="update-dialog"]').exists()).toBe(false)
    // Only "check" and "copy command" - nothing that starts an update.
    expect(wrapper.findAll('button').map((b) => b.attributes('data-test'))).toEqual([
      'update-kopieren',
      'update-pruefen',
    ])
  })

  it('zeigt keinen Server-Hinweis, wenn kein Update verfuegbar ist', () => {
    const wrapper = mountMit({ check: check({ updateAvailable: false }) })
    expect(wrapper.find('[data-test="update-verfuegbar"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="update-manuell"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="update-befehl"]').exists()).toBe(false)
  })
})
