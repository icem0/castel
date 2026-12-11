<script setup lang="ts">
// UpdateMenu: der Update-Block im Versions-Panel (nur fuer Admins).
//
// Read-only: zeigt installierte und neueste Version (GET /api/update/check).
// Das Update selbst laeuft auf dem Server, nicht aus der App (kein Docker-
// Socket, kein Admin-Trigger im API-Container). Deshalb gibt es statt eines
// Start-Buttons den fertigen Befehl zum Kopieren.
//
// Offene PRs werden extra gelistet: deren Aenderungen sind noch nicht in main
// und damit noch kein installierbares Update.
//
// WICHTIG - zwei Regeln, die den Bug "Klick auf Pruefen passiert nichts"
// verhindern:
//   1. Der Pruef-Button bleibt IMMER sichtbar. Er wird weder durch einen
//      Lade-Hinweis ersetzt noch in einen anderen Block verschoben - der
//      Admin kann immer neu pruefen.
//   2. Der Fehler wird IMMER angezeigt, auch wenn kein Ergebnis vorliegt.
//      Ein fehlgeschlagener Check liefert `current` + `error`; beides wird
//      gerendert, damit der Admin sieht, was installiert ist und WARUM der
//      Vergleich nicht klappte.
//
// Der Click-Handler stoppt die Propagation: sonst wuerde der Klick bis zum
// Dokument blubbern und das Panel (onDocumentClick -> closeVersion) schliessen.

import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { UPDATE_BEFEHL, type UpdateCheck } from '../services/admin/update-check'

const props = defineProps<{
  /** Ergebnis des letzten Checks (null = noch nie geprueft). */
  check: UpdateCheck | null
  /** Ein Check laeuft gerade. */
  checkLaeuft: boolean
  /** Fehlermeldung des letzten Checks. */
  checkFehler: string | null
}>()

const emit = defineEmits<{
  (e: 'pruefen'): void
}>()

const { t } = useI18n()

const kopiert = ref(false)

function kurz(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 7) : t('view.update.unbekannt')
}

async function befehlKopieren(): Promise<void> {
  try {
    await navigator.clipboard.writeText(UPDATE_BEFEHL)
    kopiert.value = true
    setTimeout(() => (kopiert.value = false), 2000)
  } catch {
    // Clipboard blocked (no secure context) - the command stays selectable.
    kopiert.value = false
  }
}
</script>

<template>
  <div class="update-block">
    <h3>{{ t('view.update.h1') }}</h3>

    <!-- Fehler immer anzeigen - auch wenn kein Ergebnis vorliegt. -->
    <p v-if="props.checkFehler" class="wert-fehler" data-test="update-fehler">
      {{ t('view.update.fehlgeschlagen', { error: props.checkFehler }) }}
    </p>

    <template v-if="props.check">
      <p class="hint" data-test="update-versionen">
        {{
          t('view.update.versionen', {
            current: kurz(props.check.current),
            latest: kurz(props.check.latest),
          })
        }}
      </p>
      <template v-if="props.check.updateAvailable === true">
        <p class="hint hint-ok" data-test="update-verfuegbar">
          {{ t('view.update.verfuegbar', { latest: kurz(props.check.latest) }) }}
        </p>
        <ul v-if="props.check.commits.length > 0" class="liste" data-test="update-commits">
          <li v-for="c in props.check.commits.slice(-10)" :key="c.sha">
            <code>{{ c.sha.slice(0, 7) }}</code> {{ c.message }}
          </li>
        </ul>
        <p
          v-if="props.check.imageReady === false"
          class="wert-fehler"
          data-test="update-image-baut"
        >
          {{ t('view.update.imageBaut') }}
        </p>
        <template v-else>
          <p class="hint" data-test="update-manuell">{{ t('view.update.befehlText') }}</p>
          <div class="befehl" data-test="update-befehl">
            <code>{{ UPDATE_BEFEHL }}</code>
            <button type="button" data-test="update-kopieren" @click.stop="befehlKopieren">
              {{ kopiert ? t('view.update.kopiert') : t('view.update.kopieren') }}
            </button>
          </div>
        </template>
      </template>
      <p v-else-if="props.check.updateAvailable === false" class="hint hint-ok">
        {{ t('view.update.aktuellVersion') }}
      </p>

      <template v-if="props.check.pendingPrs && props.check.pendingPrs.length > 0">
        <p class="hint" data-test="update-offene-prs">{{ t('view.update.offenePrs') }}</p>
        <ul class="liste">
          <li v-for="pr in props.check.pendingPrs" :key="pr.number">
            <a :href="pr.url" target="_blank" rel="noopener noreferrer" @click.stop
              >#{{ pr.number }}</a
            >
            {{ pr.title }}
          </li>
        </ul>
      </template>
    </template>

    <!-- Der Button bleibt immer sichtbar - auch waehrend und nach dem Check. -->
    <div class="actions">
      <button
        type="button"
        data-test="update-pruefen"
        :disabled="props.checkLaeuft"
        @click.stop="emit('pruefen')"
      >
        {{ props.checkLaeuft ? t('view.update.pruefLaeuft') : t('view.update.pruefen') }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.update-block {
  margin-top: 1rem;
  padding-top: 0.75rem;
  border-top: 1px solid var(--border);
}
.update-block h3 {
  margin: 0 0 0.5rem;
  font-size: 0.95rem;
  color: var(--text-strong);
}
.update-block .actions {
  display: flex;
  gap: 0.5rem;
  flex-wrap: wrap;
  margin-top: 0.5rem;
}
.liste {
  margin: 0.25rem 0 0.5rem;
  padding-left: 1.1rem;
  font-size: 0.78rem;
  color: var(--text-muted);
}
.liste code {
  font-size: 0.75rem;
}
.befehl {
  display: flex;
  gap: 0.5rem;
  align-items: center;
  flex-wrap: wrap;
  margin: 0.25rem 0;
}
.befehl code {
  padding: 0.25rem 0.4rem;
  background: var(--bg-input);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  font-size: 0.78rem;
  user-select: all;
}
.hint-ok {
  color: var(--success);
  font-weight: 600;
}
.wert-fehler {
  color: var(--danger);
  font-weight: 600;
}
</style>
