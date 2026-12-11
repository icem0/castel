<script setup lang="ts">
// Admin page "Darstellung": the server-wide look for every user — accent
// colour, background colour, background gradient (global setting
// `erscheinung`, synced like every other global setting) plus banner logo,
// PDF logo and app icon (images on the server, see `services/branding`).
// Light/dark and language stay personal and live in the Account page.
//
// Colour edits go into a local draft that is applied to the page at once and
// saved debounced, so dragging a picker does not queue one sync op per step.

import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import AppIcon from '../components/AppIcon.vue'
import InfoHint from '../components/InfoHint.vue'
import { useSettingsStore } from '../stores/settings'
import { useToastStore } from '../stores/toast'
import {
  AKZENT_VORSCHLAEGE,
  ERSCHEINUNG_DEFAULTS,
  HINTERGRUND_VORSCHLAEGE,
  BASIS,
  berechneTokens,
  normalisiereHex,
  parseErscheinung,
  serialisiereErscheinung,
  verlaufLesbarMachen,
  type Erscheinung,
} from '../domain/erscheinung'
import { applyErscheinung, effektiverTon } from '../theme'
import {
  brandingBildEntfernen,
  brandingBildHochladen,
  brandingBildUrl,
  type BrandingArt,
  type BrandingVersionen,
} from '../services/branding/branding'
import { ApiError, getApiBaseUrl } from '../auth/api'
import { jwtLesen } from '../auth/session'
import { useSyncStore } from '../stores/sync'

const { t } = useI18n()
const settings = useSettingsStore()
const toast = useToastStore()

function kopie(x: Erscheinung): Erscheinung {
  return { ...x, verlauf: { ...x.verlauf } }
}

const entwurf = ref<Erscheinung>(kopie(settings.settings.erscheinung))
let speicherTimer: ReturnType<typeof setTimeout> | null = null

// Follow changes that arrive via sync while nothing is pending locally.
watch(
  () => settings.settings.erscheinung,
  (neu) => {
    if (!speicherTimer) entwurf.value = kopie(neu)
  },
)

const e = computed(() => entwurf.value)
const basisTon = computed(() => effektiverTon(settings.settings.theme))
const tokens = computed(() => berechneTokens(e.value, basisTon.value))

async function speichern(): Promise<void> {
  speicherTimer = null
  const wert = entwurf.value
  if (serialisiereErscheinung(wert) === serialisiereErscheinung(settings.settings.erscheinung)) {
    return
  }
  try {
    await settings.setErscheinung(kopie(wert))
  } catch {
    toast.show({ text: t('view.erscheinung.speicherFehler'), status: 'error' })
  }
}

function aendern(
  teil: Partial<Omit<Erscheinung, 'verlauf'>> & { verlauf?: Partial<Erscheinung['verlauf']> },
): void {
  const naechster = parseErscheinung(
    serialisiereErscheinung({
      ...entwurf.value,
      ...teil,
      verlauf: { ...entwurf.value.verlauf, ...(teil.verlauf ?? {}) },
    }),
  )
  entwurf.value = naechster
  applyErscheinung(naechster, settings.settings.theme)
  if (speicherTimer) clearTimeout(speicherTimer)
  speicherTimer = setTimeout(() => void speichern(), 400)
}

onBeforeUnmount(() => {
  if (speicherTimer) {
    clearTimeout(speicherTimer)
    void speichern()
  }
})

function farbeAusInput(ev: Event): string | null {
  return normalisiereHex((ev.target as HTMLInputElement).value)
}

function akzentSetzen(farbe: string | null): void {
  aendern({ akzent: farbe })
}
function hintergrundSetzen(farbe: string | null): void {
  aendern({ hintergrund: farbe })
}
function verlaufFarbeSetzen(farbe: string | null): void {
  if (farbe) aendern({ verlauf: { farbe } })
}
function winkelSetzen(ev: Event): void {
  const wert = Number((ev.target as HTMLInputElement).value)
  if (Number.isFinite(wert)) aendern({ verlauf: { winkel: wert } })
}

// Value shown in the native colour pickers when "default" is active.
const akzentAnzeige = computed(() => e.value.akzent ?? BASIS[basisTon.value].akzent)
const hintergrundAnzeige = computed(() => e.value.hintergrund ?? BASIS[basisTon.value].bg)

const verlaufProblem = computed(() =>
  tokens.value.pruefungen.some((p) => p.id === 'textVerlauf' && !p.ok),
)

function verlaufReparieren(): void {
  aendern({ verlauf: { farbe: verlaufLesbarMachen(e.value, basisTon.value) } })
}

function zuruecksetzen(): void {
  aendern(kopie(ERSCHEINUNG_DEFAULTS))
  toast.show({ text: t('view.erscheinung.zurueckgesetzt'), status: 'success' })
}

// Preview background: same gradient as the page, or the plain background.
const vorschauStil = computed(() => ({
  background: tokens.value.seitenHintergrund ?? 'var(--bg-app)',
}))

// --- Logos & app icon ------------------------------------------------------

type BildZiel = 'logoBanner' | 'logoPdf' | 'icon'

const bildZiele: Array<{ ziel: BildZiel; art: BrandingArt }> = [
  { ziel: 'logoBanner', art: 'logoBanner' },
  { ziel: 'logoPdf', art: 'logoPdf' },
  { ziel: 'icon', art: 'icon512' },
]

const bildBeschaeftigt = ref<BildZiel | null>(null)
// Versions the server just returned, shown until the next sync pull brings
// the same marker into the settings store.
const frischeVersionen = ref<BrandingVersionen | null>(null)
const sync = useSyncStore()

watch(
  () => settings.settings.brandingBilder,
  () => {
    frischeVersionen.value = null
  },
)

function nachBildAenderung(versionen: BrandingVersionen): void {
  frischeVersionen.value = versionen
  void sync.syncNow(getApiBaseUrl(), () => jwtLesen()).catch(() => undefined)
}

function bildVorschau(art: BrandingArt): string | null {
  const v = (frischeVersionen.value ?? settings.settings.brandingBilder)[art]
  return v ? brandingBildUrl(art, v) : null
}

function fehlerText(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 0) return t('view.erscheinung.bildOffline')
    return t('view.erscheinung.bildFehler', { grund: err.message })
  }
  if (err instanceof TypeError) return t('view.erscheinung.bildOffline')
  return t('view.erscheinung.bildUngueltig')
}

async function bildGewaehlt(ziel: BildZiel, ev: Event): Promise<void> {
  const input = ev.target as HTMLInputElement
  const datei = input.files?.[0]
  input.value = ''
  if (!datei) return
  bildBeschaeftigt.value = ziel
  try {
    nachBildAenderung(await brandingBildHochladen(ziel, datei))
    toast.show({ text: t('view.erscheinung.bildGespeichert'), status: 'success' })
  } catch (err) {
    toast.show({ text: fehlerText(err), status: 'error' })
  } finally {
    bildBeschaeftigt.value = null
  }
}

async function bildEntfernen(ziel: BildZiel): Promise<void> {
  bildBeschaeftigt.value = ziel
  try {
    nachBildAenderung(await brandingBildEntfernen(ziel))
    toast.show({ text: t('view.erscheinung.bildEntfernt'), status: 'success' })
  } catch (err) {
    toast.show({ text: fehlerText(err), status: 'error' })
  } finally {
    bildBeschaeftigt.value = null
  }
}
</script>

<template>
  <section class="view darstellung">
    <header class="view-head">
      <h1>
        <span class="icon-tile lg"><AppIcon name="erscheinung" /></span>
        {{ t('view.erscheinung.h1') }}
      </h1>
      <InfoHint :text="t('view.erscheinung.be')" />
    </header>

    <div class="layout">
      <div class="controls">
        <p class="hint server-hinweis">
          <AppIcon name="info" />{{ t('view.erscheinung.serverHinweis') }}
        </p>

        <div class="card">
          <h2>{{ t('view.erscheinung.akzent') }}</h2>
          <p class="hint">{{ t('view.erscheinung.akzentHint') }}</p>
          <div class="swatches" role="radiogroup" :aria-label="t('view.erscheinung.akzent')">
            <button
              type="button"
              class="swatch standard"
              role="radio"
              :aria-checked="e.akzent === null"
              :title="t('view.erscheinung.akzentStandard')"
              :aria-label="t('view.erscheinung.akzentStandard')"
              :style="{ '--swatch': BASIS[basisTon].akzent }"
              @click="akzentSetzen(null)"
            >
              <AppIcon v-if="e.akzent === null" name="check" />
            </button>
            <button
              v-for="farbe in AKZENT_VORSCHLAEGE"
              :key="farbe"
              type="button"
              class="swatch"
              role="radio"
              :aria-checked="e.akzent === farbe"
              :aria-label="t('view.erscheinung.farbeWaehlen', { farbe })"
              :title="farbe"
              :style="{ '--swatch': farbe }"
              @click="akzentSetzen(farbe)"
            >
              <AppIcon v-if="e.akzent === farbe" name="check" />
            </button>
            <label class="swatch eigene" :title="t('view.erscheinung.eigeneFarbe')">
              <input
                type="color"
                :value="akzentAnzeige"
                :aria-label="t('view.erscheinung.eigeneFarbe')"
                @input="akzentSetzen(farbeAusInput($event))"
              />
              <AppIcon name="plus" />
            </label>
          </div>
        </div>

        <div class="card">
          <h2>{{ t('view.erscheinung.hintergrund') }}</h2>
          <p class="hint">{{ t('view.erscheinung.hintergrundHint') }}</p>
          <div class="swatches" role="radiogroup" :aria-label="t('view.erscheinung.hintergrund')">
            <button
              type="button"
              class="swatch standard"
              role="radio"
              :aria-checked="e.hintergrund === null"
              :title="t('view.erscheinung.hintergrundStandard')"
              :aria-label="t('view.erscheinung.hintergrundStandard')"
              :style="{ '--swatch': BASIS[basisTon].bg }"
              @click="hintergrundSetzen(null)"
            >
              <AppIcon v-if="e.hintergrund === null" name="check" />
            </button>
            <button
              v-for="farbe in HINTERGRUND_VORSCHLAEGE"
              :key="farbe"
              type="button"
              class="swatch"
              role="radio"
              :aria-checked="e.hintergrund === farbe"
              :aria-label="t('view.erscheinung.farbeWaehlen', { farbe })"
              :title="farbe"
              :style="{ '--swatch': farbe }"
              @click="hintergrundSetzen(farbe)"
            >
              <AppIcon v-if="e.hintergrund === farbe" name="check" />
            </button>
            <label class="swatch eigene" :title="t('view.erscheinung.eigeneFarbe')">
              <input
                type="color"
                :value="hintergrundAnzeige"
                :aria-label="t('view.erscheinung.eigeneFarbe')"
                @input="hintergrundSetzen(farbeAusInput($event))"
              />
              <AppIcon name="plus" />
            </label>
          </div>
        </div>

        <div class="card">
          <h2>{{ t('view.erscheinung.verlauf') }}</h2>
          <label class="schalter">
            <input
              type="checkbox"
              role="switch"
              :checked="e.verlauf.aktiv"
              @change="aendern({ verlauf: { aktiv: ($event.target as HTMLInputElement).checked } })"
            />
            <span>{{ t('view.erscheinung.verlaufAn') }}</span>
          </label>

          <div v-if="e.verlauf.aktiv" class="verlauf-optionen">
            <div class="feld">
              <span class="feld-label">{{ t('view.erscheinung.verlaufFarbe') }}</span>
              <div class="swatches">
                <button
                  v-for="farbe in HINTERGRUND_VORSCHLAEGE"
                  :key="farbe"
                  type="button"
                  class="swatch"
                  :aria-pressed="e.verlauf.farbe === farbe"
                  :aria-label="t('view.erscheinung.farbeWaehlen', { farbe })"
                  :title="farbe"
                  :style="{ '--swatch': farbe }"
                  @click="verlaufFarbeSetzen(farbe)"
                >
                  <AppIcon v-if="e.verlauf.farbe === farbe" name="check" />
                </button>
                <label class="swatch eigene" :title="t('view.erscheinung.eigeneFarbe')">
                  <input
                    type="color"
                    :value="e.verlauf.farbe"
                    :aria-label="t('view.erscheinung.eigeneFarbe')"
                    @input="verlaufFarbeSetzen(farbeAusInput($event))"
                  />
                  <AppIcon name="plus" />
                </label>
              </div>
            </div>

            <div class="feld">
              <span class="feld-label">{{ t('view.erscheinung.verlaufArt') }}</span>
              <div class="segmented">
                <button
                  v-for="art in ['linear', 'radial'] as const"
                  :key="art"
                  type="button"
                  :class="{ aktiv: e.verlauf.art === art }"
                  :aria-pressed="e.verlauf.art === art"
                  @click="aendern({ verlauf: { art } })"
                >
                  {{ t(`view.erscheinung.arten.${art}`) }}
                </button>
              </div>
            </div>

            <label v-if="e.verlauf.art === 'linear'" class="feld">
              <span class="feld-label">
                {{ t('view.erscheinung.verlaufWinkel') }}
                <span class="winkel-wert">
                  <span
                    class="winkel-pfeil"
                    aria-hidden="true"
                    :style="{ transform: `rotate(${e.verlauf.winkel}deg)` }"
                    ><AppIcon name="pfeilHoch"
                  /></span>
                  {{ t('view.erscheinung.verlaufWinkelWert', { grad: e.verlauf.winkel }) }}
                </span>
              </span>
              <input
                type="range"
                min="0"
                max="359"
                step="5"
                :value="e.verlauf.winkel"
                @input="winkelSetzen"
              />
            </label>
          </div>
        </div>

        <div class="card">
          <h2>{{ t('view.erscheinung.bilder') }}</h2>
          <p class="hint">{{ t('view.erscheinung.bilderHint') }}</p>
          <ul class="bilder">
            <li v-for="b in bildZiele" :key="b.ziel" class="bild-zeile">
              <div class="bild-vorschau" :class="{ icon: b.ziel === 'icon' }">
                <img v-if="bildVorschau(b.art)" :src="bildVorschau(b.art)!" alt="" />
                <img v-else-if="b.ziel !== 'logoPdf'" src="/castel-logo.png" alt="" />
                <AppIcon v-else name="archiv" />
              </div>
              <div class="bild-text">
                <strong>{{ t(`view.erscheinung.bild.${b.ziel}`) }}</strong>
                <small>{{ t(`view.erscheinung.bild.${b.ziel}Hint`) }}</small>
                <small v-if="!bildVorschau(b.art)" class="bild-status">
                  {{
                    b.ziel === 'logoPdf'
                      ? t('view.erscheinung.keinBild')
                      : t('view.erscheinung.standardBild')
                  }}
                </small>
              </div>
              <div class="bild-aktionen">
                <label class="btn" :class="{ disabled: bildBeschaeftigt !== null }">
                  <AppIcon name="plus" />{{ t('view.erscheinung.bildWaehlen') }}
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    class="sr-only"
                    :disabled="bildBeschaeftigt !== null"
                    @change="bildGewaehlt(b.ziel, $event)"
                  />
                </label>
                <button
                  v-if="bildVorschau(b.art)"
                  type="button"
                  class="danger"
                  :disabled="bildBeschaeftigt !== null"
                  @click="bildEntfernen(b.ziel)"
                >
                  <AppIcon name="close" />{{ t('view.erscheinung.bildEntfernen') }}
                </button>
              </div>
            </li>
          </ul>
        </div>
      </div>

      <aside class="seitenleiste">
        <div class="card vorschau-card">
          <h2>{{ t('view.erscheinung.vorschau') }}</h2>
          <div class="vorschau" :style="vorschauStil">
            <div class="vorschau-karte">
              <span class="icon-tile"><AppIcon name="akkutausch" /></span>
              <div>
                <strong>{{ t('view.erscheinung.vorschauTitel') }}</strong>
                <small>{{ t('view.erscheinung.vorschauText') }}</small>
              </div>
            </div>
            <div class="vorschau-aktionen">
              <button type="button" class="primary" tabindex="-1">
                <AppIcon name="buchungen" />{{ t('view.erscheinung.vorschauButton') }}
              </button>
              <a href="#" tabindex="-1" @click.prevent>{{ t('view.erscheinung.vorschauLink') }}</a>
            </div>
          </div>
        </div>

        <div class="card">
          <h2>{{ t('view.erscheinung.kontrast') }}</h2>
          <ul class="pruefungen">
            <li v-for="p in tokens.pruefungen" :key="p.id" :class="{ schlecht: !p.ok }">
              <AppIcon
                :name="p.ok ? 'erfolg' : 'warnung'"
                :label="p.ok ? t('view.erscheinung.ok') : t('view.erscheinung.schlecht')"
              />
              <span class="pruefung-text">
                {{ t(`view.erscheinung.pruefung.${p.id}`) }}
                <small>{{
                  t('view.erscheinung.kontrastWert', { wert: p.wert, ziel: p.ziel })
                }}</small>
              </span>
            </li>
          </ul>
          <p v-if="tokens.akzentAngepasst" class="hint">
            {{ t('view.erscheinung.akzentAngepasst') }}
          </p>
          <button v-if="verlaufProblem" type="button" @click="verlaufReparieren">
            <AppIcon name="check" />{{ t('view.erscheinung.verlaufAnpassen') }}
          </button>
        </div>

        <button type="button" class="danger zuruecksetzen" @click="zuruecksetzen">
          <AppIcon name="backup" />{{ t('view.erscheinung.zuruecksetzen') }}
        </button>
      </aside>
    </div>
  </section>
</template>

<style scoped>
.server-hinweis {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin: 0 0 var(--space-3);
}
.bilder {
  list-style: none;
  margin: var(--space-3) 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.bild-zeile {
  display: grid;
  grid-template-columns: 4.5rem minmax(0, 1fr);
  gap: var(--space-2) var(--space-3);
  align-items: center;
}
.bild-vorschau {
  width: 4.5rem;
  height: 3rem;
  display: grid;
  place-items: center;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--bg-input);
  color: var(--text-muted);
  overflow: hidden;
}
.bild-vorschau.icon {
  width: 3rem;
  justify-self: center;
}
.bild-vorschau img {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
}
.bild-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.bild-text small {
  color: var(--text-muted);
}
.bild-status {
  font-style: italic;
}
.bild-aktionen {
  grid-column: 2;
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
.bild-aktionen .disabled {
  opacity: 0.6;
  pointer-events: none;
}
.view-head h1 {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}
.layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(16rem, 22rem);
  gap: var(--space-4);
  align-items: start;
}
.controls .card + .card {
  margin-top: var(--space-3);
}
.seitenleiste {
  position: sticky;
  top: 5rem;
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.seitenleiste .card + .card {
  margin-top: 0;
}
@media (max-width: 860px) {
  .layout {
    grid-template-columns: 1fr;
  }
  .seitenleiste {
    position: static;
  }
}

.segmented {
  display: inline-flex;
  flex-wrap: wrap;
  gap: var(--space-1);
  padding: var(--space-1);
  border-radius: var(--radius-sm);
  background: var(--bg-input);
  border: 1px solid var(--border);
}
.segmented button {
  border-color: transparent;
  background: transparent;
  color: var(--text-muted);
  min-height: 2.25rem;
  border-radius: calc(var(--radius-sm) - 2px);
}
.segmented button.aktiv {
  background: var(--bg-card);
  color: var(--text-strong);
  border-color: var(--border-strong);
  box-shadow: var(--shadow-card);
}
.segmented button.aktiv .app-icon {
  color: var(--accent-text);
}

.swatches {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.swatch {
  position: relative;
  width: 2.5rem;
  height: 2.5rem;
  min-height: 0;
  padding: 0;
  border-radius: var(--radius-sm);
  background: var(--swatch);
  border: 1px solid var(--border-strong);
  color: #fff;
  display: inline-grid;
  place-items: center;
  cursor: pointer;
  --icon-size: 1.1rem;
  --icon-stroke: 2.5;
}
.swatch[aria-checked='true'],
.swatch[aria-pressed='true'] {
  box-shadow:
    0 0 0 2px var(--bg-card),
    0 0 0 4px var(--accent);
}
.swatch .app-icon {
  filter: drop-shadow(0 0 1.5px rgba(0, 0, 0, 0.9));
}
.swatch.standard {
  background:
    linear-gradient(135deg, transparent 46%, var(--border-strong) 46% 54%, transparent 54%),
    var(--swatch);
}
.swatch.eigene {
  background: conic-gradient(#ef4444, #eab308, #22c55e, #0ea5e9, #6366f1, #d946ef, #ef4444);
}
.swatch.eigene input {
  position: absolute;
  inset: 0;
  opacity: 0;
  width: 100%;
  height: 100%;
  cursor: pointer;
}
@media (hover: hover) {
  button.swatch:hover:not(:disabled) {
    background: var(--swatch);
    border-color: var(--text-muted);
  }
  button.swatch.standard:hover:not(:disabled) {
    background:
      linear-gradient(135deg, transparent 46%, var(--border-strong) 46% 54%, transparent 54%),
      var(--swatch);
  }
}

.schalter {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  cursor: pointer;
  font-weight: 500;
  color: var(--text-strong);
}
.verlauf-optionen {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  margin-top: var(--space-4);
}
.feld {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.feld .segmented {
  align-self: flex-start;
}
.feld-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: var(--fs-sm);
  color: var(--text-muted);
}
.winkel-wert {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  color: var(--text-strong);
  font-variant-numeric: tabular-nums;
}
.winkel-pfeil {
  display: inline-grid;
  color: var(--accent-text);
  --icon-trail: 0;
}
input[type='range'] {
  width: 100%;
  accent-color: var(--accent);
}

.vorschau {
  border-radius: var(--radius);
  border: 1px solid var(--border);
  padding: var(--space-4);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  min-height: 11rem;
  justify-content: flex-end;
}
.vorschau-karte {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: var(--space-3);
  box-shadow: var(--shadow-card);
}
.vorschau-karte strong {
  display: block;
  color: var(--text-strong);
}
.vorschau-aktionen {
  display: flex;
  align-items: center;
  gap: var(--space-4);
}

.pruefungen {
  list-style: none;
  margin: 0 0 var(--space-3);
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.pruefungen li {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  --icon-trail: 0;
}
.pruefungen li .app-icon {
  color: var(--success);
  margin-top: 0.1rem;
}
.pruefungen li.schlecht .app-icon {
  color: var(--warning);
}
.pruefung-text small {
  display: block;
}
.zuruecksetzen {
  align-self: flex-start;
}
</style>
