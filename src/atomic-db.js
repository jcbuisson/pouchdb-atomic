import Dexie, { liveQuery } from 'dexie'
import PouchDB from 'pouchdb-browser'
import { createJournal } from './journal.js'
import { createLocalDB } from './local-db.js'
import { compileSelector } from './query.js'
import { createTransaction, sealTransaction } from './transaction.js'
import { commitTransaction, observeJournal, rebuild as rebuildLocalDB, withDatabaseLock } from './recovery.js'

export class AtomicDB {
   #pouch
   #journal
   #localDB
   #startup
   #closing
   #destroying = false
   #observationError
   #commits = new Set()
   #replications = new Set()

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
      this.#startup ??= this.#observe()
      await this.#startup
      if (this.#observationError) throw this.#observationError
   }

   #observe() {
      return observeJournal(this.#localDB, this.#journal, error => {
         this.#observationError = error
      })
   }

   /** Reconstruct local state from the journal, even after a failed startup. */
   async rebuild() {
      if (this.#closing) throw new Error('AtomicDB is closed')
      // Make ready(), close() and subsequent rebuilds wait for the new observer.
      this.#startup = this.#restartFromJournal(this.#startup)
      await this.#startup
   }

   async #restartFromJournal(previous) {
      // A failed startup has no observer to cancel.
      const observer = await previous?.catch(() => undefined)
      await observer?.cancel()
      await rebuildLocalDB(this.#localDB, this.#journal)
      this.#observationError = undefined
      return this.#observe()
   }

   /**
    * Read the current logical document by ID.
    * @param {string} id
    * @returns {Promise<object | undefined>} The document or undefined if absent.
    */
   async get(id) {
      if (typeof id !== 'string' || !id.trim()) throw new TypeError('Invalid document ID')
      await this.ready()
      return this.#localDB.documents.get(id)
   }

   /**
    * Return documents matching every top-level scalar equality in selector.
    * An empty selector matches all documents. Results are in primary key order.
    * @param {{selector: Record<string, string | number | boolean | null>}} query
    * @returns {Promise<object[]>}
    */
   async find(query) {
      const matches = compileSelector(query)
      await this.ready()
      return this.#localDB.documents.filter(matches).toArray()
   }

   /**
    * Observe a read-only query in one consistent documents transaction.
    * Keep unrelated asynchronous work outside the callback.
    * @template T
    * @param {() => T | Promise<T>} queryFunction
    * @returns {import('dexie').Observable<T>}
    */
   liveQuery(queryFunction) {
      if (typeof queryFunction !== 'function') throw new TypeError('Expected a query function')
      // Startup can write checkpoints, so begin it outside Dexie's read-only query.
      // ready() below reports startup errors to each subscriber.
      this.ready().catch(() => {})
      return liveQuery(() => Dexie.Promise.resolve(this.ready()).then(() =>
         this.#localDB.transaction('r', this.#localDB.documents, async () => queryFunction())
      ))
   }

   /**
    * Record operations outside the lock and resolve after local application.
    * @param {(tx: ReturnType<typeof createTransaction>) => void | Promise<void>} callback
    * @returns {Promise<{transactionId: string, status: string}>}
    */
   async atomic(callback) {
      if (typeof callback !== 'function') throw new TypeError('Expected a transaction callback')
      await this.ready()
      const tx = createTransaction(await this.#journal.getId())
      if (this.#closing) throw new Error('AtomicDB is closed')
      try {
         const result = callback(tx)
         if (result?.then) await result
      } finally {
         sealTransaction(tx)
      }
      if (this.#closing) throw new Error('AtomicDB is closed')
      const commit = commitTransaction(this.#localDB, this.#journal, tx)
      this.#commits.add(commit)
      try {
         return await commit
      } finally {
         this.#commits.delete(commit)
      }
   }

   /** Create or replace a logical document. */
   put(document) {
      return this.atomic(tx => tx.put(document))
   }

   /** Shallowly merge changes into an existing document. */
   update(id, changes) {
      return this.atomic(tx => tx.update(id, changes))
   }

   /** Delete a logical document if it exists. */
   remove(id) {
      return this.atomic(tx => tx.delete(id))
   }

   /**
    * Synchronize the journal with a PouchDB peer or CouchDB URL.
    * The native handle reports replication progress independently of local recovery.
    * @param {string | object} remote
    * @param {object} [options]
    */
   sync(remote, options = {}) {
      if (this.#closing) throw new Error('AtomicDB is closed')
      // Start observation even when sync is the first call. Startup errors
      // remain available through ready() and subsequent reads.
      this.ready().catch(() => {})
      const replication = this.#pouch.sync(remote, options)
      this.#replications.add(replication)
      const release = () => this.#replications.delete(replication)
      replication.then(release, release)
      return replication
   }

   /** Stop observation and release both handles without deleting stored data. */
   close() {
      this.#closing ??= this.#shutdown()
      return this.#closing
   }

   /**
    * Permanently delete the local view and journal. Call instead of close().
    * Deletion of the two databases is sequential and cannot be rolled back.
    * @returns {Promise<void>}
    */
   destroy() {
      if (this.#destroying) return this.#closing
      if (this.#closing) return Promise.reject(new Error('AtomicDB is closed'))
      this.#destroying = true
      this.#closing = this.#shutdown()
      return this.#closing
   }

   async #shutdown() {
      let destroyed = false
      try {
         for (const replication of this.#replications) replication.cancel()
         await Promise.allSettled(this.#replications)
         // Startup errors already reach ready(). Cleanup must still run.
         const observer = await this.#startup?.catch(() => undefined)
         await observer?.cancel()
         await Promise.allSettled(this.#commits)
         if (this.#destroying) {
            await withDatabaseLock(this.#localDB, async () => {
               await this.#localDB.delete()
               await this.#pouch.destroy()
               destroyed = true
            })
         }
      } finally {
         this.#localDB.close()
         if (!destroyed) await this.#pouch.close()
      }
   }
}
