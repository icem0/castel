<script setup lang="ts">
// Warns when changes have been waiting in the outbox for too long
// (see `src/domain/outbox-alter.ts`). Shown on every protected page above
// the header; links to the device page where the user can sync or check.

import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'
import AppIcon from './AppIcon.vue'
import { getDb } from '../db/database'
import { useSyncStore } from '../stores/sync'
import {
  aeltesterOffenerEintrag,
  OUTBOX_WARN_STUNDEN,
  outboxZuAlt,
  stundenSeit,
} from '../domain/outbox-alter'

const PRUEF_INTERVALL_MS = 60_000

const { t } = useI18n()
const sync = useSyncStore()

const aeltester = ref<string | null>(null)
const jetzt = ref(new Date())
let timer: ReturnType<typeof setInterval> | null = null

async function pruefen(): Promise<void> {
  jetzt.value = new Date()
  try {
    aeltester.value = aeltesterOffenerEintrag(await getDb().outbox.toArray())
  } catch {
    aeltester.value = null
  }
}

const sichtbar = computed(() => outboxZuAlt(aeltester.value, jetzt.value, OUTBOX_WARN_STUNDEN))
const stunden = computed(() => stundenSeit(aeltester.value, jetzt.value) ?? 0)
const anzeige = computed(() =>
  stunden.value >= 48
    ? t('app.outboxAlter.tage', { anzahl: Math.floor(stunden.value / 24) })
    : t('app.outboxAlter.stunden', { anzahl: stunden.value }),
)

onMounted(() => {
  void pruefen()
  timer = setInterval(() => void pruefen(), PRUEF_INTERVALL_MS)
})
onBeforeUnmount(() => {
  if (timer) clearInterval(timer)
})
// A finished sync run changes the outbox; re-check right away.
watch(
  () => [sync.status.pending, sync.status.lastSyncAt],
  () => void pruefen(),
)
</script>

<template>
  <div v-if="sichtbar" class="outbox-alter-banner" role="alert">
    <AppIcon name="warnung" />
    <span>{{ t('app.outboxAlter.text', { seit: anzeige }) }}</span>
    <RouterLink :to="{ name: 'einstellungen-geraet' }">{{ t('app.outboxAlter.link') }}</RouterLink>
  </div>
</template>

<style scoped>
.outbox-alter-banner {
  display: flex;
  gap: var(--space-2, 0.5rem);
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  padding: 0.45rem 1rem;
  font-size: var(--fs-sm, 0.85rem);
  color: var(--text-strong);
  background: color-mix(in srgb, var(--warning) 18%, transparent);
  border-bottom: 1px solid color-mix(in srgb, var(--warning) 55%, transparent);
}
.outbox-alter-banner a {
  color: var(--accent-text);
  font-weight: 600;
}
</style>
