import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  _resetPersistenzFuerTests,
  fordereDauerhaftenSpeicher,
  fordereDauerhaftenSpeicherEinmal,
  leseSpeicherInfo,
} from '../persistenz'

function mockStorage(storage: Partial<StorageManager> | undefined): void {
  vi.stubGlobal('navigator', { ...navigator, storage })
}

afterEach(() => {
  vi.unstubAllGlobals()
  _resetPersistenzFuerTests()
})

describe('persistenz', () => {
  it('fordert dauerhaften Speicher an, wenn er noch flüchtig ist', async () => {
    const persist = vi.fn().mockResolvedValue(true)
    mockStorage({ persisted: vi.fn().mockResolvedValue(false), persist })
    expect(await fordereDauerhaftenSpeicher()).toBe('dauerhaft')
    expect(persist).toHaveBeenCalledOnce()
  })

  it('fragt nicht erneut, wenn der Speicher schon dauerhaft ist', async () => {
    const persist = vi.fn()
    mockStorage({ persisted: vi.fn().mockResolvedValue(true), persist })
    expect(await fordereDauerhaftenSpeicher()).toBe('dauerhaft')
    expect(persist).not.toHaveBeenCalled()
  })

  it('bleibt flüchtig bei Ablehnung oder Fehler und wirft nie', async () => {
    mockStorage({
      persisted: vi.fn().mockResolvedValue(false),
      persist: vi.fn().mockResolvedValue(false),
    })
    expect(await fordereDauerhaftenSpeicher()).toBe('fluechtig')
    mockStorage({ persisted: vi.fn().mockRejectedValue(new Error('x')), persist: vi.fn() })
    expect(await fordereDauerhaftenSpeicher()).toBe('fluechtig')
  })

  it('meldet fehlende Unterstützung', async () => {
    mockStorage(undefined)
    expect(await fordereDauerhaftenSpeicher()).toBe('nichtUnterstuetzt')
    expect((await leseSpeicherInfo()).status).toBe('nichtUnterstuetzt')
  })

  it('liest Status und Belegung', async () => {
    mockStorage({
      persisted: vi.fn().mockResolvedValue(true),
      estimate: vi.fn().mockResolvedValue({ usage: 2_097_152, quota: 10_485_760 }),
    })
    expect(await leseSpeicherInfo()).toEqual({
      status: 'dauerhaft',
      belegt: 2_097_152,
      quota: 10_485_760,
    })
  })

  it('fordert pro Seitenaufruf nur einmal an', async () => {
    const persisted = vi.fn().mockResolvedValue(true)
    mockStorage({ persisted, persist: vi.fn() })
    fordereDauerhaftenSpeicherEinmal()
    fordereDauerhaftenSpeicherEinmal()
    await Promise.resolve()
    expect(persisted).toHaveBeenCalledTimes(1)
  })
})
