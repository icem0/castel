// Lets a page add extra sections to the central help panel in the top bar.
// The sections are computed lazily (getter) so they follow language and
// permission changes; they are removed again when the page unmounts.

import { computed, onBeforeUnmount, shallowRef, type ComputedRef } from 'vue'
import type { HilfeAbschnitt } from '../domain/hilfe'

const quelle = shallowRef<(() => HilfeAbschnitt[]) | null>(null)

export const zusatzHilfe: ComputedRef<HilfeAbschnitt[]> = computed(() => quelle.value?.() ?? [])

export function useSeitenHilfe(abschnitte: () => HilfeAbschnitt[]): void {
  quelle.value = abschnitte
  onBeforeUnmount(() => {
    if (quelle.value === abschnitte) quelle.value = null
  })
}
