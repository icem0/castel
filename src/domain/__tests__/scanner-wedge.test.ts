import { describe, expect, it } from 'vitest'
import { WedgeErkenner, findeArtikelZuCode } from '../scanner-wedge'

function tippe(w: WedgeErkenner, text: string, start: number, abstand: number): string | null {
  let t = start
  let r: string | null = null
  for (const ch of text) {
    r = w.taste(ch, t)
    t += abstand
  }
  return w.taste('Enter', t) ?? r
}

describe('WedgeErkenner', () => {
  it('erkennt einen schnellen Burst mit Enter', () => {
    expect(tippe(new WedgeErkenner(), '4006381333931', 0, 10)).toBe('4006381333931')
  })

  it('ignoriert langsames Tippen', () => {
    expect(tippe(new WedgeErkenner(), '4006381333931', 0, 120)).toBeNull()
  })

  it('ignoriert zu kurze Bursts', () => {
    expect(tippe(new WedgeErkenner(), 'abc', 0, 5)).toBeNull()
  })

  it('beginnt nach einer Pause neu', () => {
    const w = new WedgeErkenner()
    w.taste('x', 0)
    w.taste('y', 10)
    expect(tippe(w, 'ABCD-123', 1000, 8)).toBe('ABCD-123')
  })

  it('Shift unterbricht den Burst nicht, Pfeiltasten schon', () => {
    const w = new WedgeErkenner()
    w.taste('A', 0)
    w.taste('Shift', 5)
    w.taste('B', 10)
    w.taste('C', 15)
    w.taste('D', 20)
    expect(w.taste('Enter', 25)).toBe('ABCD')
    w.taste('A', 100)
    w.taste('B', 105)
    w.taste('ArrowLeft', 110)
    w.taste('C', 115)
    expect(w.taste('Enter', 120)).toBeNull()
  })

  it('verwirft eine lange Pause vor Enter', () => {
    const w = new WedgeErkenner()
    for (const [i, ch] of [...'12345'].entries()) w.taste(ch, i * 5)
    expect(w.taste('Enter', 500)).toBeNull()
  })
})

describe('findeArtikelZuCode', () => {
  const artikel = [
    { id: 'a1', barcode: '111', bestellnummer: 'B-1' },
    { id: 'a2', barcode: null, bestellnummer: '222' },
  ]
  it('findet ueber Barcode, Bestellnummer und ID', () => {
    expect(findeArtikelZuCode(artikel, '111')?.id).toBe('a1')
    expect(findeArtikelZuCode(artikel, '222')?.id).toBe('a2')
    expect(findeArtikelZuCode(artikel, 'a2')?.id).toBe('a2')
    expect(findeArtikelZuCode(artikel, 'nix')).toBeNull()
  })
})
