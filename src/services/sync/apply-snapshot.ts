// Merges a server snapshot into the local Dexie database.
// Split out of worker.ts; the public API is re-exported there.

import { getDb } from '../../db/database'
import { jetztIso } from '../../domain/ids'
import { normalisiereRabattsatz } from '../../domain/rabatt'
import type { SyncSnapshot } from './typen'

// ---------- Snapshot-Merge ----------

export async function applySnapshot(snap: SyncSnapshot): Promise<void> {
  const db = getDb()
  await db.transaction(
    'rw',
    [
      db.artikel,
      db.hersteller,
      db.artikelStandortMindestbestaende,
      db.standorte,
      db.commission,
      db.buchungen,
      db.einstellungen,
      db.mindestbestandEreignisse,
      db.akkuNetzteile,
      db.akkuProjekte,
      db.akkuBestellungen,
      db.etikettenBogenLayout,
      db.inventurStichtage,
      db.inventurPositionen,
      db.bestand,
    ],
    async () => {
      // Artikel
      for (const a of snap.artikel) {
        const existing = await db.artikel.get(a.id)
        if (!existing) {
          await db.artikel.add(a)
        } else if ((a.geaendertAm ?? '') > (existing.geaendertAm ?? '')) {
          await db.artikel.put(a)
        }
      }
      // Hersteller — LWW wie die uebrigen Stammdaten.
      for (const h of snap.hersteller ?? []) {
        // Aelteres Server-Format ohne Rabattsatz -> 0 ("kein Rabatt bekannt").
        const row = { ...h, rabattsatz: normalisiereRabattsatz(h.rabattsatz) }
        const existing = await db.hersteller.get(row.id)
        if (!existing) {
          await db.hersteller.add(row)
        } else if ((row.geaendertAm ?? '') > (existing.geaendertAm ?? '')) {
          await db.hersteller.put(row)
        }
      }
      // Mindestbestand je (Artikel, Standort) — LWW auf geaendertAm,
      // Identitaet ist das Paar. Sparse: es gibt keine Loeschungen im
      // Snapshot (Cross-Device-Delete wird bewusst nicht propagiert; der
      // Server bleibt Source of Truth fuer die Ereignisse).
      for (const m of snap.artikelStandortMindestbestaende ?? []) {
        const existing = await db.artikelStandortMindestbestaende.get([m.artikelId, m.standortId])
        if (!existing) {
          await db.artikelStandortMindestbestaende.add(m)
        } else if (m.geaendertAm > existing.geaendertAm) {
          await db.artikelStandortMindestbestaende.put(m)
        }
      }
      // Akkutausch: Netzteile — LWW auf geaendertAm.
      for (const n of snap.akkuNetzteile ?? []) {
        const existing = await db.akkuNetzteile.get(n.id)
        if (!existing) {
          await db.akkuNetzteile.add(n)
        } else if (n.geaendertAm > existing.geaendertAm) {
          await db.akkuNetzteile.put(n)
        }
      }
      // Akkutausch: Projektakkus — LWW auf geaendertAm.
      for (const p of snap.akkuProjekte ?? []) {
        const existing = await db.akkuProjekte.get(p.id)
        if (!existing) {
          await db.akkuProjekte.add(p)
        } else if (p.geaendertAm > existing.geaendertAm) {
          await db.akkuProjekte.put(p)
        }
      }
      // Akkutausch: Bestell-Snapshots — immutable, the server timestamp wins.
      // A snapshot that was undone comes back with the storno flag; an older
      // server does not know the flag, then the local state is kept.
      for (const b of snap.akkuBestellungen ?? []) {
        const existing = await db.akkuBestellungen.get(b.id)
        if (existing?.storno && (b as { storno?: boolean }).storno === undefined) {
          await db.akkuBestellungen.put({
            ...b,
            storno: true,
            stornoAm: existing.stornoAm,
            stornoVon: existing.stornoVon,
            stornoVonKuerzel: existing.stornoVonKuerzel,
          })
          continue
        }
        await db.akkuBestellungen.put(b)
      }
      // Benutzerdefiniertes Bogen-Layout — LWW auf geaendertAm, Identität = id.
      for (const e of snap.etikettenBogenLayout ?? []) {
        const existing = await db.etikettenBogenLayout.get(e.id)
        if (!existing) {
          await db.etikettenBogenLayout.add(e)
        } else if ((e.geaendertAm ?? '') > (existing.geaendertAm ?? '')) {
          await db.etikettenBogenLayout.put(e)
        }
      }
      // Standorte
      for (const s of snap.standorte) {
        const existing = await db.standorte.get(s.id)
        if (!existing) {
          await db.standorte.add(s)
        } else if ((s.geaendertAm ?? '') > (existing.geaendertAm ?? '')) {
          await db.standorte.put(s)
        }
      }
      // Projekte
      for (const p of snap.commission) {
        const existing = await db.commission.get(p.id)
        if (!existing) {
          await db.commission.add(p)
        } else if ((p.geaendertAm ?? '') > (existing.geaendertAm ?? '')) {
          await db.commission.put(p)
        }
      }
      // Buchungen — append-only, nur insert wenn unbekannt
      for (const b of snap.buchungen) {
        const existing = await db.buchungen.get(b.id)
        if (!existing) await db.buchungen.add(b)
      }
      // Einstellungen — LWW auf geaendertAm, Identität = (key, userId).
      // IndexedDB-Konvention: null in userId wird als '' indexiert.
      for (const e of snap.einstellungen) {
        const indexedUserId = e.userId === null ? '' : e.userId
        const existing = await db.einstellungen.get([e.key, indexedUserId])
        if (!existing) {
          await db.einstellungen.add({ ...e, userId: indexedUserId })
        } else if (e.geaendertAm > existing.geaendertAm) {
          await db.einstellungen.put({ ...e, userId: indexedUserId })
        }
      }
      // Mindestbestand-Ereignisse — append-only, kein LWW.
      // Identität = `id` (UUID). Wenn der Server die gleiche UUID nochmal
      // schickt (z. B. nach `clearLocalDbAndPull`), wird der Eintrag
      // einfach überschrieben — id-basiertes `put` ist hier ok.
      for (const e of snap.mindestbestandEreignisse ?? []) {
        await db.mindestbestandEreignisse.put(e)
      }
      // Inventur-Stichtage — append-only, nie geändert. Identität = id.
      for (const s of snap.inventurStichtage ?? []) {
        const existing = await db.inventurStichtage.get(s.id)
        if (!existing) await db.inventurStichtage.add(s)
        else await db.inventurStichtage.put(s)
      }
      // Inventur-Positionen — append-only, nie geändert. Identität = id.
      for (const p of snap.inventurPositionen ?? []) {
        const existing = await db.inventurPositionen.get(p.id)
        if (!existing) await db.inventurPositionen.add(p)
        else await db.inventurPositionen.put(p)
      }
      // Bestand — materialisiert, LWW auf geaendertAm, Identität = Paar.
      for (const z of snap.bestand ?? []) {
        const existing = await db.bestand.get([z.artikelId, z.standortId])
        if (!existing) {
          await db.bestand.add(z)
        } else if (z.geaendertAm > existing.geaendertAm) {
          await db.bestand.put(z)
        }
      }
    },
  )

  // serverTime als lastPull speichern (für nächste Inkremental-Sync).
  // Diese beiden Marker sind global (userId=null) und nur Client-lokal —
  // sie werden NICHT zum Server gepusht.
  const now = jetztIso()
  await getDb().einstellungen.put({
    key: 'sync.lastPullAt',
    userId: '',
    value: snap.serverTime,
    geaendertAm: now,
  })
  await getDb().einstellungen.put({
    key: 'sync.lastPushAt',
    userId: '',
    value: snap.serverTime,
    geaendertAm: now,
  })
  // Marker für Mindestbestand-Ereignis-Snapshot: nur setzen, wenn der
  // Snapshot auch Events geliefert hat. Sonst würden wir einen
  // `mindestSince` vom Default-Wert auf den Server-Time setzen, obwohl
  // wir gar nicht wissen, ob alle bis dahin ausgelösten Events
  // enthalten waren. Wenn `mindestSince` vom Server nicht
  // zurückgespielt wird, fallen wir auf `serverTime` zurück — der
  // Server-Time ist die "sichere" Wahl, weil der Server bei einem
  // späteren Pull garantiert alle Events >= `serverTime` liefert.
  if ((snap.mindestbestandEreignisse?.length ?? 0) > 0) {
    await getDb().einstellungen.put({
      key: 'mindestbestand.lastPullAt',
      userId: '',
      value: snap.mindestSince ?? snap.serverTime,
      geaendertAm: now,
    })
  }
}
