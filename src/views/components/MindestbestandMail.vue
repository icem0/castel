<script setup lang="ts">
// Admin card: minimum-stock mails (recipients, immediate vs. daily digest,
// test mail) plus the SMTP access form (SmtpZugang). Shows whether mail is
// set up and what was sent last.

import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { apiFetch } from '../../auth/api'
import SmtpZugang, { type SmtpZustand } from './SmtpZugang.vue'

type Modus = 'aus' | 'sofort' | 'taeglich'

interface MailZustand {
  smtp: SmtpZustand
  einstellung: { modus: Modus; empfaenger: string[] }
  empfaenger: string[]
  letzterVersand: {
    ok: boolean
    at: string
    art: 'sofort' | 'taeglich' | 'test'
    anzahl?: number
    fehler?: string
  } | null
}

const { t, locale } = useI18n()

const zustand = ref<MailZustand | null>(null)
const fehler = ref<string | null>(null)
const meldung = ref<string | null>(null)
const laeuft = ref(false)
const modus = ref<Modus>('taeglich')
const empfaengerText = ref('')

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const empfaengerListe = computed(() =>
  empfaengerText.value
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter((s) => s !== ''),
)
const ungueltig = computed(() => empfaengerListe.value.filter((e) => !EMAIL_RE.test(e)))

function zeit(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(locale.value)
}

async function laden(): Promise<void> {
  fehler.value = null
  try {
    const z = await apiFetch<MailZustand>('/api/admin/mail')
    zustand.value = z
    modus.value = z.einstellung.modus
    empfaengerText.value = z.einstellung.empfaenger.join('\n')
  } catch (e) {
    fehler.value = e instanceof Error ? e.message : String(e)
  }
}

async function speichern(): Promise<void> {
  if (ungueltig.value.length > 0) return
  laeuft.value = true
  fehler.value = null
  meldung.value = null
  try {
    await apiFetch('/api/admin/mail/einstellung', {
      method: 'PUT',
      body: JSON.stringify({ modus: modus.value, empfaenger: empfaengerListe.value }),
    })
    meldung.value = t('view.benach.mail.gespeichert')
    await laden()
  } catch (e) {
    fehler.value = e instanceof Error ? e.message : String(e)
  } finally {
    laeuft.value = false
  }
}

async function testmail(): Promise<void> {
  laeuft.value = true
  fehler.value = null
  meldung.value = null
  try {
    const r = await apiFetch<{ ok: boolean; an: string[] }>('/api/admin/mail/test', {
      method: 'POST',
    })
    meldung.value = t('view.benach.mail.testGesendet', { an: r.an.join(', ') })
  } catch (e) {
    fehler.value = e instanceof Error ? e.message : String(e)
  } finally {
    laeuft.value = false
    await laden()
  }
}

onMounted(laden)
</script>

<template>
  <div class="mail" data-test="mail-karte">
    <h2>{{ t('view.benach.mail.titel') }}</h2>
    <p v-if="fehler" class="fehler" role="alert">{{ fehler }}</p>
    <template v-if="zustand">
      <SmtpZugang :smtp="zustand.smtp" @gespeichert="laden" />
      <p v-if="!zustand.smtp.konfiguriert" class="hint" data-test="mail-aus">
        {{ t('view.benach.mail.nichtEingerichtet') }}
      </p>
      <p v-else-if="zustand.smtp.methode === 'office365'" class="hint" data-test="mail-o365">
        {{ t('view.benach.mail.o365', { absender: zustand.smtp.absender }) }}
      </p>
      <p v-else class="hint" data-test="mail-smtp">
        {{
          t('view.benach.mail.smtp', {
            host: zustand.smtp.host,
            port: zustand.smtp.port,
            absender: zustand.smtp.absender,
          })
        }}
      </p>

      <label class="feld">
        <span>{{ t('view.benach.mail.modus') }}</span>
        <select v-model="modus" data-test="mail-modus">
          <option value="aus">{{ t('view.benach.mail.modusAus') }}</option>
          <option value="sofort">{{ t('view.benach.mail.modusSofort') }}</option>
          <option value="taeglich">
            {{ t('view.benach.mail.modusTaeglich', { stunde: zustand.smtp.sammelStunde }) }}
          </option>
        </select>
      </label>

      <label class="feld">
        <span>{{ t('view.benach.mail.empfaenger') }}</span>
        <textarea
          v-model="empfaengerText"
          rows="3"
          data-test="mail-empfaenger"
          :placeholder="t('view.benach.mail.empfaengerPlatzhalter')"
        ></textarea>
        <small class="hint">
          {{
            t('view.benach.mail.empfaengerHinweis', { an: zustand.empfaenger.join(', ') || '–' })
          }}
        </small>
        <small v-if="ungueltig.length > 0" class="fehler" data-test="mail-ungueltig">
          {{ t('view.benach.mail.ungueltig', { liste: ungueltig.join(', ') }) }}
        </small>
      </label>

      <div class="actions">
        <button
          type="button"
          class="primary"
          data-test="mail-speichern"
          :disabled="laeuft || ungueltig.length > 0"
          @click="speichern"
        >
          {{ t('view.benach.mail.speichern') }}
        </button>
        <button
          type="button"
          data-test="mail-test"
          :disabled="laeuft || !zustand.smtp.konfiguriert"
          @click="testmail"
        >
          {{ t('view.benach.mail.test') }}
        </button>
      </div>
      <p v-if="meldung" class="hint hint-ok" role="status">{{ meldung }}</p>

      <p v-if="zustand.letzterVersand" class="hint" data-test="mail-letzter">
        {{
          zustand.letzterVersand.ok
            ? t('view.benach.mail.letzterOk', { zeit: zeit(zustand.letzterVersand.at) })
            : t('view.benach.mail.letzterFehler', {
                zeit: zeit(zustand.letzterVersand.at),
                fehler: zustand.letzterVersand.fehler ?? '?',
              })
        }}
      </p>
    </template>
  </div>
</template>

<style scoped>
.mail h2 {
  margin-top: 0;
}
.feld {
  display: grid;
  gap: var(--space-1);
  margin-bottom: var(--space-3);
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.fehler {
  color: var(--danger);
}
</style>
