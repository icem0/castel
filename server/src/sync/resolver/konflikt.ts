// Conflict error and dependency guard used by all resolvers.
// Split out of sync/resolver.ts; the public API is re-exported there.

import { HatAbhaengigkeitenError } from '../../domain/errors.js'

// ---------- Conflict ----------

export class ConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConflictError'
  }
}

/**
 * Pure-Funktion: prüft eine Liste von FK-Counts und wirft
 * `HatAbhaengigkeitenError`, wenn mindestens ein Eintrag > 0 ist.
 * Wird sowohl von `resolveArtikel` als auch `resolveStandort` benutzt,
 * um die Delete-Logik (vor und nach einem SELECT-Block) identisch zu
 * halten — und damit sie ohne DB in Unit-Tests prüfbar ist.
 */
export interface AbhaengigkeitCount {
  entity: string
  anzahl: number
}

export function assertKeineAbhaengigkeiten(
  resource: string,
  id: string,
  counts: ReadonlyArray<AbhaengigkeitCount>,
): void {
  const vorhandene = counts.filter((c) => c.anzahl > 0)
  if (vorhandene.length === 0) return
  throw new HatAbhaengigkeitenError(resource, id, vorhandene)
}
