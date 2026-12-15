/**
 * Central help system: maps every route to the i18n key of its explanation.
 *
 * The help is no longer a small badge inside each page; one help button in
 * the top bar opens the explanation for the current route. A page that wants
 * to add more detail (e.g. the settings hub lists every menu point) registers
 * extra sections via `useSeitenHilfe`.
 *
 * Routes without an entry still get the help panel, it then shows a general
 * hint and the link to "Erste Schritte".
 */
export const HILFE_TEXTE: Readonly<Record<string, string>> = {
  dashboard: 'view.dashboard.be',
  artikel: 'view.artikel.be',
  buchungen: 'view.buchung.be',
  'buchung-neu': 'view.buchung.form.be',
  standorte: 'view.standort.be',
  einstellungen: 'app.hilfe.einstellungen',
  'einstellungen-account': 'view.account.be',
  'einstellungen-benachrichtigengs': 'view.benach.be',
  'einstellungen-general': 'view.general.be',
  'einstellungen-darstellung': 'view.erscheinung.be',
  'einstellungen-api-keys': 'view.apiKeys.hint',
  'einstellungen-user': 'view.user.be',
  'einstellungen-rollen': 'view.rollen.be',
  'einstellungen-artikel-typen': 'view.artikelTypen.hint',
  'einstellungen-akku-typen': 'view.akkuTypen.hint',
  'einstellungen-kommissionen': 'view.kommissionen.hint',
  'einstellungen-artikel-kataloge': 'view.artikelKataloge.be',
  'einstellungen-mindestbestand': 'view.mindestbestand.be',
  'einstellungen-hersteller': 'view.hersteller.hint',
  'einstellungen-inventur': 'view.inventur.hint',
  'einstellungen-inventur-archiv': 'view.inventurArchiv.be',
  'einstellungen-backup': 'view.backup.intro',
  'einstellungen-geraet': 'view.geraet.intro',
  'einstellungen-entwicklung': 'view.development.intro',
  import: 'view.import.be',
  etiketten: 'view.barcode.be',
  akkutausch: 'view.akkutausch.be',
}

/** One extra help section a page can add (already translated). */
export type HilfeAbschnitt = {
  titel: string
  text: string
}

export function hilfeSchluessel(routeName: unknown): string | null {
  if (typeof routeName !== 'string') return null
  return HILFE_TEXTE[routeName] ?? null
}
