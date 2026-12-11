import { describe, expect, it } from 'vitest'
import { backupWarnung, tageSeit, type BackupZustand } from '../backup-zustand'

const NOW = new Date('2026-12-11T12:00:00Z')

function zustand(p: Partial<BackupZustand> = {}): BackupZustand {
  return {
    cron: { letzterLauf: null, letzterVersuch: null },
    extern: { konfiguriert: false },
    externLetzter: null,
    letzterDownload: null,
    ...p,
  }
}

const EXTERN = { konfiguriert: true as const, host: 's3', bucket: 'b', prefix: 'castel/', keep: 14 }

describe('backupWarnung', () => {
  it('warnt ohne Ziel und ohne je einen Download', () => {
    expect(backupWarnung(zustand(), NOW)).toEqual({ art: 'keinAusserHaus', tage: null })
  })

  it('warnt ohne Ziel, wenn der letzte Download zu alt ist', () => {
    const z = zustand({ letzterDownload: '2026-12-01T12:00:00Z' })
    expect(backupWarnung(z, NOW)).toEqual({ art: 'keinAusserHaus', tage: 10 })
  })

  it('schweigt ohne Ziel bei frischem Download', () => {
    expect(backupWarnung(zustand({ letzterDownload: '2026-12-10T08:00:00Z' }), NOW)).toBeNull()
  })

  it('schweigt mit Ziel und erfolgreichem Upload', () => {
    const z = zustand({ extern: EXTERN, externLetzter: { ok: true, at: '2026-12-11T03:00:00Z' } })
    expect(backupWarnung(z, NOW)).toBeNull()
  })

  it('meldet einen fehlgeschlagenen Upload', () => {
    const z = zustand({
      extern: EXTERN,
      externLetzter: { ok: false, at: '2026-12-11T03:00:00Z', fehler: 'S3 403 AccessDenied' },
    })
    expect(backupWarnung(z, NOW)).toEqual({
      art: 'externFehler',
      fehler: 'S3 403 AccessDenied',
      at: '2026-12-11T03:00:00Z',
    })
  })
})

describe('tageSeit', () => {
  it('liefert null fuer leere oder kaputte Werte', () => {
    expect(tageSeit(null, NOW)).toBeNull()
    expect(tageSeit('kein datum', NOW)).toBeNull()
  })
})
