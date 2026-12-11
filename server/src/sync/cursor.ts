// Pull cursor of the incremental snapshot.
//
// Every incrementally synced table carries `sync_am` (Migration 0036), set by
// a database trigger with `clock_timestamp()` on each INSERT/UPDATE. A row is
// written at `sync_am` but only becomes visible when its transaction commits,
// which can be a little later. A pull that runs in between moves the
// client's marker past the row. The snapshot therefore re-reads an overlap
// window before the client's marker: rows inside it are delivered twice,
// which is harmless because the client applies them idempotently (upsert by
// identity, LWW on `geaendert_am`).

/** Overlap in ms. Must be longer than the longest push transaction. */
export const SYNC_OVERLAP_MS = 120_000

/**
 * Lower bound for `sync_am` of a pull that starts from the client's marker
 * `since`. Never earlier than the epoch.
 */
export function pullUntergrenze(since: Date, overlapMs: number = SYNC_OVERLAP_MS): Date {
  return new Date(Math.max(0, since.getTime() - overlapMs))
}
