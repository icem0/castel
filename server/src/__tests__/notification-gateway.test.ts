// Tests für den Notification-Gateway.
//
// Wir verifizieren die Schnittstelle: das `LogNotificationGateway`
// loggt Events; der SMTP-Versand ist in mail.test.ts getestet.
// `MailOderLogGateway` entscheidet pro Event anhand der SMTP-Einstellung.

import { describe, expect, it, vi } from 'vitest'
import {
  LogNotificationGateway,
  MailOderLogGateway,
  buildNotificationGateway,
  type MindestbestandEvent,
} from '../services/notification-gateway.js'

const sampleEvent: MindestbestandEvent = {
  id: 'evt-1',
  artikelId: 'a-1',
  standortId: 's-1',
  ausloeserBuchungId: 'b-1',
  bestandDanach: 2,
  mindestbestand: 5,
  defizit: 3,
  erstelltAm: '2025-04-14T11:00:00.000Z',
}

describe('LogNotificationGateway', () => {
  it('loggt Mindestbestand-Ereignis auf info-Level', async () => {
    const info = vi.fn()
    const warn = vi.fn()
    const error = vi.fn()
    const gw = new LogNotificationGateway({ info, warn, error })
    await gw.dispatchMindestbestandEvent(sampleEvent)
    expect(info).toHaveBeenCalledTimes(1)
    const [meta, message] = info.mock.calls[0]!
    expect(message).toContain('Mindestbestand unterschritten')
    expect(meta).toMatchObject({
      event: 'mindestbestand.unterschritten',
      id: 'evt-1',
      artikelId: 'a-1',
      standortId: 's-1',
      bestandDanach: 2,
      mindestbestand: 5,
      defizit: 3,
    })
  })

  it('name = "log"', () => {
    const gw = new LogNotificationGateway({ info: () => {}, warn: () => {}, error: () => {} })
    expect(gw.name).toBe('log')
  })
})

describe('MailOderLogGateway', () => {
  it('ohne eingerichtetes SMTP wird nur geloggt', async () => {
    const info = vi.fn()
    const gw = new MailOderLogGateway({ info, warn: vi.fn(), error: vi.fn() }, async () => false)
    await gw.dispatchMindestbestandEvent(sampleEvent)
    expect(info).toHaveBeenCalledTimes(1)
  })

  it('nicht lesbare SMTP-Einstellung: Fehler loggen, Event trotzdem ins Log, nie werfen', async () => {
    const info = vi.fn()
    const error = vi.fn()
    const gw = new MailOderLogGateway({ info, warn: vi.fn(), error }, async () => {
      throw new Error('DB weg')
    })
    await expect(gw.dispatchMindestbestandEvent(sampleEvent)).resolves.toBeUndefined()
    expect(error).toHaveBeenCalledTimes(1)
    expect(info).toHaveBeenCalledTimes(1)
  })

  it('buildNotificationGateway liefert den umschaltenden Gateway', () => {
    const gw = buildNotificationGateway({
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    })
    expect(gw.name).toBe('mail-oder-log')
  })
})
