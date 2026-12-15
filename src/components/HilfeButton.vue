<script setup lang="ts">
// HilfeButton: the single, central help entry of the app. It sits in the top
// bar (next to the settings cog) and replaces the small per-page info badges.
// A click opens a panel with the explanation of the current route (see
// `src/domain/hilfe.ts`) plus any extra sections the page registered via
// `useSeitenHilfe`. The panel closes on Escape, on the backdrop, on the close
// button and on every route change.

import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink, useRoute } from 'vue-router'
import AppIcon from './AppIcon.vue'
import { hilfeSchluessel } from '../domain/hilfe'
import { zusatzHilfe } from '../composables/useSeitenHilfe'

const { t } = useI18n()
const route = useRoute()

const offen = ref(false)

const schluessel = computed(() => hilfeSchluessel(route.name))
const abschnitte = computed(() => zusatzHilfe.value)

function umschalten(): void {
  offen.value = !offen.value
}

function schliessen(): void {
  offen.value = false
}

function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape') schliessen()
}

watch(offen, (jetzt) => {
  if (jetzt) window.addEventListener('keydown', onKey)
  else window.removeEventListener('keydown', onKey)
})

watch(
  () => route.fullPath,
  () => schliessen(),
)

onBeforeUnmount(() => window.removeEventListener('keydown', onKey))
</script>

<template>
  <button
    type="button"
    class="hilfe-btn"
    :class="{ aktiv: offen }"
    :title="t('app.hilfe.button')"
    :aria-label="t('app.hilfe.button')"
    :aria-expanded="offen"
    aria-haspopup="dialog"
    data-test="hilfe-button"
    @click.stop="umschalten"
  >
    <AppIcon name="hilfe" />
    <span class="hilfe-label">{{ t('app.hilfe.button') }}</span>
  </button>

  <Teleport to="body">
    <div v-if="offen" class="hilfe-backdrop" @click="schliessen">
      <aside
        class="hilfe-panel"
        role="dialog"
        aria-modal="true"
        :aria-label="t('app.hilfe.titel')"
        data-test="hilfe-panel"
        @click.stop
      >
        <header class="hilfe-kopf">
          <h2><AppIcon name="hilfe" />{{ t('app.hilfe.titel') }}</h2>
          <button
            type="button"
            class="hilfe-zu"
            :title="t('app.hilfe.schliessen')"
            :aria-label="t('app.hilfe.schliessen')"
            @click="schliessen"
          >
            <AppIcon name="close" />
          </button>
        </header>

        <p v-if="schluessel" class="hilfe-text" data-test="hilfe-text">{{ t(schluessel) }}</p>
        <p v-else class="hilfe-text muted" data-test="hilfe-text">{{ t('app.hilfe.keinText') }}</p>

        <dl v-if="abschnitte.length > 0" class="hilfe-abschnitte">
          <div v-for="a in abschnitte" :key="a.titel">
            <dt>{{ a.titel }}</dt>
            <dd>{{ a.text }}</dd>
          </div>
        </dl>

        <footer class="hilfe-fuss">
          <RouterLink to="/info" class="btn" @click="schliessen">
            {{ t('app.hilfe.ersteSchritte') }}
          </RouterLink>
        </footer>
      </aside>
    </div>
  </Teleport>
</template>

<style scoped>
.hilfe-btn {
  --icon-trail: 0.4rem;
  --icon-size: 1.45rem;
  display: inline-flex;
  align-items: center;
  height: 38px;
  padding: 0 0.8rem 0 0.6rem;
  border-radius: 999px;
  border: 1.5px solid var(--accent-text);
  background: var(--accent-bg);
  color: var(--accent-text);
  font-weight: 600;
  font-size: 0.92rem;
  cursor: pointer;
  transition:
    background 0.15s,
    color 0.15s;
}
.hilfe-btn:hover,
.hilfe-btn.aktiv {
  background: var(--accent);
  color: var(--on-accent);
}

.hilfe-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1100;
  background: rgba(0, 0, 0, 0.35);
  display: flex;
  justify-content: flex-end;
}

.hilfe-panel {
  width: min(26rem, 100vw);
  height: 100%;
  overflow-y: auto;
  background: var(--bg-card);
  color: var(--text);
  border-left: 1px solid var(--border-strong);
  box-shadow: var(--shadow-pop);
  padding: 1.25rem 1.4rem;
  padding-top: max(1.25rem, env(safe-area-inset-top, 0px));
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

.hilfe-kopf {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}
.hilfe-kopf h2 {
  --icon-size: 1.4rem;
  --icon-trail: 0.5rem;
  margin: 0;
  display: flex;
  align-items: center;
  font-size: 1.2rem;
  color: var(--accent-text);
}
.hilfe-zu {
  --icon-trail: 0;
  --icon-size: 1.2rem;
  width: 40px;
  height: 40px;
  min-width: var(--touch-min);
  min-height: var(--touch-min);
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.hilfe-text {
  margin: 0;
  font-size: 1rem;
  line-height: 1.6;
  white-space: pre-line;
}
.hilfe-text.muted {
  color: var(--text-muted);
}

.hilfe-abschnitte {
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}
.hilfe-abschnitte dt {
  font-weight: 600;
  color: var(--text-strong);
}
.hilfe-abschnitte dd {
  margin: 0.15rem 0 0;
  color: var(--text-muted);
  line-height: 1.5;
}

.hilfe-fuss {
  margin-top: auto;
  padding-top: 0.5rem;
}

:root[data-layout='mobile'] .hilfe-label {
  display: none;
}
:root[data-layout='mobile'] .hilfe-btn {
  width: 44px;
  height: 44px;
  min-width: var(--touch-min);
  min-height: var(--touch-min);
  padding: 0;
  justify-content: center;
  --icon-trail: 0;
}
</style>
