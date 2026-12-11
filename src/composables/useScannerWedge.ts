// Global keyboard-wedge listener. Keys typed into a form field belong to
// that field (the scanner then fills the field, as before); everywhere
// else a fast burst ending with Enter is handed to `onCode`.

import { onBeforeUnmount, onMounted } from 'vue'
import { WedgeErkenner } from '../domain/scanner-wedge'

export function istEingabeZiel(ziel: EventTarget | null): boolean {
  if (!(ziel instanceof HTMLElement)) return false
  if (ziel.isContentEditable) return true
  const tag = ziel.tagName
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (tag !== 'INPUT') return false
  const typ = (ziel as HTMLInputElement).type
  return !['button', 'checkbox', 'radio', 'submit', 'reset', 'range', 'color', 'file'].includes(typ)
}

export function useScannerWedge(
  onCode: (code: string) => void,
  aktiv: () => boolean = () => true,
): void {
  const erkenner = new WedgeErkenner()

  function onKeydown(e: KeyboardEvent): void {
    if (!aktiv() || e.ctrlKey || e.altKey || e.metaKey || e.isComposing) {
      erkenner.zuruecksetzen()
      return
    }
    if (istEingabeZiel(e.target)) {
      erkenner.zuruecksetzen()
      return
    }
    const code = erkenner.taste(e.key, e.timeStamp || performance.now())
    if (code !== null) {
      // The Enter must not also click a focused button.
      e.preventDefault()
      onCode(code)
    }
  }

  onMounted(() => window.addEventListener('keydown', onKeydown, true))
  onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown, true))
}
