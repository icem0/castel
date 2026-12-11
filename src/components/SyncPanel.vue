<script setup lang="ts">
// Sync status panel (opened from the header indicator or the error banner):
// counts, last failure with diagnostics, quarantined items, manual sync.
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useSyncStore } from '../stores/sync'
import { getApiBaseUrl } from '../auth/api'
import { zaehleAbweichungen } from '../services/sync/worker'
import { useSyncAnzeige } from '../composables/useSyncAnzeige'
import { copyToClipboard } from '../services/clipboard'
import { version } from '../version'
import AppIcon from './AppIcon.vue'
import SyncDiagnostics from './SyncDiagnostics.vue'
import SyncQuarantaene from './SyncQuarantaene.vue'

const props = defineProps<{ online: boolean }>()
const emit = defineEmits<{ schliessen: [] }>()

const { t } = useI18n()
const sync = useSyncStore()
const {
  syncFehlerDetail,
  syncZustand,
  syncZustandLabel,
  lastErrorMitVersion,
  serverVermutlichGeleert,
} = useSyncAnzeige(() => props.online)

const syncDetail = ref<'none' | 'fetching' | 'ready' | 'error'>('none')
const copyErrorStatus = ref<'idle' | 'ok' | 'fehler'>('idle')
let copyErrorResetTimer: ReturnType<typeof setTimeout> | null = null

async function ladeSyncDetail(): Promise<void> {
  syncDetail.value = 'fetching'
  try {
    await sync.refresh(getApiBaseUrl(), () => localStorage.getItem('castel.auth.jwt'))
    syncDetail.value = 'ready'
  } catch {
    syncDetail.value = 'error'
  }
}

async function manuellSync(): Promise<void> {
  await sync.syncNow(getApiBaseUrl(), () => localStorage.getItem('castel.auth.jwt'))
  await ladeSyncDetail()
}

onMounted(() => {
  void ladeSyncDetail()
})

function buildErrorText(): string {
  const st = sync.status
  const f = st.lastFailure
  const parts: string[] = []
  if (syncFehlerDetail.value) parts.push(`Letzter Fehler: ${syncFehlerDetail.value}`)
  if (st.lastErrorAt) parts.push(`Fehlerzeit: ${st.lastErrorAt}`)
  if (st.lastStep) parts.push(`Letzter Schritt: ${st.lastStep} (${st.lastStepAt ?? '—'})`)
  if (st.localCounts || st.serverCounts) {
    parts.push(`Lokal: ${JSON.stringify(st.localCounts)}`)
    parts.push(`Server: ${JSON.stringify(st.serverCounts)}`)
  }
  if (f) {
    parts.push(`Diagnose: ${f.message}`)
    if (f.source) parts.push(`Schritt: ${f.source}`)
    if (f.status !== null) parts.push(`HTTP: ${f.status}`)
    if (f.code) parts.push(`Code: ${f.code}`)
    if (f.rejectedItems > 0) parts.push(`Abgelehnt: ${f.rejectedItems}`)
    for (const e of f.sampleErrors) {
      parts.push(`Server-Fehler: ${e.code}: ${e.message} (id ${e.id})`)
      if (typeof e.currentBestand === 'number') {
        parts.push(`Aktueller Bestand: ${e.currentBestand}`)
      }
      if (e.stack) parts.push(`Stack: ${e.stack}`)
      if (e.payload !== undefined) parts.push(`Payload: ${JSON.stringify(e.payload)}`)
    }
    if (f.divergence) {
      parts.push(`Divergenz-Läufe: ${f.divergence.streak}`)
      for (const t of f.divergence.tables) {
        parts.push(`Tabelle ${t.table}: lokal ${t.local}, Server ${t.server}`)
      }
      if (f.divergence.localOnlyTotal > 0) {
        parts.push(`Lokal vorhanden, auf dem Server unbekannt: ${f.divergence.localOnlyTotal}`)
        for (const r of f.divergence.localOnly) {
          parts.push(`  ${r.entity} ${r.id} — ${r.label}`)
        }
      }
    }
  }
  const d = st.diagnostics
  if (d) {
    parts.push(`Fehleranalyse (${d.at}):`)
    for (const finding of d.findings) parts.push(`  [${finding.level}] ${finding.text}`)
    for (const t of d.tables) {
      parts.push(`  Tabelle ${t.table}: lokal ${t.local}, Server ${t.server ?? '–'}`)
    }
    if (d.pendingTotal > 0) {
      parts.push(`  Ausstehende Ops: ${d.pendingTotal}`)
      for (const p of d.pendingItems) {
        parts.push(
          `    ${p.entity}/${p.op} ${p.label || p.payloadId} (Versuch ${p.attempts})` +
            (p.lastError ? ` → ${p.lastError}` : ''),
        )
      }
    }
    if (d.missingBookingsTotal > 0) {
      parts.push(`  Buchungen ohne Server-Daten: ${d.missingBookingsTotal}`)
      for (const b of d.missingBookings) parts.push(`    ${b.id} ${b.label} ${b.reason ?? ''}`)
    }
    if (d.localOnlyTotal > 0) {
      parts.push(`  Nur lokal vorhanden: ${d.localOnlyTotal}`)
      for (const r of d.localOnly) parts.push(`    ${r.entity} ${r.id} — ${r.label}`)
    }
  }
  return parts.join('\n') + `\n\nVersion: v${version}`
}

async function copyError(): Promise<void> {
  try {
    const text = buildErrorText()
    await copyToClipboard(text)
    copyErrorStatus.value = 'ok'
  } catch {
    copyErrorStatus.value = 'fehler'
  } finally {
    if (copyErrorResetTimer !== null) clearTimeout(copyErrorResetTimer)
    copyErrorResetTimer = setTimeout(() => {
      copyErrorStatus.value = 'idle'
    }, 2000)
  }
}

function formatIso(iso: string | null): string {
  if (!iso) return '–'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '–'
  return d.toLocaleString()
}

function sourceLabel(source: string): string {
  switch (source) {
    case 'push':
      return 'Push (Outbox → Server)'
    case 'snapshot':
      return 'Pull (Snapshot laden)'
    case 'status':
      return 'Status (Server-Counts)'
    case 'network':
      return 'Netzwerk'
    default:
      return source
  }
}

function hasStuckItems(
  failure:
    | {
        stuckItems: Array<unknown>
      }
    | null
    | undefined,
): boolean {
  return !!failure && failure.stuckItems.length > 0
}

/**
 * Formatiert ein Diagnose-Payload für die `<pre>`-Anzeige. Große Objekte
 * kürzen wir, damit der Diagnose-Block nicht ausufert.
 */
function formatPayload(p: unknown): string {
  try {
    const s = JSON.stringify(p, null, 2)
    if (s.length > 4000) return s.slice(0, 4000) + '\n… (gekürzt)'
    return s
  } catch {
    return String(p)
  }
}

function formatRelativ(iso: string | null): string {
  if (!iso) return 'nie'
  const ms = Date.now() - new Date(iso).getTime()
  if (ms < 0) return 'gerade eben'
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s her`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min her`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} h her`
  const t = Math.floor(h / 24)
  return `${t} d her`
}
</script>

<template>
  <div class="sync-panel" role="dialog" aria-label="DB-Sync-Status">
    <header class="sync-panel-header">
      <h2>
        <span class="sync-dot" :class="`state-${syncZustand}`" aria-hidden="true"></span>
        DB-Sync
      </h2>
      <span class="sync-panel-state" :class="`state-${syncZustand}`">{{ syncZustandLabel }}</span>
    </header>

    <dl class="meta">
      <div>
        <dt>Letzter Sync</dt>
        <dd>
          {{ formatIso(sync.status.lastSyncAt) }}
          <span class="relativ">({{ formatRelativ(sync.status.lastSyncAt) }})</span>
        </dd>
      </div>
      <div>
        <dt>Server-Zeit</dt>
        <dd>{{ formatIso(sync.status.serverTime) }}</dd>
      </div>
      <div>
        <dt>Ausstehende Ops</dt>
        <dd>
          <span :class="sync.status.pending > 0 ? 'wert-warn' : 'wert-ok'">
            {{ sync.status.pending }}
          </span>
        </dd>
      </div>
      <div>
        <dt>{{ t('app.sync.ungeloest') }}</dt>
        <dd>
          <span :class="sync.status.unresolved > 0 ? 'wert-warn' : 'wert-ok'">
            {{ sync.status.unresolved }}
          </span>
        </dd>
      </div>
      <div v-if="sync.status.quarantined > 0">
        <dt>{{ t('app.sync.quarantineTitel') }}</dt>
        <dd class="wert-warn">{{ sync.status.quarantined }}</dd>
      </div>
      <div v-if="lastErrorMitVersion" class="flex items-center gap-2">
        <dt>Letzter Fehler</dt>
        <dd class="wert-fehler">{{ lastErrorMitVersion }}</dd>
        <button
          type="button"
          class="sync-diag-copy"
          :title="copyErrorStatus === 'ok' ? 'Kopiert' : 'Fehler in die Zwischenablage kopieren'"
          :aria-label="
            copyErrorStatus === 'ok' ? 'Kopiert' : 'Sync-Fehler in die Zwischenablage kopieren'
          "
          @click="copyError"
        >
          <AppIcon
            :name="
              copyErrorStatus === 'idle' ? 'copy' : copyErrorStatus === 'ok' ? 'check' : 'fehler'
            "
          />
        </button>
      </div>
    </dl>

    <div v-if="sync.status.lastFailure" class="sync-diag-block wert-fehler" role="alert">
      <strong>Diagnose</strong>
      <div class="flex items-center gap-2">
        <p v-if="sync.status.lastFailure.message" class="sync-diag-message">
          {{ sync.status.lastFailure.message }}
        </p>
        <button
          type="button"
          class="sync-diag-copy"
          :title="copyErrorStatus === 'ok' ? 'Kopiert' : 'Diagnose in die Zwischenablage kopieren'"
          :aria-label="
            copyErrorStatus === 'ok' ? 'Kopiert' : 'Sync-Diagnose in die Zwischenablage kopieren'
          "
          @click="copyError"
        >
          <AppIcon
            :name="
              copyErrorStatus === 'idle' ? 'copy' : copyErrorStatus === 'ok' ? 'check' : 'fehler'
            "
          />
        </button>
      </div>
      <dl class="sync-diag">
        <template v-if="sync.status.lastFailure.source">
          <dt>Schritt</dt>
          <dd>{{ sourceLabel(sync.status.lastFailure.source) }}</dd>
        </template>
        <template v-if="sync.status.lastFailure.status !== null">
          <dt>HTTP</dt>
          <dd>{{ sync.status.lastFailure.status }}</dd>
        </template>
        <template v-if="sync.status.lastFailure.code">
          <dt>Code</dt>
          <dd>{{ sync.status.lastFailure.code }}</dd>
        </template>
        <template v-if="sync.status.lastFailure.retryAfterMs">
          <dt>Retry-After</dt>
          <dd>{{ Math.round(sync.status.lastFailure.retryAfterMs / 1000) }}s</dd>
        </template>
        <template v-if="sync.status.lastFailure.rejectedItems > 0">
          <dt>Abgelehnt</dt>
          <dd>
            {{ sync.status.lastFailure.rejectedItems }} von
            {{ sync.status.pending + sync.status.lastFailure.rejectedItems }}
          </dd>
        </template>
        <template v-if="sync.status.nextRetryAt">
          <dt>Nächster Versuch</dt>
          <dd>{{ formatIso(sync.status.nextRetryAt) }}</dd>
        </template>
      </dl>
      <details v-if="hasStuckItems(sync.status.lastFailure)" class="sync-diag-details">
        <summary>
          Hängende Items ({{ sync.status.lastFailure!.stuckItems.length }} angezeigt)
        </summary>
        <ul class="sync-diag-list">
          <li v-for="it in sync.status.lastFailure!.stuckItems" :key="it.outboxId">
            <code class="mono">{{ it.entity }}/{{ it.op }}</code>
            <span class="muted"> {{ it.payloadId.slice(0, 8) }}… </span>
            <span class="wert-warn"> Versuch {{ it.attempts }}: {{ it.lastError }} </span>
          </li>
        </ul>
      </details>
      <details
        v-if="sync.status.lastFailure && sync.status.lastFailure.sampleErrors.length > 0"
        class="sync-diag-details"
      >
        <summary>Server-Antwort (Beispiele, max. 3)</summary>
        <ul class="sync-diag-list">
          <li v-for="(e, idx) in sync.status.lastFailure.sampleErrors" :key="idx">
            <code class="mono">{{ e.code }}</code>
            <span>{{ e.message }}</span>
            <span class="muted"> {{ e.id.slice(0, 8) }}… </span>
            <template v-if="e.code === 'INTERNAL'">
              <details v-if="e.stack" class="sync-diag-sub">
                <summary>Stack</summary>
                <pre class="mono sync-diag-pre">{{ e.stack }}</pre>
              </details>
              <details v-if="e.payload !== undefined" class="sync-diag-sub">
                <summary>Payload (eingegangen)</summary>
                <pre class="mono sync-diag-pre">{{ formatPayload(e.payload) }}</pre>
              </details>
            </template>
            <template v-else-if="typeof e.currentBestand === 'number'">
              <span class="wert-warn"> aktueller Bestand: {{ e.currentBestand }} </span>
            </template>
          </li>
        </ul>
      </details>
      <details v-if="sync.status.lastFailure.divergence" class="sync-diag-details" open>
        <summary>Divergenz-Details (Lauf {{ sync.status.lastFailure.divergence.streak }})</summary>
        <ul class="sync-diag-list">
          <li v-for="tbl in sync.status.lastFailure.divergence.tables" :key="tbl.table">
            <code class="mono">{{ tbl.table }}</code>
            <span> lokal {{ tbl.local }} · Server {{ tbl.server }} </span>
          </li>
        </ul>
        <template v-if="sync.status.lastFailure.divergence.localOnlyTotal > 0">
          <p class="wert-warn">
            {{ sync.status.lastFailure.divergence.localOnlyTotal }} Datensätze existieren lokal,
            sind dem Server aber unbekannt (nie gepusht oder dort gelöscht):
          </p>
          <ul class="sync-diag-list">
            <li
              v-for="r in sync.status.lastFailure.divergence.localOnly"
              :key="`${r.entity}:${r.id}`"
            >
              <code class="mono">{{ r.entity }}</code>
              <span>{{ r.label }}</span>
              <span class="muted mono"> {{ r.id.slice(0, 8) }}… </span>
            </li>
          </ul>
          <p class="hint">
            Diese Zeilen haben keinen Outbox-Eintrag mehr und werden deshalb nie gepusht. Ein Admin
            kann sie unter Einstellungen → Entwicklung → „Server aus lokalen Daten aufbauen“
            wiederherstellen oder lokal löschen.
          </p>
        </template>
      </details>
      <p v-if="serverVermutlichGeleert" class="wert-warn">
        Der Server enthält weniger Daten als lokal und lehnt Buchungen wegen unbekannter Referenzen
        ab — die Server-DB wurde vermutlich geleert. Admin-Reparatur: Einstellungen → Entwicklung →
        „Server aus lokalen Daten aufbauen“.
      </p>
    </div>

    <SyncQuarantaene :items="sync.status.quarantinedItems" />

    <!-- Fehleranalyse: Findings, alle Tabellen, ausstehende Ops, fehlende
       Datensätze. Immer sichtbar, per Button jederzeit neu berechenbar. -->
    <SyncDiagnostics />

    <p v-if="syncDetail === 'fetching'" class="hint">Aktualisiere Status…</p>
    <p v-else-if="syncDetail === 'error'" class="hint wert-fehler">
      Konnte Server-Status nicht abrufen.
    </p>
    <p v-else-if="syncZustand === 'origin-unavailable'" class="hint wert-fehler">
      Server liefert 5xx (z. B. Cloudflare 502) — Origin ist nicht erreichbar.
      <span v-if="sync.status.nextRetryAt">
        Nächster automatischer Versuch um {{ formatIso(sync.status.nextRetryAt) }}.
      </span>
    </p>
    <p
      v-else-if="
        sync.status.localCounts &&
        sync.status.serverCounts &&
        zaehleAbweichungen(sync.status.localCounts, sync.status.serverCounts) === 0 &&
        sync.status.pending === 0
      "
      class="hint wert-ok"
    >
      Beide Datenbanken sind konsistent.
    </p>
    <p
      v-else-if="syncZustand === 'diverged'"
      class="hint"
      :class="sync.status.lastFailure?.divergence ? 'wert-fehler' : 'wert-warn'"
    >
      <template v-if="sync.status.lastFailure?.divergence">
        {{ sync.status.lastFailure.message }}
        <template v-if="sync.status.lastFailure.divergence.localOnlyTotal > 0">
          Details stehen oben in der Diagnose ({{
            sync.status.lastFailure.divergence.localOnlyTotal
          }}
          lokal vorhandene, serverseitig unbekannte Datensätze).
        </template>
      </template>
      <template v-else>
        Counts weichen ab — ein Sync holt fehlende Datensätze bzw. pusht lokale Änderungen.
      </template>
    </p>
    <p v-else-if="sync.status.pending > 0" class="hint wert-warn">
      Lokale Änderungen warten auf den Push zum Server.
    </p>

    <div class="sync-panel-actions">
      <button
        type="button"
        class="primary"
        :disabled="sync.triggering || !online"
        @click="manuellSync"
      >
        {{ sync.triggering ? 'Synchronisiere…' : 'Jetzt synchronisieren' }}
      </button>
      <button type="button" @click="emit('schliessen')">Schließen</button>
    </div>
  </div>
</template>

<style scoped>
.sync-dot {
  width: 1.5rem;
  height: 1.5rem;
  border-radius: 50%;
  display: inline-block;
  background: var(--text-muted);
  position: relative;
}

.sync-dot.state-synced {
  background: var(--success);
  box-shadow:
    0 0 0 4px rgba(74, 222, 128, 0.25),
    0 0 14px 4px rgba(74, 222, 128, 0.55);
}

.sync-dot.state-syncing {
  background: #fbbf24;
  box-shadow:
    0 0 0 4px rgba(251, 191, 36, 0.28),
    0 0 14px 4px rgba(251, 191, 36, 0.55);
  animation: syncPulse 1.2s ease-in-out infinite;
}

.sync-dot.state-pending,
.sync-dot.state-stale,
.sync-dot.state-diverged {
  background: #f59e0b;
  box-shadow:
    0 0 0 4px rgba(245, 158, 11, 0.28),
    0 0 14px 4px rgba(245, 158, 11, 0.55);
  animation: syncPulse 1.2s ease-in-out infinite;
}

.sync-dot.state-offline,
.sync-dot.state-error,
.sync-dot.state-origin-unavailable {
  background: var(--danger);
  box-shadow:
    0 0 0 4px rgba(248, 113, 113, 0.3),
    0 0 14px 4px rgba(248, 113, 113, 0.6);
}

@keyframes syncPulse {
  0%,
  100% {
    transform: scale(1);
    opacity: 1;
  }
  50% {
    transform: scale(1.18);
    opacity: 0.85;
  }
}

.sync-panel {
  position: fixed;
  top: 4rem;
  right: 1rem;
  width: min(34rem, 96vw);
  max-height: calc(var(--app-vh, 100vh) - 5rem);
  overflow-y: auto;
  overflow-x: hidden;
  background: var(--bg-card);
  color: var(--text);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius);
  padding: 1rem 1.25rem;
  box-shadow: var(--shadow-pop);
  z-index: 1000;
}

.sync-panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  margin-bottom: 0.75rem;
}

.sync-panel-header h2 {
  margin: 0;
  font-size: 0.95rem;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--text-muted);
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.sync-panel-state {
  font-size: 0.75rem;
  font-weight: 600;
  padding: 0.15rem 0.55rem;
  border-radius: 999px;
  background: var(--bg-input);
  color: var(--text-muted);
}

.sync-panel-state.state-synced {
  background: rgba(74, 222, 128, 0.18);
  color: var(--success);
}

.sync-panel-state.state-syncing {
  background: var(--accent-bg);
  color: var(--accent-text);
}

.sync-panel-state.state-pending,
.sync-panel-state.state-stale,
.sync-panel-state.state-diverged {
  background: rgba(245, 158, 11, 0.18);
  color: #b45309;
}

.sync-panel-state.state-offline,
.sync-panel-state.state-error,
.sync-panel-state.state-origin-unavailable {
  background: rgba(248, 113, 113, 0.18);
  color: var(--danger);
}

.sync-panel h3 {
  font-size: 0.78rem;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--text-muted);
  margin: 0.75rem 0 0.4rem;
}

.sync-panel .meta {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  margin-bottom: 0.5rem;
}

.sync-panel .meta > div {
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
}

.sync-panel .meta dt {
  font-size: 0.72rem;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--text-muted);
}

.sync-panel .meta dd {
  font-family: var(--mono);
  font-size: 0.85rem;
  margin: 0;
  overflow-wrap: anywhere;
}

.sync-panel .meta .relativ {
  font-family: inherit;
  color: var(--text-muted);
  font-size: 0.75rem;
  margin-left: 0.4rem;
}

.wert-ok {
  color: var(--success);
  font-weight: 600;
}

.wert-warn {
  color: #b45309;
  font-weight: 600;
}

.wert-fehler {
  color: var(--danger);
  font-weight: 600;
}

.sync-diag {
  margin: 0.35rem 0 0 0;
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 0.15rem 0.6rem;
  font-size: 0.82rem;
}

.sync-diag-block {
  margin-top: 0.6rem;
  padding: 0.5rem 0.6rem;
  background: rgba(248, 113, 113, 0.08);
  border-left: 3px solid var(--danger);
  border-radius: 0.25rem;
  font-size: 0.85rem;
}

.sync-diag-block strong {
  display: block;
  margin-bottom: 0.25rem;
}

.sync-diag-message {
  margin: 0.2rem 0 0.35rem;
  font-size: 0.82rem;
  font-family: var(--mono);
  line-height: 1.4;
  white-space: pre-wrap;
  word-break: break-word;
}

.sync-diag dt {
  color: var(--text-muted);
}

.sync-diag dd {
  margin: 0;
  font-family: var(--mono);
}

.sync-diag-details {
  margin-top: 0.4rem;
  font-size: 0.82rem;
}

.sync-diag-details summary {
  cursor: pointer;
  color: var(--text-muted);
  user-select: none;
}

.sync-diag-list {
  list-style: none;
  margin: 0.35rem 0 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}

.sync-diag-list li {
  display: block;
  font-size: 0.8rem;
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.sync-diag-list .mono,
.sync-diag-list code {
  display: inline-block;
  margin-right: 0.3rem;
  word-break: break-all;
}

.sync-diag-list .mono {
  font-family: var(--mono);
  background: rgba(255, 255, 255, 0.05);
  padding: 0 0.3rem;
  border-radius: 0.2rem;
}

.sync-diag-list .muted {
  color: var(--text-muted);
}

.sync-diag-list .wert-warn {
  color: var(--text-strong);
  font-family: var(--mono);
}

.sync-diag-sub {
  margin: 0.25rem 0 0 0.5rem;
  font-size: 0.78rem;
}

.sync-diag-sub summary {
  cursor: pointer;
  color: var(--text-muted);
}

.sync-diag-pre {
  margin: 0.25rem 0 0 0;
  padding: 0.4rem 0.6rem;
  background: rgba(0, 0, 0, 0.35);
  color: var(--text);
  font-size: 0.75rem;
  line-height: 1.35;
  border-radius: var(--radius-sm);
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 18rem;
}

.sync-panel .hint {
  font-size: 0.78rem;
  color: var(--text-muted);
  margin: 0.5rem 0;
}

.sync-panel-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-top: 0.75rem;
}

.sync-panel-actions button {
  padding: 0.4rem 0.75rem;
  font-size: 0.85rem;
  background: var(--bg-input);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  cursor: pointer;
  font-family: inherit;
}

.sync-panel-actions button.primary {
  background: var(--accent);
  color: var(--on-accent);
  border-color: var(--accent);
}

.sync-panel-actions button.primary:hover:not(:disabled) {
  filter: brightness(1.08);
}

.sync-panel-actions button.danger {
  background: var(--danger);
  color: white;
  border-color: var(--danger);
}

.sync-panel-actions button.danger:hover:not(:disabled) {
  filter: brightness(1.08);
}

.sync-panel-actions button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.sync-diag-copy {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.75rem;
  height: 1.75rem;
  padding: 0;
  font-family: var(--mono);
  color: var(--text-muted);
  background: transparent;
  border: 1px solid var(--border);
  border-radius: 0.25rem;
  cursor: pointer;
  flex-shrink: 0;
}

.sync-diag-copy:hover {
  color: var(--text-strong);
  border-color: var(--text-muted);
}

.sync-diag-copy .app-icon {
  margin: 0;
  width: 0.95rem;
  height: 0.95rem;
  display: block;
}

.sync-diag-copy.state-ok {
  color: var(--accent-text);
  border-color: var(--accent-border);
}

.sync-diag-copy.state-fehler {
  color: #e35d6a;
  border-color: #e35d6a;
}

:root[data-layout='mobile'] .sync-panel {
  left: 1rem;
  right: 1rem;
  width: auto;
}

@media (max-width: 720px) {
  .sync-panel {
    width: calc(100vw - 1rem);
    right: 0.5rem;
    left: 0.5rem;
    max-width: none;
  }
}
</style>
