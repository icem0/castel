import { describe, expect, it } from 'vitest'
import { baueSammelMail, baueSofortMail, digestSlotFuer, mailEinstellungSchema } from '../mail.js'

const zeile = {
  id: 'e1',
  titel: 'Kabel NYM 3x1,5\r\nBcc: boese@example.com',
  standort: 'Hauptlager',
  bestandDanach: 2,
  mindestbestand: 10,
  defizit: 8,
  erstelltAm: new Date('2026-12-11T08:00:00Z'),
}

describe('Mail-Inhalt', () => {
  it('Betreff bleibt einzeilig, auch wenn der Titel Zeilenumbrueche enthaelt', () => {
    const m = baueSofortMail(zeile)
    expect(m.subject).not.toMatch(/[\r\n]/)
    expect(m.text).toContain('es fehlen 8')
    expect(m.text).toContain('/einstellungen/mindestbestand')
  })

  it('Sammelmail listet jedes Ereignis', () => {
    const m = baueSammelMail([zeile, { ...zeile, id: 'e2', titel: 'Dose' }])
    expect(m.subject).toContain('2 Mindestbestand')
    expect(m.text.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(2)
  })
})

describe('digestSlotFuer', () => {
  it('liefert erst ab der eingestellten Stunde einen Tages-Slot', () => {
    expect(digestSlotFuer(new Date(2026, 11, 11, 6, 59), 7)).toBeNull()
    expect(digestSlotFuer(new Date(2026, 11, 11, 7, 0), 7)).toBe('2026-12-11')
    expect(digestSlotFuer(new Date(2026, 11, 11, 23, 0), 7)).toBe('2026-12-11')
  })
})

describe('mailEinstellungSchema', () => {
  it('lehnt ungueltige Adressen und Modi ab', () => {
    expect(
      mailEinstellungSchema.safeParse({ modus: 'sofort', empfaenger: ['kein-mail'] }).success,
    ).toBe(false)
    expect(mailEinstellungSchema.safeParse({ modus: 'stuendlich', empfaenger: [] }).success).toBe(
      false,
    )
    expect(
      mailEinstellungSchema.safeParse({ modus: 'taeglich', empfaenger: ['a@example.com'] }).success,
    ).toBe(true)
  })
})
