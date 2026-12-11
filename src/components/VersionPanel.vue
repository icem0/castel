<script setup lang="ts">
// Build info panel (opened from the version badge in the header): version,
// commit, update menu for admins, copy button.
import { onMounted, ref } from 'vue'
import { RouterLink } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useAuthStore } from '../stores/auth'
import { ApiError, serverMeldung } from '../auth/api'
import { copyToClipboard } from '../services/clipboard'
import { checkUpdate, type UpdateCheck } from '../services/admin/update-check'
import { version, commit, branch, buildDate } from '../version'
import AppIcon from './AppIcon.vue'
import UpdateMenu from './UpdateMenu.vue'

const emit = defineEmits<{ schliessen: [] }>()

const { t } = useI18n()
const auth = useAuthStore()

const updateCheck = ref<UpdateCheck | null>(null)
const updateCheckLaeuft = ref(false)
const updateCheckFehler = ref<string | null>(null)

const buildDateFormatiert = new Date(buildDate).toLocaleString()
const repoUrl = 'https://github.com/icem0/castel'
const versionString = `castel v${version} (commit ${commit}, branch ${branch}, built ${buildDateFormatiert}) · MIT · ${repoUrl}`

const copyStatus = ref<'idle' | 'ok' | 'fehler'>('idle')
let copyResetTimer: ReturnType<typeof setTimeout> | null = null

async function copyVersion(): Promise<void> {
  try {
    await copyToClipboard(versionString)
    copyStatus.value = 'ok'
  } catch {
    copyStatus.value = 'fehler'
  } finally {
    if (copyResetTimer !== null) clearTimeout(copyResetTimer)
    copyResetTimer = setTimeout(() => {
      copyStatus.value = 'idle'
    }, 2000)
  }
}

async function updatePruefen(): Promise<void> {
  updateCheckLaeuft.value = true
  updateCheckFehler.value = null
  try {
    const res = await checkUpdate()
    updateCheck.value = res
    // Der Server liefert einen fehlgeschlagenen Check als Ergebnis mit
    // `error`-Feld (HTTP 200) — sonst ginge die installierte Version verloren.
    if (res.error) updateCheckFehler.value = res.error
  } catch (e) {
    updateCheckFehler.value = updateFehlerText(e)
  } finally {
    updateCheckLaeuft.value = false
  }
}

/** Server-Meldung bevorzugen — der ApiError praegelt sonst „HTTP 502: …" davor. */
function updateFehlerText(e: unknown): string {
  if (e instanceof ApiError) return serverMeldung(e) ?? e.message
  return e instanceof Error ? e.message : String(e)
}

onMounted(() => {
  if (auth.istAdmin) void updatePruefen()
})
</script>

<template>
  <div class="version-panel" role="dialog">
    <h2>Build-Info</h2>
    <dl class="meta">
      <div>
        <dt>Version</dt>
        <dd>v{{ version }}</dd>
      </div>
      <div>
        <dt>Commit</dt>
        <dd>{{ commit }}</dd>
      </div>
      <div>
        <dt>Branch</dt>
        <dd>{{ branch }}</dd>
      </div>
      <div>
        <dt>Build-Datum</dt>
        <dd>{{ buildDateFormatiert }}</dd>
      </div>
    </dl>
    <!-- Update-Menü (nur für Admins) -->
    <UpdateMenu
      v-if="auth.istAdmin"
      :check="updateCheck"
      :check-laeuft="updateCheckLaeuft"
      :check-fehler="updateCheckFehler"
      @pruefen="updatePruefen"
    />

    <RouterLink
      v-if="auth.istAdmin"
      to="/einstellungen/update-hilfe"
      class="version-help-link"
      data-test="update-hilfe-link"
      @click="emit('schliessen')"
    >
      {{ t('view.update.hilfeLink') }}
    </RouterLink>

    <p class="hint">
      Zum Reproduzieren:
      <code>git checkout {{ commit }}</code>
    </p>
    <p class="version-footer">
      by
      <a :href="repoUrl" target="_blank" rel="noopener noreferrer" class="version-footer-link"
        >icem0</a
      >
      ·
      <a :href="repoUrl" target="_blank" rel="noopener noreferrer" class="version-footer-link"
        >github.com/icem0/castel</a
      >
      · MIT-Lizenz
    </p>
    <div class="version-actions">
      <button
        type="button"
        class="copy-btn"
        :class="`state-${copyStatus}`"
        :title="copyStatus === 'ok' ? 'Kopiert' : versionString"
        :aria-label="copyStatus === 'ok' ? 'Kopiert' : 'Build-Info in die Zwischenablage kopieren'"
        @click="copyVersion"
      >
        <AppIcon
          :name="copyStatus === 'idle' ? 'copy' : copyStatus === 'ok' ? 'check' : 'fehler'"
        />
      </button>
      <button type="button" @click="emit('schliessen')">Schließen</button>
    </div>
  </div>
</template>

<style scoped>
.version-panel {
  position: fixed;
  top: 4rem;
  right: 1rem;
  width: 22rem;
  background: var(--bg-card);
  color: var(--text);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius);
  padding: 1rem 1.25rem;
  box-shadow: var(--shadow-pop);
  z-index: 1000;
}

.version-panel h2 {
  margin: 0 0 0.75rem;
  font-size: 0.95rem;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--text-muted);
}

.version-panel .meta {
  grid-template-columns: 1fr;
  gap: 0.4rem 0;
  margin-bottom: 0.75rem;
}

.version-panel .meta dt {
  font-size: 0.72rem;
}

.version-panel dd {
  font-family: var(--mono);
  font-size: 0.85rem;
}

.version-panel code {
  background: var(--bg-input);
  padding: 0.1rem 0.4rem;
  border-radius: 4px;
  font-family: var(--mono);
  font-size: 0.8rem;
}

.version-panel .version-help-link {
  display: inline-block;
  margin: 0.6rem 0 0.25rem;
  padding: 0.4rem 0.7rem;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  background: var(--bg-input);
  color: var(--accent-text);
  font-size: 0.8rem;
  text-decoration: none;
}

.version-panel .version-help-link:hover {
  border-color: var(--accent-border);
  text-decoration: underline;
}

.version-panel .version-footer {
  margin: 0 0 0.75rem;
  font-size: 0.78rem;
  color: var(--text-muted);
  text-align: center;
}

.version-panel .version-footer-link {
  color: var(--accent-text);
  text-decoration: none;
}

.version-panel .version-footer-link:hover {
  text-decoration: underline;
}

.version-panel .version-actions {
  display: flex;
  gap: 0.5rem;
  flex-wrap: wrap;
  margin-top: 0.5rem;
}

.version-panel .version-actions button {
  padding: 0.45rem 0.7rem;
  font-size: 0.8rem;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-strong);
  background: var(--bg-input);
  color: var(--text);
  cursor: pointer;
  font-family: inherit;
}

.version-panel .version-actions button:hover {
  background: var(--bg-card);
  border-color: var(--accent-border);
  color: var(--text-strong);
}

.version-panel .version-actions .copy-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2.25rem;
  height: 2.25rem;
  padding: 0;
  font-family: var(--mono);
  color: var(--text-muted);
}

.version-panel .version-actions .copy-btn:hover {
  color: var(--text-strong);
}

.version-panel .version-actions .copy-btn .app-icon {
  margin: 0;
  width: 1.05rem;
  height: 1.05rem;
  display: block;
}

.version-panel .version-actions .copy-btn.state-ok {
  color: var(--accent-text);
  border-color: var(--accent-border);
}

.version-panel .version-actions .copy-btn.state-fehler {
  color: #e35d6a;
  border-color: #e35d6a;
}

:root[data-layout='mobile'] .version-panel {
  left: 1rem;
  right: 1rem;
  width: auto;
}
</style>
