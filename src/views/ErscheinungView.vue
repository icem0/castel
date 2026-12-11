<script setup lang="ts">
// Appearance page: accent colour, background colour and background gradient
// (device-local, see `src/stores/erscheinung.ts`) plus the synced light/dark
// base design. Every change applies immediately — App.vue mirrors the store
// onto the document root — and the readability check below is computed from
// the same tokens that are applied.

import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import AppIcon from '../components/AppIcon.vue'
import InfoHint from '../components/InfoHint.vue'
import { useErscheinungStore } from '../stores/erscheinung'
import { useSettingsStore, type Theme } from '../stores/settings'
import { useToastStore } from '../stores/toast'
import {
  AKZENT_VORSCHLAEGE,
  HINTERGRUND_VORSCHLAEGE,
  BASIS,
  berechneTokens,
  normalisiereHex,
  verlaufLesbarMachen,
} from '../domain/erscheinung'
import { effektiverTon } from '../theme'

const { t } = useI18n()
const store = useErscheinungStore()
const settings = useSettingsStore()
const toast = useToastStore()

const e = computed(() => store.erscheinung)
const basisTon = computed(() => effektiverTon(settings.settings.theme))
const tokens = computed(() => berechneTokens(e.value, basisTon.value))

const modi: Array<{ wert: Theme; icon: string }> = [
  { wert: 'dark', icon: 'mond' },
  { wert: 'light', icon: 'sonne' },
  { wert: 'auto', icon: 'geraet' },
]

async function modusSetzen(wert: Theme): Promise<void> {
  if (wert !== settings.settings.theme) await settings.setTheme(wert)
}

function farbeAusInput(ev: Event): string | null {
  return normalisiereHex((ev.target as HTMLInputElement).value)
}

function akzentSetzen(farbe: string | null): void {
  store.aendern({ akzent: farbe })
}
function hintergrundSetzen(farbe: string | null): void {
  store.aendern({ hintergrund: farbe })
}
function verlaufFarbeSetzen(farbe: string | null): void {
  if (farbe) store.aendern({ verlauf: { farbe } })
}
function winkelSetzen(ev: Event): void {
  const wert = Number((ev.target as HTMLInputElement).value)
  if (Number.isFinite(wert)) store.aendern({ verlauf: { winkel: wert } })
}

// Value shown in the native colour pickers when "default" is active.
const akzentAnzeige = computed(() => e.value.akzent ?? BASIS[basisTon.value].akzent)
const hintergrundAnzeige = computed(() => e.value.hintergrund ?? BASIS[basisTon.value].bg)

const verlaufProblem = computed(() =>
  tokens.value.pruefungen.some((p) => p.id === 'textVerlauf' && !p.ok),
)

function verlaufReparieren(): void {
  store.aendern({ verlauf: { farbe: verlaufLesbarMachen(e.value, basisTon.value) } })
}

function zuruecksetzen(): void {
  store.zuruecksetzen()
  toast.show({ text: t('view.erscheinung.zurueckgesetzt'), status: 'success' })
}

// Preview background: same gradient as the page, or the plain background.
const vorschauStil = computed(() => ({
  background: tokens.value.seitenHintergrund ?? 'var(--bg-app)',
}))
</script>

<template>
  <section class="view erscheinung">
    <header class="view-head">
      <h1>
        <span class="icon-tile lg"><AppIcon name="erscheinung" /></span>
        {{ t('view.erscheinung.h1') }}
      </h1>
      <InfoHint :text="t('view.erscheinung.be')" />
    </header>

    <div class="layout">
      <div class="controls">
        <div class="card">
          <h2>{{ t('view.erscheinung.modus') }}</h2>
          <div class="segmented" role="radiogroup" :aria-label="t('view.erscheinung.modus')">
            <button
              v-for="m in modi"
              :key="m.wert"
              type="button"
              role="radio"
              :aria-checked="settings.settings.theme === m.wert"
              :class="{ aktiv: settings.settings.theme === m.wert }"
              @click="modusSetzen(m.wert)"
            >
              <AppIcon :name="m.icon" />{{ t(`view.settings.themes.${m.wert}`) }}
            </button>
          </div>
          <p class="hint">{{ t('view.erscheinung.lokalHinweis') }}</p>
        </div>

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
              @change="
                store.aendern({ verlauf: { aktiv: ($event.target as HTMLInputElement).checked } })
              "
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
                  @click="store.aendern({ verlauf: { art } })"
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
