import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { ERSCHEINUNG_STORAGE_KEY, useErscheinungStore } from '../erscheinung'

describe('useErscheinungStore', () => {
  beforeEach(() => {
    localStorage.removeItem(ERSCHEINUNG_STORAGE_KEY)
    setActivePinia(createPinia())
  })

  it('persists changes device-locally and reloads them', () => {
    const store = useErscheinungStore()
    store.aendern({ akzent: '#F97316', verlauf: { aktiv: true, winkel: 400 } })
    expect(store.erscheinung.akzent).toBe('#f97316')
    expect(store.erscheinung.verlauf.winkel).toBe(40)

    setActivePinia(createPinia())
    const neu = useErscheinungStore()
    expect(neu.erscheinung.akzent).toBe('#f97316')
    expect(neu.erscheinung.verlauf.aktiv).toBe(true)
  })

  it('never stores an invalid colour', () => {
    const store = useErscheinungStore()
    store.aendern({ hintergrund: 'red;}' })
    expect(store.erscheinung.hintergrund).toBeNull()
    expect(localStorage.getItem(ERSCHEINUNG_STORAGE_KEY)).not.toContain('red')
  })

  it('reset restores the defaults', () => {
    const store = useErscheinungStore()
    store.aendern({ akzent: '#22c55e' })
    store.zuruecksetzen()
    expect(store.erscheinung.akzent).toBeNull()
  })
})
