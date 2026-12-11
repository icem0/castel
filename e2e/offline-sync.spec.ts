// PLAN.md step 23: two browsers with different logins, one books offline,
// goes back online, and both end up with the same stock. Each browser
// context has its own IndexedDB and outbox, just like two devices.

import { expect, test } from '@playwright/test'
import {
  ADMIN,
  LAGERIST,
  artikelId,
  artikelTitel,
  ausstehend,
  outbox,
  warteAufPush,
  bestandKarte,
  buchen,
  neuerClient,
  oeffneArtikel,
  setzeOffline,
  synchronisiereBis,
  synchronisieren,
  titelAendern,
} from './helpers.ts'

test.describe('Offline/Online-Synchronisation mit zwei Clients', () => {
  test('Offline-Buchung erscheint nach dem Reconnect beim zweiten Client', async ({
    browser,
    request,
  }) => {
    const id = await artikelId(request, 'Beispielartikel 1')
    const lagerist = await neuerClient(browser, LAGERIST)
    const admin = await neuerClient(browser, ADMIN)
    await oeffneArtikel(lagerist, id)
    await oeffneArtikel(admin, id)

    await setzeOffline(lagerist, true)
    await buchen(lagerist, 'Einlagerung', 5)

    // Offline: the booking lives only in the lagerist's IndexedDB + outbox.
    await expect(bestandKarte(lagerist)).toHaveText('5')
    expect(await ausstehend(lagerist, 'buchung')).toHaveLength(1)
    await synchronisieren(admin)
    await expect(bestandKarte(admin)).toHaveCount(0)

    // Back online: the `online` event pushes the outbox without user action.
    await setzeOffline(lagerist, false)
    await warteAufPush(lagerist, 'buchung')

    await synchronisiereBis(admin, async () => {
      await expect(bestandKarte(admin)).toHaveText('5', { timeout: 2_000 })
    })
    await expect(bestandKarte(lagerist)).toHaveText('5')
  })

  // Regression for three sync defects this spec found: the pull filtered on
  // LWW timestamps instead of the server-set `sync_am`, concurrent pushes on
  // the same pair could overwrite `bestand` with one booking missing, and the
  // device stamped its patched `bestand` row with the local clock so later
  // server rows lost the LWW comparison.
  test('gleichzeitige Offline-Buchungen beider Clients werden zusammengeführt', async ({
    browser,
    request,
  }) => {
    const id = await artikelId(request, 'Beispielartikel 2')
    const lagerist = await neuerClient(browser, LAGERIST)
    const admin = await neuerClient(browser, ADMIN)
    await oeffneArtikel(lagerist, id)
    await oeffneArtikel(admin, id)

    await setzeOffline(lagerist, true)
    await setzeOffline(admin, true)
    await buchen(lagerist, 'Einlagerung', 10)
    await buchen(admin, 'Entnahme', 3)

    // Each client only knows its own booking.
    await expect(bestandKarte(lagerist)).toHaveText('10')
    await expect(bestandKarte(admin)).toHaveText('-3')

    expect(await ausstehend(lagerist, 'buchung')).toHaveLength(1)
    expect(await ausstehend(admin, 'buchung')).toHaveLength(1)

    await setzeOffline(lagerist, false)
    await setzeOffline(admin, false)
    await warteAufPush(lagerist, 'buchung')
    await warteAufPush(admin, 'buchung')

    // Bookings are append-only: no conflict, both end up with 10 - 3 = 7.
    for (const page of [lagerist, admin]) {
      await synchronisiereBis(page, async () => {
        await expect(bestandKarte(page)).toHaveText('7', { timeout: 2_000 })
      })
    }
  })

  test('Konflikt: gleichzeitige Offline-Änderung desselben Artikels – neuere Änderung gewinnt', async ({
    browser,
    request,
  }) => {
    const id = await artikelId(request, 'Beispielartikel 3')
    const lagerist = await neuerClient(browser, LAGERIST)
    const admin = await neuerClient(browser, ADMIN)
    await oeffneArtikel(lagerist, id)
    await oeffneArtikel(admin, id)

    await setzeOffline(lagerist, true)
    await setzeOffline(admin, true)
    // The lagerist edits first, the admin later: the admin's geaendertAm is newer.
    await titelAendern(lagerist, 'Beispielartikel 3 (Lagerist)')
    await titelAendern(admin, 'Beispielartikel 3 (Admin)')

    expect(await ausstehend(lagerist, 'artikel')).toHaveLength(1)
    expect(await ausstehend(admin, 'artikel')).toHaveLength(1)

    // The newer change reaches the server first ...
    await setzeOffline(admin, false)
    await warteAufPush(admin, 'artikel')
    expect((await outbox(admin)).filter((o) => o.lastError)).toEqual([])

    // ... then the older one arrives and is rejected as a conflict
    // (last writer wins on geaendertAm) instead of overwriting the server.
    await setzeOffline(lagerist, false)
    await expect
      .poll(async () => (await outbox(lagerist)).find((o) => o.entity === 'artikel')?.lastError, {
        timeout: 30_000,
      })
      .toMatch(/^CONFLICT/)

    // The lagerist's client converges to the winning version.
    await synchronisiereBis(lagerist, async () => {
      await expect(artikelTitel(lagerist)).toContainText('Beispielartikel 3 (Admin)', {
        timeout: 2_000,
      })
    })

    await synchronisieren(admin)
    await expect(artikelTitel(admin)).toContainText('Beispielartikel 3 (Admin)')

    // The server kept the newer version.
    expect(await artikelId(request, 'Beispielartikel 3 (Admin)')).toBe(id)
  })
})
