<script setup lang="ts">
// Admin form: access for outgoing mail. Method "smtp" (host, port, login,
// password) or "office365" (Entra ID app: tenant, client ID, client secret;
// sent via Microsoft Graph). Sender and digest hour apply to both. Stored
// server-wide; the server encrypts password and secret and never sends them
// back, so those fields stay empty and only say whether a value is stored.
// Leaving them empty keeps the stored value.

import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { apiFetch } from '../../auth/api'

export type MailMethode = 'smtp' | 'office365'

export interface SmtpZustand {
  quelle: 'ui' | 'env'
  aktiv: boolean
  methode: MailMethode
  konfiguriert: boolean
  host: string | null
  port: number
  benutzer: string
  absender: string
  sammelStunde: number
  passwortGesetzt: boolean
  passwortUnlesbar: boolean
  tenantId: string
  clientId: string
  clientSecretGesetzt: boolean
  clientSecretUnlesbar: boolean
}

const props = defineProps<{ smtp: SmtpZustand }>()
const emit = defineEmits<{ gespeichert: [] }>()
const { t } = useI18n()

const aktiv = ref(false)
const methode = ref<MailMethode>('smtp')
const tenantId = ref('')
const clientId = ref('')
const clientSecret = ref('')
const host = ref('')
const port = ref(587)
const benutzer = ref('')
const passwort = ref('')
const passwortEntfernen = ref(false)
const absender = ref('')
const sammelStunde = ref(7)
const laeuft = ref(false)
const fehler = ref<string | null>(null)
const meldung = ref<string | null>(null)

function uebernehmen(s: SmtpZustand): void {
  aktiv.value = s.aktiv
  methode.value = s.methode ?? 'smtp'
  tenantId.value = s.tenantId ?? ''
  clientId.value = s.clientId ?? ''
  clientSecret.value = ''
  host.value = s.host ?? ''
  port.value = s.port
  benutzer.value = s.benutzer
  absender.value = s.absender
  sammelStunde.value = s.sammelStunde
  passwort.value = ''
  passwortEntfernen.value = false
}
watch(() => props.smtp, uebernehmen, { immediate: true })

// Same rules as the server (server/src/services/smtp-einstellung.ts).
const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$|^\[[0-9A-Fa-f:.]+\]$/
const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/
const NAME_ADRESSE_RE = /^([^<>\r\n"]{1,100}) <([^\s@<>]+@[^\s@<>]+\.[^\s@<>]+)>$/
const GUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const DOMAIN_RE = /^(?=.{1,253}$)([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/

const istO365 = computed(() => methode.value === 'office365')

const hostFehler = computed(() => {
  const h = host.value.trim()
  if (h === '') return aktiv.value && !istO365.value ? t('view.benach.smtp.fehlerHostFehlt') : null
  return HOST_RE.test(h) ? null : t('view.benach.smtp.fehlerHost')
})
const portFehler = computed(() =>
  Number.isInteger(port.value) && port.value >= 1 && port.value <= 65535
    ? null
    : t('view.benach.smtp.fehlerPort'),
)
const absenderFehler = computed(() => {
  const a = absender.value.trim()
  return a.length <= 254 && (EMAIL_RE.test(a) || NAME_ADRESSE_RE.test(a))
    ? null
    : t('view.benach.smtp.fehlerAbsender')
})
const stundeFehler = computed(() =>
  Number.isInteger(sammelStunde.value) && sammelStunde.value >= 0 && sammelStunde.value <= 23
    ? null
    : t('view.benach.smtp.fehlerStunde'),
)
const tenantFehler = computed(() => {
  const v = tenantId.value.trim()
  if (v === '')
    return aktiv.value && istO365.value ? t('view.benach.smtp.o365.fehlerPflicht') : null
  return GUID_RE.test(v) || DOMAIN_RE.test(v) ? null : t('view.benach.smtp.o365.fehlerTenant')
})
const clientIdFehler = computed(() => {
  const v = clientId.value.trim()
  if (v === '')
    return aktiv.value && istO365.value ? t('view.benach.smtp.o365.fehlerPflicht') : null
  return GUID_RE.test(v) ? null : t('view.benach.smtp.o365.fehlerClientId')
})
const secretFehler = computed(() =>
  aktiv.value && istO365.value && clientSecret.value === '' && !props.smtp.clientSecretGesetzt
    ? t('view.benach.smtp.o365.fehlerPflicht')
    : null,
)
const gueltig = computed(() => {
  if (absenderFehler.value || stundeFehler.value) return false
  if (istO365.value) return !tenantFehler.value && !clientIdFehler.value && !secretFehler.value
  return !hostFehler.value && !portFehler.value
})

async function speichern(): Promise<void> {
  if (!gueltig.value) return
  laeuft.value = true
  fehler.value = null
  meldung.value = null
  const body: Record<string, unknown> = {
    aktiv: aktiv.value,
    methode: methode.value,
    host: host.value.trim(),
    port: port.value,
    benutzer: benutzer.value.trim(),
    absender: absender.value.trim(),
    sammelStunde: sammelStunde.value,
    tenantId: tenantId.value.trim(),
    clientId: clientId.value.trim(),
  }
  // Omitted = keep the stored password / secret; '' = remove the password.
  if (passwortEntfernen.value) body['passwort'] = ''
  else if (passwort.value !== '') body['passwort'] = passwort.value
  if (clientSecret.value !== '') body['clientSecret'] = clientSecret.value
  try {
    await apiFetch('/api/admin/mail/smtp', { method: 'PUT', body: JSON.stringify(body) })
    passwort.value = ''
    clientSecret.value = ''
    meldung.value = t('view.benach.smtp.gespeichert')
    emit('gespeichert')
  } catch (e) {
    fehler.value = e instanceof Error ? e.message : String(e)
  } finally {
    laeuft.value = false
  }
}
</script>

<template>
  <form class="smtp" data-test="smtp-form" @submit.prevent="speichern">
    <h3>{{ t('view.benach.smtp.titel') }}</h3>
    <p v-if="smtp.quelle === 'env'" class="hint" data-test="smtp-env">
      {{ t('view.benach.smtp.ausEnv') }}
    </p>
    <p v-if="smtp.passwortUnlesbar" class="fehler" role="alert" data-test="smtp-unlesbar">
      {{ t('view.benach.smtp.passwortUnlesbar') }}
    </p>

    <p
      v-if="smtp.clientSecretUnlesbar && istO365"
      class="fehler"
      role="alert"
      data-test="o365-unlesbar"
    >
      {{ t('view.benach.smtp.o365.secretUnlesbar') }}
    </p>

    <label class="check">
      <input v-model="aktiv" type="checkbox" data-test="smtp-aktiv" />
      <span>{{ t('view.benach.smtp.aktiv') }}</span>
    </label>

    <fieldset class="methode">
      <legend>{{ t('view.benach.smtp.methode') }}</legend>
      <label class="check">
        <input v-model="methode" type="radio" value="smtp" data-test="methode-smtp" />
        <span>{{ t('view.benach.smtp.methodeSmtp') }}</span>
      </label>
      <label class="check">
        <input v-model="methode" type="radio" value="office365" data-test="methode-o365" />
        <span>{{ t('view.benach.smtp.methodeO365') }}</span>
      </label>
    </fieldset>

    <div v-if="istO365" class="grid" data-test="o365-felder">
      <label class="feld">
        <span>{{ t('view.benach.smtp.o365.tenantId') }}</span>
        <input
          v-model="tenantId"
          type="text"
          autocomplete="off"
          spellcheck="false"
          placeholder="contoso.onmicrosoft.com"
          data-test="o365-tenant"
        />
        <small v-if="tenantFehler" class="fehler">{{ tenantFehler }}</small>
      </label>
      <label class="feld">
        <span>{{ t('view.benach.smtp.o365.clientId') }}</span>
        <input
          v-model="clientId"
          type="text"
          autocomplete="off"
          spellcheck="false"
          placeholder="00000000-0000-0000-0000-000000000000"
          data-test="o365-client"
        />
        <small v-if="clientIdFehler" class="fehler">{{ clientIdFehler }}</small>
      </label>
      <label class="feld">
        <span>{{ t('view.benach.smtp.o365.clientSecret') }}</span>
        <input
          v-model="clientSecret"
          type="password"
          autocomplete="new-password"
          :placeholder="smtp.clientSecretGesetzt ? t('view.benach.smtp.passwortGespeichert') : ''"
          data-test="o365-secret"
        />
        <small v-if="secretFehler" class="fehler">{{ secretFehler }}</small>
      </label>
      <label class="feld">
        <span>{{ t('view.benach.smtp.o365.absender') }}</span>
        <input
          v-model="absender"
          type="text"
          autocomplete="off"
          spellcheck="false"
          placeholder="Castel <lager@contoso.com>"
          data-test="smtp-absender"
        />
        <small class="hint">{{ t('view.benach.smtp.o365.absenderHinweis') }}</small>
        <small v-if="absenderFehler" class="fehler">{{ absenderFehler }}</small>
      </label>
      <label class="feld">
        <span>{{ t('view.benach.smtp.sammelStunde') }}</span>
        <input
          v-model.number="sammelStunde"
          type="number"
          min="0"
          max="23"
          inputmode="numeric"
          data-test="smtp-stunde"
        />
        <small v-if="stundeFehler" class="fehler">{{ stundeFehler }}</small>
      </label>
    </div>

    <details v-if="istO365" class="anleitung" data-test="o365-anleitung">
      <summary>{{ t('view.benach.smtp.o365.anleitungTitel') }}</summary>
      <ol>
        <li>{{ t('view.benach.smtp.o365.schritt1') }}</li>
        <li>{{ t('view.benach.smtp.o365.schritt2') }}</li>
        <li>{{ t('view.benach.smtp.o365.schritt3') }}</li>
        <li>{{ t('view.benach.smtp.o365.schritt4') }}</li>
        <li>{{ t('view.benach.smtp.o365.schritt5') }}</li>
      </ol>
      <p class="hint">{{ t('view.benach.smtp.o365.einschraenken') }}</p>
    </details>

    <div v-else class="grid">
      <label class="feld">
        <span>{{ t('view.benach.smtp.host') }}</span>
        <input
          v-model="host"
          type="text"
          autocomplete="off"
          spellcheck="false"
          placeholder="smtp.example.com"
          data-test="smtp-host"
        />
        <small v-if="hostFehler" class="fehler">{{ hostFehler }}</small>
      </label>
      <label class="feld">
        <span>{{ t('view.benach.smtp.port') }}</span>
        <input
          v-model.number="port"
          type="number"
          min="1"
          max="65535"
          inputmode="numeric"
          data-test="smtp-port"
        />
        <small class="hint">{{ t('view.benach.smtp.portHinweis') }}</small>
        <small v-if="portFehler" class="fehler">{{ portFehler }}</small>
      </label>
      <label class="feld">
        <span>{{ t('view.benach.smtp.benutzer') }}</span>
        <input
          v-model="benutzer"
          type="text"
          autocomplete="off"
          spellcheck="false"
          data-test="smtp-benutzer"
        />
      </label>
      <label class="feld">
        <span>{{ t('view.benach.smtp.passwort') }}</span>
        <input
          v-model="passwort"
          type="password"
          autocomplete="new-password"
          :disabled="passwortEntfernen"
          :placeholder="smtp.passwortGesetzt ? t('view.benach.smtp.passwortGespeichert') : ''"
          data-test="smtp-passwort"
        />
        <label v-if="smtp.passwortGesetzt" class="check">
          <input v-model="passwortEntfernen" type="checkbox" data-test="smtp-passwort-weg" />
          <span>{{ t('view.benach.smtp.passwortEntfernen') }}</span>
        </label>
      </label>
      <label class="feld">
        <span>{{ t('view.benach.smtp.absender') }}</span>
        <input
          v-model="absender"
          type="text"
          autocomplete="off"
          spellcheck="false"
          placeholder="Castel <lager@example.com>"
          data-test="smtp-absender"
        />
        <small v-if="absenderFehler" class="fehler">{{ absenderFehler }}</small>
      </label>
      <label class="feld">
        <span>{{ t('view.benach.smtp.sammelStunde') }}</span>
        <input
          v-model.number="sammelStunde"
          type="number"
          min="0"
          max="23"
          inputmode="numeric"
          data-test="smtp-stunde"
        />
        <small v-if="stundeFehler" class="fehler">{{ stundeFehler }}</small>
      </label>
    </div>

    <div class="actions">
      <button
        type="submit"
        class="primary"
        :disabled="laeuft || !gueltig"
        data-test="smtp-speichern"
      >
        {{ t('view.benach.smtp.speichern') }}
      </button>
    </div>
    <p v-if="fehler" class="fehler" role="alert">{{ fehler }}</p>
    <p v-if="meldung" class="hint hint-ok" role="status">{{ meldung }}</p>
  </form>
</template>

<style scoped>
.smtp {
  margin-bottom: var(--space-4);
  padding-bottom: var(--space-3);
  border-bottom: 1px solid var(--border);
}
.smtp h3 {
  margin-top: 0;
}
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr));
  gap: var(--space-3);
  margin-bottom: var(--space-3);
}
.feld {
  display: grid;
  gap: var(--space-1);
  align-content: start;
}
.check {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-bottom: var(--space-3);
}
.methode {
  border: 0;
  padding: 0;
  margin: 0 0 var(--space-3);
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-4);
}
.methode legend {
  margin-bottom: var(--space-2);
}
.methode .check {
  margin-bottom: 0;
}
.anleitung {
  margin-bottom: var(--space-3);
}
.anleitung ol {
  padding-left: var(--space-5);
}
.anleitung li {
  margin-bottom: var(--space-1);
}
.actions {
  display: flex;
  gap: var(--space-2);
}
.fehler {
  color: var(--danger);
}
</style>
