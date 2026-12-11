<script setup lang="ts">
// UpdateMenu: der Update-Block im Versions-Panel (nur fuer Admins).
//
// Zeigt installierte und neueste Version (GET /api/update/check) und
// installiert ein Update per Klick, wenn der Update-Dienst (`updater` in
// docker-compose.yml) laeuft. Die API selbst fasst Docker nicht an: sie legt
// nur eine Anforderung ab, der Updater fuehrt sie aus (siehe
// server/src/admin/update-runner.ts). Ohne Updater gibt es den fertigen
// Befehl zum Kopieren.
//
// Waehrend des Updates startet die API neu: Fehler beim Status-Abruf sind
// dann normal, das Polling laeuft weiter. Nach Erfolg laedt die Seite neu,
// damit die neue PWA-Version aktiv wird.
//
// Offene PRs werden extra gelistet: deren Aenderungen sind noch nicht in main
// und damit noch kein installierbares Update.
//
// Der Pruef-Button bleibt IMMER sichtbar und ein Fehler wird IMMER angezeigt
// (Regression "Klick auf Pruefen passiert nichts"). Click-Handler stoppen die
// Propagation, sonst schliesst das Panel (onDocumentClick -> closeVersion).

import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  UPDATE_BEFEHL,
  fetchUpdaterStatus,
  rollbackUpdate,
  startUpdate,
  type UpdateCheck,
  type UpdaterStatus,
} from '../services/admin/update-check'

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

const POLL_MS = 3000
const POLL_MAX_MS = 10 * 60_000

const kopiert = ref(false)
const updater = ref<UpdaterStatus | null>(null)
const bestaetigen = ref(false)
const rueckBestaetigen = ref(false)
const startFehler = ref<string | null>(null)
const eigenerLauf = ref<string | null>(null)
const neustartPause = ref(false)
let pollTimer: ReturnType<typeof setTimeout> | null = null
let pollSeit = 0

const lauf = computed(() => updater.value?.state ?? null)
const laeuft = computed(() => lauf.value?.phase === 'requested' || lauf.value?.phase === 'running')
const fertigEigen = computed(
  () => lauf.value?.phase === 'done' && !!eigenerLauf.value && lauf.value.id === eigenerLauf.value,
)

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

async function statusLaden(): Promise<void> {
  try {
    updater.value = await fetchUpdaterStatus()
    neustartPause.value = false
  } catch {
    // The API restarts during an update - keep the last known state.
    if (eigenerLauf.value) neustartPause.value = true
  }
}

function stopPoll(): void {
  if (pollTimer !== null) clearTimeout(pollTimer)
  pollTimer = null
}

function poll(): void {
  stopPoll()
  pollTimer = setTimeout(() => {
    void statusLaden().then(() => {
      if (fertigEigen.value) {
        setTimeout(() => window.location.reload(), 2000)
        return
      }
      if ((laeuft.value || neustartPause.value) && Date.now() - pollSeit < POLL_MAX_MS) poll()
    })
  }, POLL_MS)
}

/** The last run stopped at the pre-update backup: offer a run without it. */
const sicherungFehlgeschlagen = computed(
  () => lauf.value?.phase === 'failed' && lauf.value.step === 'backup',
)
const rueckkehrMoeglich = computed(
  () => !!updater.value?.online && !laeuft.value && lauf.value?.previousAvailable === true,
)

async function rueckkehrStarten(): Promise<void> {
  rueckBestaetigen.value = false
  startFehler.value = null
  try {
    const res = await rollbackUpdate()
    eigenerLauf.value = res.id
    pollSeit = Date.now()
    await statusLaden()
    poll()
  } catch (e) {
    startFehler.value = e instanceof Error ? e.message : String(e)
  }
}

async function updateStarten(ohneSicherung = false): Promise<void> {
  bestaetigen.value = false
  startFehler.value = null
  try {
    const res = await startUpdate({ ohneSicherung })
    eigenerLauf.value = res.id
    pollSeit = Date.now()
    await statusLaden()
    poll()
  } catch (e) {
    startFehler.value = e instanceof Error ? e.message : String(e)
  }
}

function schrittText(step: string | null): string {
  switch (step) {
    case 'backup':
      return t('view.update.schritt.backup')
    case 'sichern':
      return t('view.update.schritt.sichern')
    case 'rollback':
      return t('view.update.schritt.rollback')
    case 'pruefen':
      return t('view.update.schritt.pruefen')
    case 'pull':
      return t('view.update.schritt.pull')
    case 'neustart':
      return t('view.update.schritt.neustart')
    case 'health':
      return t('view.update.schritt.health')
    default:
      return t('view.update.schritt.wartet')
  }
}

onMounted(() => {
  void statusLaden().then(() => {
    // A run started elsewhere (other tab, other admin) is followed as well.
    if (laeuft.value) {
      pollSeit = Date.now()
      poll()
    }
  })
})
watch(
  () => props.check,
  () => void statusLaden(),
)
onBeforeUnmount(stopPoll)
</script>

<template>
  <div class="update-block">
    <h3>{{ t('view.update.h1') }}</h3>

    <!-- Fehler immer anzeigen - auch wenn kein Ergebnis vorliegt. -->
    <p v-if="props.checkFehler" class="wert-fehler" data-test="update-fehler">
      {{ t('view.update.fehlgeschlagen', { error: props.checkFehler }) }}
    </p>

    <!-- Laufendes oder letztes Update -->
    <div v-if="laeuft || neustartPause" class="lauf" data-test="update-laeuft" aria-live="polite">
      <p class="hint hint-ok">
        {{ t('view.update.laeuft') }}
        {{
          neustartPause ? t('view.update.schritt.neustartPause') : schrittText(lauf?.step ?? null)
        }}
      </p>
    </div>
    <p v-else-if="fertigEigen" class="hint hint-ok" data-test="update-fertig">
      {{ lauf?.aktion === 'rollback' ? t('view.update.rueckkehrFertig') : t('view.update.fertig') }}
    </p>
    <div v-else-if="lauf?.phase === 'failed'" class="lauf" data-test="update-fehlgeschlagen">
      <p class="wert-fehler">{{ t('view.update.lauffehler', { grund: lauf.message ?? '?' }) }}</p>
      <p v-if="lauf.rolledBack" class="hint hint-ok" data-test="update-zurueckgerollt">
        {{ t('view.update.zurueckgerollt') }}
      </p>
      <div v-if="sicherungFehlgeschlagen && updater?.online" class="actions">
        <button type="button" data-test="update-ohne-sicherung" @click.stop="updateStarten(true)">
          {{ t('view.update.ohneSicherung') }}
        </button>
      </div>
      <details v-if="lauf.log">
        <summary>{{ t('view.update.log') }}</summary>
        <pre>{{ lauf.log }}</pre>
      </details>
    </div>
    <p v-if="startFehler" class="wert-fehler" data-test="update-start-fehler">{{ startFehler }}</p>
    <p v-if="lauf?.backup && !laeuft" class="hint" data-test="update-backup">
      {{ t('view.update.backupHinweis', { datei: lauf.backup }) }}
    </p>

    <!-- Back to the previous version (kept by the updater). -->
    <div v-if="rueckkehrMoeglich && !rueckBestaetigen" class="actions">
      <button type="button" data-test="update-rueckkehr" @click.stop="rueckBestaetigen = true">
        {{ t('view.update.rueckkehr') }}
      </button>
    </div>
    <div
      v-if="rueckBestaetigen"
      class="confirm"
      role="alertdialog"
      data-test="update-rueckkehr-dialog"
    >
      <p>
        <strong>{{ t('view.update.rueckkehrFrage') }}</strong>
      </p>
      <p class="hint">{{ t('view.update.rueckkehrDetail') }}</p>
      <div class="actions">
        <button
          type="button"
          class="primary"
          data-test="update-rueckkehr-bestaetigen"
          @click.stop="rueckkehrStarten"
        >
          {{ t('view.update.rueckkehrJa') }}
        </button>
        <button type="button" @click.stop="rueckBestaetigen = false">
          {{ t('view.common.abbrechen') }}
        </button>
      </div>
    </div>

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
        <template v-else-if="updater?.online">
          <div v-if="!laeuft && !bestaetigen" class="actions">
            <button
              type="button"
              class="primary"
              data-test="update-start"
              @click.stop="bestaetigen = true"
            >
              {{ t('view.update.jetzt') }}
            </button>
          </div>
          <div v-if="bestaetigen" class="confirm" role="alertdialog" data-test="update-dialog">
            <p>
              <strong>{{ t('view.update.frage', { latest: kurz(props.check.latest) }) }}</strong>
            </p>
            <p class="hint">{{ t('view.update.frageDetail') }}</p>
            <div class="actions">
              <button
                type="button"
                class="primary"
                data-test="update-bestaetigen"
                @click.stop="updateStarten()"
              >
                {{ t('view.update.jaInstallieren') }}
              </button>
              <button type="button" @click.stop="bestaetigen = false">
                {{ t('view.common.abbrechen') }}
              </button>
            </div>
          </div>
        </template>
        <template v-else>
          <p class="hint" data-test="update-manuell">{{ t('view.update.befehlText') }}</p>
          <div class="befehl" data-test="update-befehl">
            <code>{{ UPDATE_BEFEHL }}</code>
            <button type="button" data-test="update-kopieren" @click.stop="befehlKopieren">
              {{ kopiert ? t('view.update.kopiert') : t('view.update.kopieren') }}
            </button>
          </div>
          <p class="hint" data-test="update-updater-offline">
            {{ t('view.update.updaterOffline') }}
          </p>
        </template>
      </template>
      <p v-else-if="props.check.updateAvailable === false" class="hint hint-ok">
        {{ t('view.update.aktuellVersion') }}
      </p>

      <template v-if="props.check.pendingPrs && props.check.pendingPrs.length > 0">
        <p class="hint" data-test="update-offene-prs">{{ t('view.update.offenePrs') }}</p>
        <ul class="liste">
          <li v-for="pr in props.check.pendingPrs" :key="pr.number">
            <a :href="pr.url" target="_blank" rel="noopener noreferrer" @click.stop>
              #{{ pr.number }}
            </a>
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
.confirm {
  margin-top: 0.5rem;
  padding: 0.75rem;
  background: var(--bg-input);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}
.confirm p {
  margin: 0 0 0.5rem;
  font-size: 0.85rem;
}
.lauf pre {
  max-height: 12rem;
  overflow: auto;
  font-size: 0.7rem;
  white-space: pre-wrap;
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
