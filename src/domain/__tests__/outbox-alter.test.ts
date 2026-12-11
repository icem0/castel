import { describe, expect, it } from 'vitest'
import { aeltesterOffenerEintrag, outboxZuAlt, stundenSeit } from '../outbox-alter'

const eintrag = (
  createdAt: string,
  syncedAt: string | null = null,
  quarantinedAt: string | null = null,
) => ({
  createdAt,
  syncedAt,
  quarantinedAt,
})

describe('outbox-alter', () => {
  it('findet den ältesten offenen Eintrag und ignoriert übertragene und stillgelegte', () => {
    expect(
      aeltesterOffenerEintrag([
        eintrag('2026-12-10T08:00:00.000Z', '2026-12-10T08:01:00.000Z'),
        eintrag('2026-12-10T09:00:00.000Z', null, '2026-12-10T09:05:00.000Z'),
        eintrag('2026-12-10T12:00:00.000Z'),
        eintrag('2026-12-10T10:00:00.000Z'),
      ]),
    ).toBe('2026-12-10T10:00:00.000Z')
  })

  it('liefert null ohne offene Einträge', () => {
    expect(aeltesterOffenerEintrag([])).toBeNull()
    expect(aeltesterOffenerEintrag([eintrag('2026-12-10T08:00:00.000Z', 'x')])).toBeNull()
  })

  it('warnt ab der Schwelle (Standard 24 Stunden)', () => {
    const jetzt = new Date('2026-12-11T10:00:00.000Z')
    expect(outboxZuAlt('2026-12-10T10:00:01.000Z', jetzt)).toBe(false)
    expect(outboxZuAlt('2026-12-10T10:00:00.000Z', jetzt)).toBe(true)
    expect(outboxZuAlt(null, jetzt)).toBe(false)
    expect(outboxZuAlt('2026-12-11T08:00:00.000Z', jetzt, 2)).toBe(true)
  })

  it('rechnet volle Stunden und fängt ungültige Werte ab', () => {
    const jetzt = new Date('2026-12-11T10:00:00.000Z')
    expect(stundenSeit('2026-12-11T07:30:00.000Z', jetzt)).toBe(2)
    expect(stundenSeit('kaputt', jetzt)).toBeNull()
    expect(stundenSeit('2026-12-12T00:00:00.000Z', jetzt)).toBe(0)
  })
})
