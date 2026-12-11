<script setup lang="ts">
// Rejected outbox ops ("quarantine") with a plain-language reason and the
// two actions that make sense for the server's answer: send again, or
// drop the local change (for a booking: delete it locally, so the stock
// matches the server again). See src/domain/sync-ablehnung.ts.
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { erklaereAblehnung } from '../domain/sync-ablehnung'
import { discardQuarantine, releaseQuarantine, type QuarantinedItem } from '../services/sync/worker'
import { useToastStore } from '../stores/toast'

const props = defineProps<{ items: QuarantinedItem[] }>()

const { t } = useI18n()
const toast = useToastStore()
const busy = ref<string | null>(null)

const zeilen = computed(() => props.items.map((q) => ({ q, a: erklaereAblehnung(q) })))

async function erneut(outboxId: string): Promise<void> {
  if (busy.value) return
  busy.value = outboxId
  try {
    await releaseQuarantine(outboxId)
    toast.show({ text: t('app.sync.freigegeben'), status: 'success' })
  } finally {
    busy.value = null
  }
}

async function verwerfen(outboxId: string, frageKey: string): Promise<void> {
  if (busy.value) return
  if (!confirm(t(frageKey))) return
  busy.value = outboxId
  try {
    await discardQuarantine(outboxId)
    toast.show({ text: t('app.sync.verworfen'), status: 'info' })
  } finally {
    busy.value = null
  }
}
</script>

<template>
  <div v-if="items.length > 0" class="sync-quarantine-block" data-test="sync-quarantaene">
    <strong>{{ t('app.sync.quarantineTitel') }}</strong>
    <p>{{ t('app.sync.quarantineHinweis') }}</p>
    <ul class="liste">
      <li v-for="{ q, a } in zeilen" :key="q.outboxId" :data-test="`ablehnung-${a.code}`">
        <div class="text">{{ t(`app.sync.ablehnung.text.${a.textKey}`, a.werte) }}</div>
        <details v-if="a.detail" class="detail">
          <summary>{{ t('app.sync.ablehnung.details') }}</summary>
          <code class="mono">{{ q.entity }}/{{ q.op }} · {{ q.payloadId.slice(0, 8) }}</code>
          <div class="mono">{{ a.detail }}</div>
        </details>
        <div class="sync-quarantine-actions">
          <button
            type="button"
            data-test="ablehnung-erneut"
            :disabled="busy === q.outboxId"
            @click="erneut(q.outboxId)"
          >
            {{ t(`app.sync.ablehnung.aktion.${a.erneutKey}`) }}
          </button>
          <button
            type="button"
            class="danger"
            data-test="ablehnung-verwerfen"
            :disabled="busy === q.outboxId"
            @click="
              verwerfen(
                q.outboxId,
                a.verwerfenKey === 'buchungVerwerfen'
                  ? 'app.sync.ablehnung.buchungVerwerfenFrage'
                  : 'app.sync.verwerfenFrage',
              )
            "
          >
            {{ t(`app.sync.ablehnung.aktion.${a.verwerfenKey}`) }}
          </button>
        </div>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.sync-quarantine-block {
  margin-top: 0.6rem;
  padding: 0.55rem 0.65rem;
  background: color-mix(in srgb, var(--warning) 10%, transparent);
  border-left: 3px solid var(--warning);
  border-radius: var(--radius-sm);
  font-size: 0.85rem;
}
.sync-quarantine-block > strong {
  display: block;
  margin-bottom: 0.2rem;
}
.sync-quarantine-block > p {
  margin: 0 0 0.45rem;
  color: var(--text-muted);
  font-size: 0.78rem;
}
.liste {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 0.6rem;
}
.text {
  line-height: 1.4;
}
.detail {
  margin-top: 0.25rem;
  font-size: 0.75rem;
  color: var(--text-muted);
}
.detail .mono {
  font-family: var(--mono);
  word-break: break-word;
}
.sync-quarantine-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
  margin-top: 0.35rem;
}
.sync-quarantine-actions button {
  min-height: 2.25rem;
  padding: 0.25rem 0.65rem;
  font-size: 0.8rem;
  background: var(--bg-input);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  cursor: pointer;
  font-family: inherit;
}
.sync-quarantine-actions button.danger {
  border-color: color-mix(in srgb, var(--danger) 60%, transparent);
  color: var(--danger);
}
</style>
