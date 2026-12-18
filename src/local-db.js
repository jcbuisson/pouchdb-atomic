import Dexie from 'dexie'

/**
 * Create a Dexie handle for the local state derived from the journal.
 * @param {string} name Base database name
 * @returns {Dexie}
 */
export function createLocalDB(name) {
   const db = new Dexie(`${name}-local`)

   db.version(1).stores({
      documents: '_id',
      appliedTransactions: '_id',
      metadata: 'key'
   })

   return db
}
