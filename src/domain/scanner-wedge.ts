// Detects input from a keyboard-wedge barcode scanner.
//
// A wedge scanner "types" the code and presses Enter, much faster than a
// person: typically 5-30 ms between keys. A person rarely gets below
// ~80 ms. The detector collects printable keys that arrive in quick
// succession and reports the code when Enter ends a fast enough burst.
// Pure logic, no DOM: the caller feeds keys with their timestamps.

export interface WedgeOptionen {
  /** Maximum gap between two keys of one scan. */
  maxAbstandMs: number
  /** Minimum code length (shorter bursts are treated as typing). */
  minLaenge: number
  /** Maximum code length (longer input is not a barcode). */
  maxLaenge: number
}

export const WEDGE_STANDARD: WedgeOptionen = { maxAbstandMs: 50, minLaenge: 4, maxLaenge: 64 }

export class WedgeErkenner {
  private puffer = ''
  private letzteZeit = -Infinity

  constructor(private readonly opt: WedgeOptionen = WEDGE_STANDARD) {}

  /**
   * Feeds one key (KeyboardEvent.key). Returns the scanned code when this
   * key completes a scan, otherwise null.
   */
  taste(key: string, zeitMs: number): string | null {
    const abstand = zeitMs - this.letzteZeit
    this.letzteZeit = zeitMs
    if (key === 'Enter' || key === 'Tab') {
      const code = this.puffer
      this.puffer = ''
      if (abstand > this.opt.maxAbstandMs) return null
      if (code.length < this.opt.minLaenge || code.length > this.opt.maxLaenge) return null
      return code
    }
    if (key.length !== 1) {
      // Shift, arrows, F-keys: never part of a code. Shift itself does not
      // break a burst (scanners send it for capital letters).
      if (key !== 'Shift') this.puffer = ''
      return null
    }
    if (abstand > this.opt.maxAbstandMs) this.puffer = ''
    this.puffer += key
    if (this.puffer.length > this.opt.maxLaenge) this.puffer = ''
    return null
  }

  zuruecksetzen(): void {
    this.puffer = ''
    this.letzteZeit = -Infinity
  }
}

/** Looks up an item by barcode, order number or id (same as the scan view). */
export function findeArtikelZuCode<
  T extends { id: string; barcode?: string | null; bestellnummer?: string | null },
>(artikel: readonly T[], code: string): T | null {
  return (
    artikel.find((a) => a.barcode === code || a.bestellnummer === code || a.id === code) ?? null
  )
}
