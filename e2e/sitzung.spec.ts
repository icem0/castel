// "Remember device": a device whose JWT expired (weekend, phone in the
// drawer) must come back signed in without the password — the PWA trades
// the refresh cookie for a new JWT. Only a session the server refuses
// (logout) leads back to the login screen.

import { expect, test } from '@playwright/test'
import { ADMIN, neuerClient } from './helpers.ts'

/** A JWT-shaped token that expired an hour ago (signature irrelevant: rejected). */
function abgelaufenesJwt(): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const exp = Math.floor(Date.now() / 1000) - 3600
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: 'x', exp })}.abgelaufen`
}

test.describe('Sitzung / Gerät merken', () => {
  test('abgelaufenes JWT wird beim Öffnen still erneuert, kein erneuter Login', async ({
    browser,
  }) => {
    const page = await neuerClient(browser, ADMIN)
    const cookies = await page.context().cookies()
    const refresh = cookies.find((c) => c.name === 'castel_refresh')
    expect(refresh, 'refresh cookie set').toBeTruthy()
    // Remembered device: persistent cookie, not a browser-session cookie.
    expect(refresh!.expires).toBeGreaterThan(Date.now() / 1000 + 30 * 24 * 3600)

    const abgelaufen = abgelaufenesJwt()
    await page.evaluate((t) => localStorage.setItem('castel.auth.jwt', t), abgelaufen)
    await page.goto('/buchungen')

    await expect
      .poll(() => page.evaluate(() => localStorage.getItem('castel.auth.jwt')), { timeout: 15_000 })
      .not.toBe(abgelaufen)
    await expect(page).toHaveURL(/\/buchungen/)
    await expect(page.locator('.sync-indicator')).toBeVisible()
    await page.context().close()
  })

  test('ohne „Angemeldet bleiben“ gibt es nur ein Sitzungs-Cookie', async ({ browser }) => {
    const context = await browser.newContext()
    const page = await context.newPage()
    await page.goto('/login')
    await page.locator('input[name="email"]').fill(ADMIN.email)
    await page.locator('input[name="password"]').fill(ADMIN.passwort)
    await page.locator('input[name="geraet-merken"]').uncheck()
    await page.getByRole('button', { name: 'Anmelden' }).click()
    await expect(page).not.toHaveURL(/\/login/)
    const refresh = (await context.cookies()).find((c) => c.name === 'castel_refresh')
    expect(refresh?.expires).toBe(-1)
    await context.close()
  })
})
