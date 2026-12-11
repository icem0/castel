// Article proof printout (Nachweis): PDF with date, tool version and, per
// article, article number, internal id, stock and minimum stock of the main
// warehouse. Photo and type are intentionally left out.
// jsPDF is imported lazily so the bundle is only loaded on export.

import { i18n } from '../../i18n'
import { ladePdfLogo, zeichnePdfLogo } from '../branding/branding'
import { version } from '../../version'

export interface NachweisZeile {
  titel: string
  /** Article number as shown to users (supplier order number). */
  artikelnummer: string | null
  /** Internal UUID of the article. */
  id: string
  bestand: number
  /** 0 = no minimum stock configured. */
  mindestbestand: number
}

export interface NachweisOptions {
  zeilen: NachweisZeile[]
  /** Name of the main warehouse the figures refer to. */
  standortName: string
  /** Injectable for tests. */
  jetzt?: Date
}

function msg(key: string, named?: Record<string, unknown>): string {
  return named === undefined ? i18n.global.t(key) : i18n.global.t(key, named)
}

/** Date + time in the local timezone, e.g. `30.11.2026 14:05`. */
export function formatDatum(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export async function erzeugeNachweisPdf(opts: NachweisOptions): Promise<Blob> {
  const { jsPDF } = await import('jspdf')
  const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' })
  // Server-wide PDF logo (admin "Darstellung"), top-right on the first page.
  zeichnePdfLogo(doc, await ladePdfLogo())
  const jetzt = opts.jetzt ?? new Date()
  const left = 12
  const bottom = doc.internal.pageSize.height - 18

  // Column x-offsets: title, article number, internal id, stock, minimum.
  const cols = { titel: left, nr: 95, id: 140, bestand: 245, min: 275 }

  let y = 18
  doc.setFontSize(16)
  doc.setFont('helvetica', 'bold')
  doc.text(msg('view.artikel.nachweis.titel'), left, y)
  y += 7
  doc.setFont('helvetica', 'normal')
  doc.setFontSize(10)
  doc.text(msg('view.artikel.nachweis.datum', { zeit: formatDatum(jetzt) }), left, y)
  y += 5
  doc.text(msg('view.artikel.nachweis.version', { version: `v${version}` }), left, y)
  y += 5
  doc.text(msg('view.artikel.nachweis.standort', { name: opts.standortName }), left, y)
  y += 5
  doc.text(msg('view.artikel.nachweis.anzahl', { n: opts.zeilen.length }), left, y)
  y += 9

  const kopf = (): void => {
    doc.setFont('helvetica', 'bold')
    doc.setFontSize(9)
    doc.text(msg('view.artikel.nachweis.spalten.titel'), cols.titel, y)
    doc.text(msg('view.artikel.nachweis.spalten.artikelnummer'), cols.nr, y)
    doc.text(msg('view.artikel.nachweis.spalten.id'), cols.id, y)
    doc.text(msg('view.artikel.nachweis.spalten.bestand'), cols.bestand, y, { align: 'right' })
    doc.text(msg('view.artikel.nachweis.spalten.mindestbestand'), cols.min, y, { align: 'right' })
    y += 2
    doc.line(left, y, 285, y)
    y += 4
    doc.setFont('helvetica', 'normal')
    doc.setFontSize(8)
  }
  kopf()

  for (const z of opts.zeilen) {
    const titelZeilen = doc.splitTextToSize(z.titel, cols.nr - cols.titel - 3) as string[]
    const hoehe = Math.max(titelZeilen.length, 1) * 3.6
    if (y + hoehe > bottom) {
      doc.addPage()
      y = 18
      kopf()
    }
    doc.text(titelZeilen, cols.titel, y)
    doc.text(z.artikelnummer ?? '–', cols.nr, y)
    doc.text(z.id, cols.id, y)
    doc.text(String(z.bestand), cols.bestand, y, { align: 'right' })
    doc.text(z.mindestbestand > 0 ? String(z.mindestbestand) : '–', cols.min, y, {
      align: 'right',
    })
    y += hoehe + 1.2
  }

  // Footer on every page: date, version, page X of Y.
  const total = (doc.internal as unknown as { getNumberOfPages: () => number }).getNumberOfPages()
  for (let i = 1; i <= total; i++) {
    doc.setPage(i)
    doc.setFontSize(8)
    doc.text(
      msg('view.artikel.nachweis.fusszeile', {
        zeit: formatDatum(jetzt),
        version: `v${version}`,
        seite: i,
        gesamt: total,
      }),
      left,
      doc.internal.pageSize.height - 8,
    )
  }
  return doc.output('blob')
}

/** Create the PDF and download it (client side). */
export async function downloadNachweisPdf(opts: NachweisOptions): Promise<void> {
  const blob = await erzeugeNachweisPdf(opts)
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  const j = opts.jetzt ?? new Date()
  a.download = `artikel-nachweis-${j.toISOString().slice(0, 10)}.pdf`
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}
