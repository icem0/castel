<script setup lang="ts">
// Roles and their rights. One card per role; "Bearbeiten" opens the same
// form that also creates a new role.

import { computed, onMounted, ref } from 'vue'
import { RouterLink } from 'vue-router'
import { apiFetch } from '../auth/api'
import { useRollenStore } from '../stores/rollen'
import type { RolleDto } from '../auth/users'

const rollenStore = useRollenStore()

const laden = ref(false)
const speichernLaufend = ref(false)
const fehler = ref('')
const meldung = ref('')

/** null = closed, '' = new role, otherwise the id of the edited role. */
const formularFuer = ref<string | null>(null)
const name = ref('')
const beschreibung = ref('')
const aktiv = ref(true)
const rechte = ref<string[]>([])

const rollen = computed(() => rollenStore.rollen)
/** Rights that can be ticked; the admin-only ones are not offered at all. */
const waehlbar = computed(() => rollenStore.berechtigungen.filter((b) => !b.nurAdmin))
const nurAdmin = computed(() => rollenStore.berechtigungen.filter((b) => b.nurAdmin))

function istAdminRolle(id: string): boolean {
  return id === 'admin'
}

/** `user` is the fallback for everyone: it can neither be deleted nor switched off. */
function istBasisRolle(id: string | null): boolean {
  return id === 'user'
}

/** Internal key from the display name: "Büro & Lager" → "buero-lager". */
function schluesselAus(anzeigename: string): string {
  const basis = anzeigename
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
  return basis || 'rolle'
}

async function ladeDaten(): Promise<void> {
  laden.value = true
  try {
    await rollenStore.laden()
  } finally {
    laden.value = false
  }
}

function neueRolle(): void {
  meldung.value = ''
  fehler.value = ''
  formularFuer.value = ''
  name.value = ''
  beschreibung.value = ''
  aktiv.value = true
  rechte.value = waehlbar.value.filter((b) => b.immer).map((b) => b.id)
}

function bearbeiten(r: RolleDto): void {
  meldung.value = ''
  fehler.value = ''
  formularFuer.value = r.id
  name.value = r.titel
  beschreibung.value = r.beschreibung
  aktiv.value = r.aktiv !== false
  rechte.value = [...r.berechtigungen]
}

async function speichern(): Promise<void> {
  const id = formularFuer.value
  if (id === null) return
  const anzeigename = name.value.trim()
  if (!anzeigename) {
    fehler.value = 'Bitte einen Namen eingeben.'
    return
  }
  speichernLaufend.value = true
  fehler.value = ''
  try {
    if (id === '') {
      await apiFetch('/api/rollen', {
        method: 'POST',
        body: {
          id: schluesselAus(anzeigename),
          name: anzeigename,
          beschreibung: beschreibung.value.trim(),
          berechtigungen: rechte.value,
        },
      })
    } else {
      await apiFetch(`/api/rollen/${id}`, {
        method: 'PATCH',
        body: {
          name: anzeigename,
          beschreibung: beschreibung.value.trim(),
          ...(istBasisRolle(id) ? {} : { aktiv: aktiv.value }),
        },
      })
      await apiFetch(`/api/rollen/${id}/berechtigungen`, {
        method: 'PATCH',
        body: { berechtigungen: rechte.value },
      })
    }
    formularFuer.value = null
    meldung.value = `Rolle „${anzeigename}“ gespeichert.`
    await ladeDaten()
  } catch (e) {
    fehler.value = e instanceof Error ? e.message : 'Rolle konnte nicht gespeichert werden.'
  } finally {
    speichernLaufend.value = false
  }
}

async function loeschen(r: RolleDto): Promise<void> {
  if (!confirm(`Rolle „${r.titel}“ wirklich löschen?`)) return
  meldung.value = ''
  fehler.value = ''
  try {
    await apiFetch(`/api/rollen/${r.id}`, { method: 'DELETE' })
    meldung.value = `Rolle „${r.titel}“ gelöscht.`
    await ladeDaten()
  } catch (e) {
    fehler.value = e instanceof Error ? e.message : 'Rolle konnte nicht gelöscht werden.'
  }
}

onMounted(ladeDaten)
</script>

<template>
  <section class="view">
    <header class="view-head">
      <h1>Rollen &amp; Berechtigungen</h1>
      <button v-if="formularFuer === null" type="button" class="primary" @click="neueRolle">
        Neue Rolle
      </button>
    </header>

    <p class="hint">
      Rollen vergibst du unter
      <RouterLink to="/einstellungen/user">Benutzer-Verwaltung</RouterLink>. Hat jemand mehrere
      Rollen, werden die Rechte addiert.
    </p>

    <p v-if="fehler" class="fehler" role="alert">{{ fehler }}</p>
    <p v-if="meldung" class="meldung" role="status">{{ meldung }}</p>

    <div v-if="formularFuer !== null" class="card">
      <h2>{{ formularFuer === '' ? 'Neue Rolle' : `Rolle bearbeiten: ${name}` }}</h2>
      <form class="form" :aria-busy="speichernLaufend || undefined" @submit.prevent="speichern">
        <label>
          <span>Name</span>
          <input v-model="name" type="text" maxlength="100" required />
        </label>
        <label>
          <span>Beschreibung</span>
          <input v-model="beschreibung" type="text" maxlength="500" />
        </label>
        <label
          v-if="formularFuer !== '' && !istBasisRolle(formularFuer)"
          class="recht-option recht-aktiv"
        >
          <input v-model="aktiv" type="checkbox" />
          <span>Rolle ist aktiv</span>
        </label>
        <fieldset class="rechte">
          <legend>Berechtigungen</legend>
          <div class="rechte-liste">
            <label v-for="b in waehlbar" :key="b.id" class="recht-option">
              <input
                v-if="b.immer"
                type="checkbox"
                checked
                disabled
                title="Hat jeder Benutzer automatisch"
              />
              <input v-else v-model="rechte" type="checkbox" :value="b.id" />
              <span>
                {{ b.titel }}
                <small>{{ b.beschreibung }}</small>
              </span>
            </label>
          </div>
          <p v-if="nurAdmin.length > 0" class="hint">
            Nur mit der Rolle Admin: {{ nurAdmin.map((b) => b.titel).join(', ') }}.
          </p>
        </fieldset>
        <div class="form-actions">
          <button type="button" :disabled="speichernLaufend" @click="formularFuer = null">
            Abbrechen
          </button>
          <button type="submit" class="primary" :disabled="speichernLaufend">
            {{ speichernLaufend ? 'Speichere …' : 'Speichern' }}
          </button>
        </div>
      </form>
    </div>

    <p v-if="laden && rollen.length === 0" class="hint">Lade …</p>
    <div v-else class="rollen-liste">
      <article v-for="r in rollen" :key="r.id" class="card rolle-karte">
        <h2>
          {{ r.titel }}
          <span v-if="r.aktiv === false" class="badge danger">inaktiv</span>
        </h2>
        <p class="hint">{{ r.beschreibung }}</p>
        <p v-if="istAdminRolle(r.id)">Hat immer alle Rechte und kann nicht geändert werden.</p>
        <ul v-else>
          <li v-for="b in r.berechtigungen" :key="b">{{ rollenStore.berechtigungTitel(b) }}</li>
        </ul>
        <div v-if="!istAdminRolle(r.id)" class="rolle-aktionen">
          <button type="button" @click="bearbeiten(r)">Bearbeiten</button>
          <button v-if="!istBasisRolle(r.id)" type="button" class="danger" @click="loeschen(r)">
            Löschen
          </button>
        </div>
      </article>
    </div>
  </section>
</template>

<style scoped>
.rollen-liste {
  display: grid;
  gap: 1rem;
  grid-template-columns: repeat(auto-fill, minmax(min(280px, 100%), 1fr));
}
.rolle-karte {
  display: flex;
  flex-direction: column;
  margin: 0;
}
.rolle-karte h2 {
  margin: 0 0 0.25rem;
  font-size: 1.1rem;
}
.rolle-karte ul {
  margin: 0.5rem 0 1rem;
  padding-left: 1.1rem;
  font-size: 0.9rem;
}
.rolle-aktionen {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-top: auto;
}
.rechte {
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 0.75rem 1rem 1rem;
  min-width: 0;
}
.rechte legend {
  padding: 0 0.35rem;
  font-size: 0.9rem;
  color: var(--text-muted);
}
.rechte-liste {
  display: grid;
  gap: 0.6rem 1.25rem;
  grid-template-columns: repeat(auto-fill, minmax(min(260px, 100%), 1fr));
}
.recht-option {
  display: flex;
  flex-direction: row;
  align-items: flex-start;
  gap: 0.5rem;
}
.recht-option input {
  width: auto;
  margin-top: 0.2rem;
}
.recht-option small {
  display: block;
  color: var(--text-muted);
}
.meldung {
  background: var(--success-bg);
  color: var(--success-text);
  padding: 0.75rem 1rem;
  border-radius: 6px;
}
</style>
