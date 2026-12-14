// Migration CLI. Called via `npm run db:migrate` and on start of the API
// container (see server/Dockerfile). The runner itself (hash based, see the
// header of migrator.ts) lives in `migrator.ts`, so the backup restore can
// lift an older dump to the current schema with the same code.

import { getDb, closeDb } from './client.js'
import { fuehreMigrationenAus } from './migrator.js'

async function main() {
  try {
    // eslint-disable-next-line no-console
    await fuehreMigrationenAus(getDb(), (zeile) => console.log(zeile))
  } finally {
    await closeDb()
  }
}

main().catch((err: unknown) => {
  // eslint-disable-next-line no-console
  console.error('Migration fehlgeschlagen:', err)
  process.exit(1)
})
