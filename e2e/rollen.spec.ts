// Roles end to end: the admin creates an own role and assigns it, a
// read-only user sees the stock but has no way to book.

import { expect, test } from '@playwright/test'
import { ADMIN, artikelId, neuerClient, oeffneArtikel, type TestUser } from './helpers.ts'

const LESER: TestUser = {
  name: 'E2E Leser',
  email: 'betrachter@castel-e2e.test',
  passwort: 'e2e-silbermond-52',
}

test.describe('Rollen', () => {
  test('eigene Rolle anlegen und einem Benutzer geben', async ({ browser }) => {
    const page = await neuerClient(browser, ADMIN)
    await page.goto('/einstellungen/rollen')
    await page.getByRole('button', { name: 'Neue Rolle' }).click()
    await page.getByLabel('Name', { exact: true }).fill('Büro & Versand')
    await page.getByLabel(/^Buchen/).check()
    await page.getByRole('button', { name: 'Speichern' }).click()
    await expect(page.getByRole('status')).toContainText('gespeichert')

    await page.goto('/einstellungen/user')
    await page.getByRole('button', { name: 'Neuer Benutzer' }).click()
    const form = page.locator('form')
    await form.locator('input[type="email"]').fill('versand@castel-e2e.test')
    await form.locator('input[type="password"]').fill('e2e-kupferdraht-17')
    await form.getByLabel('Büro & Versand').check()
    await form.getByLabel('User', { exact: true }).uncheck()
    await form.getByRole('button', { name: 'Anlegen' }).click()

    const zeile = page.locator('tr').filter({ hasText: 'versand@castel-e2e.test' })
    await expect(zeile.locator('.badge').first()).toHaveText('Büro & Versand')
    await page.context().close()
  })

  test('„Nur lesen“ sieht den Bestand, kann aber nicht buchen', async ({ browser, request }) => {
    const login = await request.post('/api/auth/login', {
      data: { email: ADMIN.email, password: ADMIN.passwort },
    })
    const { token } = (await login.json()) as { token: string }
    const angelegt = await request.post('/api/users', {
      headers: { authorization: `Bearer ${token}` },
      data: { email: LESER.email, password: `${LESER.passwort}-einmal`, rollen: ['nur-lesen'] },
    })
    expect(angelegt.status(), await angelegt.text()).toBe(201)
    const erst = await request.post('/api/auth/login', {
      data: { email: LESER.email, password: `${LESER.passwort}-einmal` },
    })
    const erstToken = ((await erst.json()) as { token: string }).token
    await request.post('/api/auth/change-password', {
      headers: { authorization: `Bearer ${erstToken}` },
      data: { oldPassword: '', newPassword: LESER.passwort },
    })

    const snap = await request.get('/api/sync/snapshot', {
      headers: { authorization: `Bearer ${token}` },
    })
    const titel = ((await snap.json()) as { artikel: Array<{ titel: string }> }).artikel[0]!.titel
    const id = await artikelId(request, titel)

    const page = await neuerClient(browser, LESER)
    await page.goto(`/artikel/${id}`)
    await expect(page.locator('.view-head h1')).toContainText(titel, { timeout: 30_000 })
    await expect(page.getByRole('link', { name: 'Buchen' })).toHaveCount(0)
    // The form is not reachable by its address either.
    await page.goto('/buchung/neu')
    await expect(page).not.toHaveURL(/\/buchung\/neu/)
    await page.context().close()

    // The admin still has the button.
    const admin = await neuerClient(browser, ADMIN)
    await oeffneArtikel(admin, id)
    await admin.context().close()
  })
})
