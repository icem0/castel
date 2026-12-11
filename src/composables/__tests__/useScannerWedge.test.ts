// Global wedge scanner: simulated keyboard input outside and inside form
// fields.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import { mount, type VueWrapper } from '@vue/test-utils'
import { istEingabeZiel, useScannerWedge } from '../useScannerWedge'

let wrapper: VueWrapper | null = null

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

function montiere(onCode: (c: string) => void, aktiv: () => boolean = () => true) {
  wrapper = mount(
    defineComponent({
      setup() {
        useScannerWedge(onCode, aktiv)
        return () => h('div')
      },
    }),
    { attachTo: document.body },
  )
}

function scanne(ziel: EventTarget, code: string, extra: KeyboardEventInit = {}): KeyboardEvent {
  for (const key of code) {
    ziel.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...extra }))
  }
  const enter = new KeyboardEvent('keydown', {
    key: 'Enter',
    bubbles: true,
    cancelable: true,
    ...extra,
  })
  ziel.dispatchEvent(enter)
  return enter
}

describe('useScannerWedge', () => {
  it('meldet einen Scan ausserhalb von Eingabefeldern und schluckt das Enter', () => {
    const onCode = vi.fn()
    montiere(onCode)
    const enter = scanne(document.body, '4006381333931')
    expect(onCode).toHaveBeenCalledWith('4006381333931')
    expect(enter.defaultPrevented).toBe(true)
  })

  it('laesst Eingaben in einem Textfeld in Ruhe', () => {
    const onCode = vi.fn()
    montiere(onCode)
    const input = document.createElement('input')
    document.body.appendChild(input)
    scanne(input, '4006381333931')
    expect(onCode).not.toHaveBeenCalled()
  })

  it('ignoriert Tastenkombinationen mit Strg', () => {
    const onCode = vi.fn()
    montiere(onCode)
    scanne(document.body, 'ABCDEF', { ctrlKey: true })
    expect(onCode).not.toHaveBeenCalled()
  })

  it('tut nichts, solange er abgeschaltet ist', () => {
    const onCode = vi.fn()
    montiere(onCode, () => false)
    scanne(document.body, '4006381333931')
    expect(onCode).not.toHaveBeenCalled()
  })

  it('haengt sich beim Entfernen ab', () => {
    const onCode = vi.fn()
    montiere(onCode)
    wrapper?.unmount()
    wrapper = null
    scanne(document.body, '4006381333931')
    expect(onCode).not.toHaveBeenCalled()
  })
})

describe('istEingabeZiel', () => {
  it('unterscheidet Textfelder von Knoepfen und Checkboxen', () => {
    const text = document.createElement('input')
    const box = Object.assign(document.createElement('input'), { type: 'checkbox' })
    expect(istEingabeZiel(text)).toBe(true)
    expect(istEingabeZiel(document.createElement('textarea'))).toBe(true)
    expect(istEingabeZiel(box)).toBe(false)
    expect(istEingabeZiel(document.createElement('button'))).toBe(false)
    expect(istEingabeZiel(null)).toBe(false)
  })
})
