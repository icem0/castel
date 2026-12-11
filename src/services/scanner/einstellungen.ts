// Device-local scanner preferences (localStorage, like other per-device
// settings): a handheld with a wedge scanner and a desk PC want different
// behaviour, so these are not synced per user.

import { ref, watch, type Ref } from 'vue'

const WEDGE_KEY = 'castel.scanner.wedge'
const FEEDBACK_KEY = 'castel.scanner.feedback'

function lese(key: string, standard: boolean): boolean {
  try {
    const v = localStorage.getItem(key)
    return v === null ? standard : v === '1'
  } catch {
    return standard
  }
}

function persistent(key: string, standard: boolean): Ref<boolean> {
  const r = ref(lese(key, standard))
  watch(r, (v) => {
    try {
      localStorage.setItem(key, v ? '1' : '0')
    } catch {
      /* private mode: keep the in-memory value */
    }
  })
  return r
}

/** Recognise wedge-scanner input on every page (default on). */
export const wedgeAktiv = persistent(WEDGE_KEY, true)
/** Beep and vibrate on a recognised scan and a saved booking (default on). */
export const feedbackAktiv = persistent(FEEDBACK_KEY, true)
