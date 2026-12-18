import PouchDB from 'pouchdb-browser'
import { createJournal } from './journal.js'
import { createLocalDB } from './local-db.js'
import { observeJournal } from './recovery.js'

export class AtomicDB {
   #pouch
   #journal
   #localDB
   #startup
   #closing
   #observationError

   /** @param {string} name Local database name */
   constructor(name) {
      if (typeof name !== 'string' || !name.trim() || name.includes('://')) {
         throw new TypeError('Expected a local database name')
      }
      this.#pouch = new PouchDB(name)
      this.#journal = createJournal(this.#pouch)
      this.#localDB = createLocalDB(name)
   }

   /** Recover the local state and start one live journal observer. */
   async ready() {
      if (this.#closing) throw new Error('AtomicDB is closed')
      this.#startup ??= observeJournal(this.#localDB, this.#journal, error => {
         this.#observationError = error
      })
      await this.#startup
      if (this.#observationError) throw this.#observationError
   }

   /** Stop observation and release both handles without deleting stored data. */
   close() {
      this.#closing ??= this.#shutdown()
      return this.#closing
   }

   async #shutdown() {
      try {
         // Startup errors already reach ready(). Cleanup must still run.
         const observer = await this.#startup?.catch(() => undefined)
         await observer?.cancel()
      } finally {
         this.#localDB.close()
         await this.#pouch.close()
      }
   }
}
