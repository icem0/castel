// Rollen und Berechtigungen im Client.
//
// Der Server ist die einzige Quelle der Wahrheit für die *Daten* (die
// Matrix mit Beschreibungen kommt von GET /api/rollen und wird in
// `src/stores/rollen.ts` gecacht). Die TypeScript-Typen und Hilfsfunktionen
// leben hier im Client, damit der PWA-Build unabhängig vom Server-Paket
// funktioniert.
//
// Die Berechtigungs-IDs müssen mit `server/src/domain/rollen.ts` identisch
// sein — das sichert der Drift-Test
// `src/domain/__tests__/rollen-drift.test.ts` (liest die Server-Datei als
// Text und vergleicht die ID-Listen).

/** Roles shipped with the app. Admins can add more, those exist only on the server. */
export const ROLLEN = [
  'user',
  'lagerist',
  'nur-lesen',
  'buchhaltung',
  'lagerleitung',
  'admin',
] as const
export type StandardRolle = (typeof ROLLEN)[number]
/** Role id; any role of the server, see `stores/rollen.ts`. */
export type Rolle = string

export const PERMISSIONS = [
  // ---------- Lesen ----------
  'artikel.lesen',
  'standort.lesen',
  'mindestbestand.lesen',
  'katalog.lesen',
  // ---------- Schreiben (Lager) ----------
  'artikel.schreiben',
  'artikel.loeschen',
  'standort.schreiben',
  'standort.loeschen',
  'mindestbestand.schreiben',
  'buchung.erstellen',
  'buchung.storno',
  'kommission.beitragen',
  'etikett.drucken',
  'geraet.lokal',
  // ---------- Administration ----------
  'einkaufspreis',
  'stammdaten.verwalten',
  'akkutausch.verwalten',
  'globalEinstellung',
  'benutzer.verwalten',
  'backup.verwalten',
  'import.fuehren',
  'apiKey.verwalten',
  'entwicklung',
  'inventur.stichtag',
  'inventur.lesen',
  'inventur.erstellen',
  'inventur.abschliessen',
  'inventur.export',
] as const
export type Permission = (typeof PERMISSIONS)[number]

const USER_BEREECHTIGUNGEN: readonly Permission[] = [
  'artikel.lesen',
  'standort.lesen',
  'mindestbestand.lesen',
  'katalog.lesen',
  'buchung.erstellen',
  'buchung.storno',
  'kommission.beitragen',
  'etikett.drucken',
  'geraet.lokal',
]

const LAGERIST_BEREECHTIGUNGEN: readonly Permission[] = [
  ...USER_BEREECHTIGUNGEN,
  'artikel.schreiben',
  'artikel.loeschen',
  'standort.schreiben',
  'mindestbestand.schreiben',
  'inventur.stichtag',
  'inventur.lesen',
  'inventur.erstellen',
  'inventur.abschliessen',
  'inventur.export',
]

const NUR_LESEN_BEREECHTIGUNGEN: readonly Permission[] = [
  'artikel.lesen',
  'standort.lesen',
  'mindestbestand.lesen',
  'katalog.lesen',
  'geraet.lokal',
]

const BUCHHALTUNG_BEREECHTIGUNGEN: readonly Permission[] = [
  'artikel.lesen',
  'standort.lesen',
  'mindestbestand.lesen',
  'katalog.lesen',
  'geraet.lokal',
  'einkaufspreis',
  'inventur.lesen',
  'inventur.export',
]

const LAGERLEITUNG_BEREECHTIGUNGEN: readonly Permission[] = [
  ...LAGERIST_BEREECHTIGUNGEN,
  'standort.loeschen',
  'einkaufspreis',
  'stammdaten.verwalten',
  'akkutausch.verwalten',
  'import.fuehren',
]

const ADMIN_BEREECHTIGUNGEN: readonly Permission[] = PERMISSIONS

export const ROLLEN_BEREECHTIGUNGEN: Record<StandardRolle, readonly Permission[]> = {
  user: USER_BEREECHTIGUNGEN,
  lagerist: LAGERIST_BEREECHTIGUNGEN,
  'nur-lesen': NUR_LESEN_BEREECHTIGUNGEN,
  buchhaltung: BUCHHALTUNG_BEREECHTIGUNGEN,
  lagerleitung: LAGERLEITUNG_BEREECHTIGUNGEN,
  admin: ADMIN_BEREECHTIGUNGEN,
}

export interface RollenInfo {
  titel: string
  beschreibung: string
  rechte: readonly string[]
}

export const ROLLEN_INFO: Record<StandardRolle, RollenInfo> = {
  user: {
    titel: 'User',
    beschreibung:
      'Basiszugriff: Artikel und Standorte lesen, Bestaende buchen, eigene Buchungen stornieren, Kommissionen beitragen.',
    rechte: [
      'Artikel, Standorte und Mindestbestand lesen',
      'Buchungen anlegen und stornieren',
      'Kommissionen beitragen',
      'Etiketten drucken',
    ],
  },
  lagerist: {
    titel: 'Lagerist',
    beschreibung:
      'Zusaetzlich zu User: Artikelstammdaten und Standorte pflegen, Mindestbestand je Artikel und Standort konfigurieren.',
    rechte: [
      'Artikel anlegen und bearbeiten (ohne Einkaufspreis)',
      'Artikel loeschen',
      'Standorte anlegen, umbenennen und archivieren',
      'Mindestbestand je Artikel und Standort setzen',
    ],
  },
  'nur-lesen': {
    titel: 'Nur lesen',
    beschreibung: 'Bestand, Artikel und Buchungen ansehen, nichts ändern.',
    rechte: ['Artikel, Bestände und Buchungen ansehen'],
  },
  buchhaltung: {
    titel: 'Buchhaltung',
    beschreibung: 'Lesen, Einkaufspreise sehen, Inventur einsehen und exportieren.',
    rechte: [
      'Artikel, Bestände und Buchungen ansehen',
      'Einkaufspreise sehen',
      'Inventur einsehen und exportieren',
    ],
  },
  lagerleitung: {
    titel: 'Lagerleitung',
    beschreibung:
      'Alles rund ums Lager inklusive Preise, Stammdaten, Akkutausch und Import, ohne Benutzer und Backup.',
    rechte: ['Alles, was der Lagerist darf', 'Preise, Stammdaten, Akkutausch und Import'],
  },
  admin: {
    titel: 'Admin',
    beschreibung:
      'Voller Zugriff: alle Rechte der uebrigen Rollen plus Stammdaten, Preise, Akkutausch, Benutzerverwaltung, Backup und Import.',
    rechte: [
      'Alles, was User und Lagerist duerfen',
      'Einkaufspreise und Lieferantenrabatte sehen und pflegen',
      'Stammdaten, Akkutausch und globale Einstellungen verwalten',
      'Benutzer verwalten, Backup/Restore, CSV-Import, API-Keys',
    ],
  },
}

export interface BerechtigungInfo {
  titel: string
  beschreibung: string
}

export const BERECHTIGUNG_INFO: Record<Permission, BerechtigungInfo> = {
  'artikel.lesen': { titel: 'Artikel lesen', beschreibung: 'Artikelstammdaten ansehen.' },
  'artikel.schreiben': {
    titel: 'Artikel schreiben',
    beschreibung: 'Artikel anlegen und bearbeiten — ohne Einkaufspreis.',
  },
  'artikel.loeschen': {
    titel: 'Artikel loeschen',
    beschreibung: 'Artikel endgueltig loeschen (mit Buchungen nur per Storno moeglich).',
  },
  'standort.lesen': { titel: 'Standorte lesen', beschreibung: 'Lager und Standorte ansehen.' },
  'standort.schreiben': {
    titel: 'Standorte schreiben',
    beschreibung: 'Standorte anlegen, umbenennen und archivieren.',
  },
  'standort.loeschen': {
    titel: 'Standorte loeschen',
    beschreibung: 'Standorte endgueltig loeschen.',
  },
  'mindestbestand.lesen': {
    titel: 'Mindestbestand lesen',
    beschreibung: 'Mindestbestand-Panel und Alarm beobachten.',
  },
  'mindestbestand.schreiben': {
    titel: 'Mindestbestand schreiben',
    beschreibung: 'Mindestbestand je Artikel und Standort setzen.',
  },
  'buchung.erstellen': {
    titel: 'Buchen',
    beschreibung: 'Bestaende buchen (Ein-/Auslagerung, Umlagerung, Inventur).',
  },
  'buchung.storno': { titel: 'Stornieren', beschreibung: 'Buchungen stornieren.' },
  'kommission.beitragen': {
    titel: 'Kommissionen beitragen',
    beschreibung: 'Neue Kommissionen zur globalen Liste beitragen.',
  },
  'etikett.drucken': {
    titel: 'Etiketten drucken',
    beschreibung: 'Etiketten und Barcodes erzeugen.',
  },
  'katalog.lesen': {
    titel: 'Kataloge lesen',
    beschreibung: 'Artikel-Kataloge und Lieferantenlisten ansehen.',
  },
  'geraet.lokal': {
    titel: 'Lokaler Speicher',
    beschreibung: 'Einstellungen und den lokalen Gerätespeicher verwalten.',
  },
  einkaufspreis: {
    titel: 'Einkaufspreis',
    beschreibung: 'Vertrauliche Einkaufspreise und Lieferantenrabatte sehen und pflegen.',
  },
  'stammdaten.verwalten': {
    titel: 'Stammdaten verwalten',
    beschreibung: 'Lieferanten, Artikel-/Akku-Typen und die Kommissionen-Liste pflegen.',
  },
  'akkutausch.verwalten': {
    titel: 'Akkutausch verwalten',
    beschreibung: 'Netzteile, Projektakkus, Puffer und Bestellungen des Akkutausches pflegen.',
  },
  globalEinstellung: {
    titel: 'Globale Einstellungen',
    beschreibung: 'Standard-Standort, Firmenname, Barcode-Format und Typenlisten pflegen.',
  },
  'benutzer.verwalten': {
    titel: 'Benutzer verwalten',
    beschreibung: 'Benutzer anlegen, Rollen und Passwoerter pflegen.',
  },
  'backup.verwalten': { titel: 'Backup', beschreibung: 'Backups erstellen und wiederherstellen.' },
  'import.fuehren': { titel: 'CSV-Import', beschreibung: 'CSV-Import ausfuehren.' },
  'apiKey.verwalten': {
    titel: 'API-Keys',
    beschreibung: 'API-Keys fuer die Agenten-API verwalten.',
  },
  entwicklung: {
    titel: 'Entwicklung',
    beschreibung: 'Entwicklermenue, Geraete-Reset und Buchungs-Bulk-Delete.',
  },
  'inventur.stichtag': {
    titel: 'Inventur-Stichtag',
    beschreibung: 'Inventur-Stichtag und Erinnerungs-Vorlauf in den Einstellungen setzen.',
  },
  'inventur.lesen': {
    titel: 'Inventur lesen',
    beschreibung: 'Inventur-Stand, Liste „Artikel ohne Inventur" und Archiv einsehen.',
  },
  'inventur.erstellen': {
    titel: 'Inventur erstellen',
    beschreibung: 'Inventur-Buchung anlegen und „Inventurwert setzen" für Restbestände.',
  },
  'inventur.abschliessen': {
    titel: 'Inventur abschließen',
    beschreibung: 'Stichtag abschließen und Bestands-Snapshot für die Buchhaltung einfrieren.',
  },
  'inventur.export': {
    titel: 'Inventur exportieren',
    beschreibung:
      'PDF/CSV für die Buchhaltung erzeugen (Preisspalten benötigen zusätzlich Einkaufspreis).',
  },
}

export function istRolle(value: unknown): value is Rolle {
  return typeof value === 'string' && value.length > 0
}

export function istBerechtigung(value: unknown): value is Permission {
  return typeof value === 'string' && (PERMISSIONS as readonly string[]).includes(value)
}

export function normalisiereRollen(input: unknown): Rolle[] {
  const rohen: string[] = Array.isArray(input)
    ? input.filter((r): r is string => typeof r === 'string')
    : typeof input === 'string'
      ? [input]
      : []

  const bekannt = rohen.filter(istRolle)
  if (bekannt.includes('admin')) return ['admin']

  // No implicit `user`: a role may also allow less (e.g. "Nur lesen").
  return bekannt.length > 0 ? [...new Set(bekannt)] : ['user']
}

/** Rights of a shipped role; roles that only the server knows count as empty. */
function rechteVon(rolle: Rolle): readonly Permission[] {
  return istStandardRolle(rolle) ? ROLLEN_BEREECHTIGUNGEN[rolle] : []
}

export function istStandardRolle(rolle: string): rolle is StandardRolle {
  return (ROLLEN as readonly string[]).includes(rolle)
}

export function istAdmin(rollen: readonly Rolle[] | undefined | null): boolean {
  return !!rollen && rollen.includes('admin')
}

export function berechtigungenFuer(rollen: readonly Rolle[] | undefined | null): Permission[] {
  if (!rollen || rollen.length === 0) return []
  if (istAdmin(rollen)) return [...PERMISSIONS]
  const set = new Set<Permission>()
  for (const rolle of rollen) {
    for (const p of rechteVon(rolle)) set.add(p)
  }
  return PERMISSIONS.filter((p) => set.has(p))
}

export function hatBerechtigung(
  rollen: readonly Rolle[] | undefined | null,
  berechtigung: Permission,
): boolean {
  if (istAdmin(rollen)) return true
  if (!rollen) return false
  return rollen.some((rolle) => rechteVon(rolle).includes(berechtigung))
}

export function legacyRolle(rollen: readonly Rolle[]): 'admin' | 'user' {
  return istAdmin(rollen) ? 'admin' : 'user'
}
