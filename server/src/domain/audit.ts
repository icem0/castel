// Audit entries for administrative actions outside the sync resolver: who
// changed users, roles or API keys. Never put passwords, hashes or keys in
// `daten`.

import { getDb } from '../db/client.js'
import { auditLog } from '../db/schema.js'

export async function protokolliere(eintrag: {
  aktion: string
  entitaet: 'user' | 'rolle' | 'api_key' | 'geraet' | 'datenbank'
  entitaetId: string
  benutzerId: string | undefined
  daten?: Record<string, unknown>
}): Promise<void> {
  await getDb()
    .insert(auditLog)
    .values({
      id: crypto.randomUUID(),
      aktion: eintrag.aktion,
      entitaet: eintrag.entitaet,
      entitaetId: eintrag.entitaetId,
      benutzerId: eintrag.benutzerId ?? null,
      daten: eintrag.daten ?? {},
      zeit: new Date(),
    })
}
