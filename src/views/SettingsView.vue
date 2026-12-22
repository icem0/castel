<script setup lang="ts">
// The settings hub is now a pure directory: every menu point links to its own
// page (inline forms moved to Account / Benachrichtigeng / General pages).
//
// Two navigation aids are built in:
//   - A live filter at the very top: typing narrows the menu points in real
//     time (label, explanation and category title are searched).
//   - The explanation of every visible menu point is listed in the central
//     help panel (help button in the top bar, see `useSeitenHilfe`).
//
// Permission visibility stays client-side (`auth.hat`); the router gate keeps
// direct calls safe, the menu just does not show points the user cannot open.

import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'
import { useSettingsStore } from '../stores/settings'
import { useAuthStore } from '../stores/auth'
import AppIcon from '../components/AppIcon.vue'
import { useSeitenHilfe } from '../composables/useSeitenHilfe'

const { t } = useI18n()
const settings = useSettingsStore()
const auth = useAuthStore()

// Test hook: a mounted SettingsView can be seeded with an initial search
// query; typing into the input afterwards works as usual in the app.
const props = defineProps<{
  initialQuery?: string
}>()

type MenuItem = {
  to: string
  icon: string
  labelKey: string
  infoKey: string
  darf?: () => boolean
}

const menus: Array<{ titleKey: string; icon: string; items: MenuItem[] }> = [
  {
    titleKey: 'view.settings.personal',
    icon: 'account',
    items: [
      {
        to: '/einstellungen/account',
        icon: 'account',
        labelKey: 'view.settings.account',
        infoKey: 'view.settings.menu.info.account',
      },
      {
        to: '/passwort-aendern',
        icon: 'passwort',
        labelKey: 'view.settings.passwortAendern',
        infoKey: 'view.settings.menu.info.passwortAendern',
      },
      {
        to: '/info',
        icon: 'info',
        labelKey: 'view.settings.ersteSchritte',
        infoKey: 'view.settings.menu.info.ersteSchritte',
      },
    ],
  },
  {
    titleKey: 'view.settings.benachrichtigungen',
    icon: 'notifications',
    items: [
      {
        to: '/einstellungen/benachrichtigengs',
        icon: 'notifications',
        labelKey: 'view.settings.benachConfig',
        infoKey: 'view.settings.menu.info.benach',
      },
      {
        to: '/einstellungen/mindestbestand',
        icon: 'mindestbestand',
        labelKey: 'view.settings.mindestbestandPanel',
        infoKey: 'view.settings.menu.info.mindestbestandPanel',
      },
    ],
  },
  {
    titleKey: 'view.settings.lager',
    icon: 'standorte',
    items: [
      {
        to: '/standorte',
        icon: 'standorte',
        labelKey: 'view.standort.h1',
        infoKey: 'view.settings.menu.info.standorte',
        darf: () => auth.hat('standort.schreiben'),
      },
    ],
  },
  {
    titleKey: 'view.settings.analyse',
    icon: 'inventur',
    items: [
      {
        to: '/einstellungen/inventur',
        icon: 'inventur',
        labelKey: 'view.inventur.h1',
        infoKey: 'view.settings.menu.info.inventur',
        darf: () => auth.hat('inventur.lesen'),
      },
      {
        to: '/einstellungen/inventur/archiv',
        icon: 'archiv',
        labelKey: 'view.settings.inventurArchiv',
        infoKey: 'view.settings.menu.info.inventurArchiv',
        darf: () => auth.hat('inventur.lesen'),
      },
    ],
  },
  {
    titleKey: 'view.settings.werkzeuge',
    icon: 'tools',
    items: [
      {
        to: '/akkutausch',
        icon: 'akkutausch',
        labelKey: 'view.akkutausch.h1',
        infoKey: 'view.settings.menu.info.akkutausch',
        darf: () => settings.settings.akkutauschAktiv,
      },
      {
        to: '/etiketten',
        icon: 'etiketten',
        labelKey: 'view.barcode.h1',
        infoKey: 'view.settings.menu.info.etiquetters',
        darf: () => auth.hat('etikett.drucken'),
      },
      {
        to: '/import',
        icon: 'import',
        labelKey: 'view.settings.csvImport',
        infoKey: 'view.settings.menu.info.csvImport',
        darf: () => auth.hat('import.fuehren'),
      },
    ],
  },
  {
    titleKey: 'view.settings.stammdaten',
    icon: 'stammdaten',
    items: [
      {
        to: '/einstellungen/artikel-typen',
        icon: 'artikelTypen',
        labelKey: 'view.artikelTypen.h1',
        infoKey: 'view.settings.menu.info.artikelTypen',
        darf: () => auth.hat('stammdaten.verwalten'),
      },
      {
        to: '/einstellungen/akku-typen',
        icon: 'akkuTypen',
        labelKey: 'view.akkuTypen.h1',
        infoKey: 'view.settings.menu.info.akkuTypen',
        darf: () => auth.hat('stammdaten.verwalten') && settings.settings.akkutauschAktiv,
      },
      {
        to: '/einstellungen/kommissionen',
        icon: 'kommission',
        labelKey: 'view.kommissionen.h1',
        infoKey: 'view.settings.menu.info.kommissionen',
        darf: () => auth.hat('stammdaten.verwalten'),
      },
      {
        to: '/einstellungen/hersteller',
        icon: 'hersteller',
        labelKey: 'view.hersteller.h1',
        infoKey: 'view.settings.menu.info.hersteller',
        darf: () => auth.hat('stammdaten.verwalten'),
      },
      {
        to: '/einstellungen/artikel-kataloge',
        icon: 'katalog',
        labelKey: 'view.settings.artikelKataloge',
        infoKey: 'view.settings.menu.info.artikelKataloge',
        darf: () => auth.hat('katalog.lesen'),
      },
    ],
  },
  {
    titleKey: 'view.settings.administration',
    icon: 'administration',
    items: [
      {
        to: '/einstellungen/general',
        icon: 'allgemein',
        labelKey: 'view.settings.general',
        infoKey: 'view.settings.menu.info.general',
        darf: () => auth.hat('globalEinstellung'),
      },
      {
        to: '/einstellungen/darstellung',
        icon: 'erscheinung',
        labelKey: 'view.erscheinung.h1',
        infoKey: 'view.settings.menu.info.darstellung',
        darf: () => auth.hat('globalEinstellung'),
      },
      {
        to: '/einstellungen/user',
        icon: 'benutzer',
        labelKey: 'view.settings.benutzerVerwaltung',
        infoKey: 'view.settings.menu.info.benutzerVerwaltung',
        darf: () => auth.hat('benutzer.verwalten'),
      },
      {
        to: '/einstellungen/rollen',
        icon: 'rollen',
        labelKey: 'view.settings.rollenVerwaltung',
        infoKey: 'view.settings.menu.info.rollenVerwaltung',
        darf: () => auth.hat('benutzer.verwalten'),
      },
      {
        to: '/einstellungen/entwicklung',
        icon: 'entwicklung',
        labelKey: 'view.settings.entwicklung',
        infoKey: 'view.settings.menu.info.entwicklung',
        darf: () => auth.hat('entwicklung'),
      },
    ],
  },
  {
    titleKey: 'view.settings.daten',
    icon: 'daten',
    items: [
      {
        to: '/einstellungen/geraet',
        icon: 'geraet',
        labelKey: 'view.settings.geraet',
        infoKey: 'view.settings.menu.info.geraet',
      },
      {
        to: '/einstellungen/backup',
        icon: 'backup',
        labelKey: 'view.settings.backup',
        infoKey: 'view.settings.menu.info.backup',
        darf: () => auth.hat('backup.verwalten'),
      },
      {
        to: '/einstellungen/api-keys',
        icon: 'apiKey',
        labelKey: 'view.settings.apiKeys',
        infoKey: 'view.settings.menu.info.apiKeys',
        darf: () => auth.hat('apiKey.verwalten'),
      },
    ],
  },
]

function darfs(menu: MenuItem): boolean {
  return menu.darf?.() ?? true
}

function matches(menu: MenuItem, sectionTitleKey: string, query: string): boolean {
  const haystack = [t(menu.labelKey), t(menu.infoKey), t(sectionTitleKey)].join(' ').toLowerCase()
  return haystack.includes(query)
}

// Central help: one section per menu point the user may open.
useSeitenHilfe(() =>
  menus.flatMap((s) =>
    s.items.filter(darfs).map((m) => ({ titel: t(m.labelKey), text: t(m.infoKey) })),
  ),
)

const menuQuery = ref(props.initialQuery ?? '')

const angeigt = computed(() => {
  const q = menuQuery.value.trim().toLowerCase()
  const out: Array<{ titleKey: string; icon: string; items: MenuItem[] }> = []
  for (const s of menus) {
    const visible = s.items.filter(darfs)
    if (visible.length === 0) continue
    if (q === '' || t(s.titleKey).toLowerCase().includes(q)) {
      out.push({ titleKey: s.titleKey, icon: s.icon, items: visible })
      continue
    }
    const hits = visible.filter((m) => matches(m, s.titleKey, q))
    if (hits.length > 0) out.push({ titleKey: s.titleKey, icon: s.icon, items: hits })
  }
  return out
})
</script>

<template>
  <section class="view">
    <header class="view-head">
      <h1>{{ t('view.settings.h1') }}</h1>
    </header>

    <label class="menu-search">
      <input
        v-model="menuQuery"
        type="search"
        :aria-label="t('view.settings.menu.suche')"
        :placeholder="t('view.settings.menu.suche')"
      />
    </label>

    <p v-if="angeigt.length === 0" class="hint">{{ t('view.settings.menu.leer') }}</p>

    <template v-for="s in angeigt" :key="s.titleKey">
      <h2 class="menu-section">
        <AppIcon :name="s.icon" />
        {{ t(s.titleKey) }}
      </h2>
      <div class="card quick-links">
        <div v-for="m in s.items" :key="m.to" class="menu-row">
          <RouterLink :to="m.to">
            <span class="icon-tile"><AppIcon :name="m.icon" /></span>{{ t(m.labelKey) }}
          </RouterLink>
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.quick-links {
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
  padding: 0.4rem 0.5rem;
}
.menu-row {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding-right: 0.35rem;
  border-radius: var(--radius-sm, 6px);
  transition: background-color 0.15s ease-out;
}
.menu-row:hover {
  background: var(--accent-bg, rgba(99, 102, 241, 0.08));
}
.menu-row a,
.menu-row button {
  flex: 1;
  display: inline-flex;
  align-items: center;
  gap: 0.75rem;
  padding: 0.5rem 0.6rem;
  font-weight: 500;
  color: var(--text-strong, inherit);
  border-radius: inherit;
}
.menu-section {
  display: flex;
  align-items: center;
  color: var(--text-muted);
  font-size: var(--fs-sm);
  font-weight: 600;
  letter-spacing: 0.01em;
  margin: 1.5rem 0 0.5rem 0.25rem;
}
.menu-section .app-icon {
  color: var(--accent-text);
}
.menu-search {
  display: block;
  margin-bottom: 0.85rem;
}
.menu-search input {
  width: 100%;
  max-width: 26rem;
  box-sizing: border-box;
  padding: 0.6rem 0.85rem;
  border-radius: var(--radius-sm);
  background: var(--bg-input, transparent);
  border: 1px solid var(--border, #ccc);
  transition: border-color 0.15s ease-out;
}
.menu-search input:focus-visible {
  outline: none;
  border-color: var(--accent-border, #6366f1);
}
</style>
