// Appearance store: accent colour, background colour and background gradient.
//
// Device-local on purpose: the value lives in `localStorage`, so it applies
// before login and before IndexedDB has loaded (no colour flash on start),
// works fully offline and needs no server whitelist entry. The light/dark
// design itself stays the synced per-user `theme` setting.
//
// The persisted value is parsed strictly (`parseErscheinung`), so only
// `#rrggbb` colours and bounded numbers ever reach the CSS.

import { defineStore } from 'pinia'
import { ref } from 'vue'
import {
  ERSCHEINUNG_DEFAULTS,
  parseErscheinung,
  serialisiereErscheinung,
  type Erscheinung,
} from '../domain/erscheinung'

export const ERSCHEINUNG_STORAGE_KEY = 'castel.erscheinung'

export function leseErscheinung(): Erscheinung {
  try {
    return parseErscheinung(localStorage.getItem(ERSCHEINUNG_STORAGE_KEY))
  } catch {
    // Storage blocked (private mode, quota): fall back to defaults.
    return parseErscheinung(null)
  }
}

export const useErscheinungStore = defineStore('erscheinung', () => {
  const erscheinung = ref<Erscheinung>(leseErscheinung())

  function speichern(neu: Erscheinung): void {
    const sauber = parseErscheinung(serialisiereErscheinung(neu))
    erscheinung.value = sauber
    try {
      localStorage.setItem(ERSCHEINUNG_STORAGE_KEY, JSON.stringify(sauber))
    } catch {
      // Not persisted, but still applied for this session.
    }
  }

  function aendern(
    teil: Partial<Omit<Erscheinung, 'verlauf'>> & { verlauf?: Partial<Erscheinung['verlauf']> },
  ): void {
    speichern({
      ...erscheinung.value,
      ...teil,
      verlauf: { ...erscheinung.value.verlauf, ...(teil.verlauf ?? {}) },
    })
  }

  function zuruecksetzen(): void {
    speichern({ ...ERSCHEINUNG_DEFAULTS, verlauf: { ...ERSCHEINUNG_DEFAULTS.verlauf } })
  }

  // Another tab changed the appearance: follow it.
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', (e) => {
      if (e.key === ERSCHEINUNG_STORAGE_KEY) erscheinung.value = parseErscheinung(e.newValue)
    })
  }

  return { erscheinung, speichern, aendern, zuruecksetzen }
})
