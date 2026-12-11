// Warehouse usability (work plan PR I): accessibility of the core pages
// and the global keyboard-wedge scanner.

import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import { ADMIN, artikelId, neuerClient } from './helpers.ts'

async function pruefeAxe(page: Page, pfad: string): Promise<void> {
  await page.goto(pfad)
  await page.waitForLoadState('networkidle')
  const ergebnis = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze()
  // Critical and serious findings fail the test; minor ones do not.
  const funde = ergebnis.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious')
  expect(
    funde.map((v) => `${v.impact} ${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
    `axe findings on ${pfad}`,
  ).toEqual([])
}

test.describe('Bedienung im Lager', () => {
  test('Kernseiten ohne kritische oder ernste axe-Funde', async ({ browser, request }) => {
    const id = await artikelId(request, 'Beispielartikel 1')
    const page = await neuerClient(browser, ADMIN)
    for (const pfad of [
      '/',
      '/scan',
      `/buchung/neu?artikelId=${id}`,
      '/buchungen',
      `/artikel/${id}`,
      '/einstellungen/kommissionen',
      '/einstellungen/inventur',
    ]) {
      await pruefeAxe(page, pfad)
    }
    await page.context().close()
  })

  test('Handscanner-Eingabe ausserhalb von Feldern oeffnet die Buchung des Artikels', async ({
    browser,
    request,
  }) => {
    const id = await artikelId(request, 'Beispielartikel 1')
    const page = await neuerClient(browser, ADMIN)
    // Wait until the item is in the local store (first sync done).
    await page.goto('/artikel')
    await expect(page.getByText('Beispielartikel 1').first()).toBeVisible()
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    // A wedge scanner types a few ms per key and ends with Enter.
    await page.keyboard.type(id, { delay: 5 })
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(new RegExp(`/buchung/neu\\?artikelId=${id}`))
    await page.context().close()
  })

  test('Unbekannter Code fuehrt in den Scan-Dialog', async ({ browser }) => {
    const page = await neuerClient(browser, ADMIN)
    await page.goto('/buchungen')
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await page.keyboard.type('UNBEKANNT-4711', { delay: 5 })
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/\/scan/)
    await expect(page.getByRole('dialog').getByText('UNBEKANNT-4711')).toBeVisible()
    await page.context().close()
  })
})
