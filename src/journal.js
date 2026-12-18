import { finalizeTransaction } from './transaction.js'
import { deepFreeze } from './utils.js'
import { validateTransaction } from './validation.js'

function readDocument(id, stored) {
   if (!stored || stored._id !== id) throw new Error('Missing transaction revision: ' + id)
   if (stored._deleted) throw new Error('Deleted transaction: ' + id)
   const { _rev, ...document } = stored
   if (typeof _rev !== 'string' || !/^1-[a-zA-Z0-9]+$/.test(_rev)) {
      throw new Error('Unexpected transaction revision: ' + id)
   }
   validateTransaction(document)
   deepFreeze(document)
   return document
}

/** Bind journal operations to an existing PouchDB database. */
export function createJournal(pouch) {
   /**
    * Finalize once and append without a revision. The returned document
    * contains no PouchDB metadata. A failed write leaves the transaction sealed.
    * @param {ReturnType<import('./transaction.js').createTransaction>} tx
    * @param {number} clock Reserved Lamport clock
    */
   async function saveTransactionDocument(tx, clock) {
      const document = finalizeTransaction(tx, clock)
      await pouch.put(structuredClone(document))
      return document
   }

   /**
    * Read the single original revision, including deleted branches in the check.
    * @param {string} id Transaction document ID
    */
   async function getTransactionDocument(id) {
      const leaves = await pouch.get(id, { open_revs: 'all' })
      if (leaves.length === 0) throw new Error('Transaction not found: ' + id)
      if (leaves.length !== 1) throw new Error('Conflicting transaction revisions: ' + id)
      return readDocument(id, leaves[0].ok)
   }

   /**
    * Read a finite batch in feed order. Pass lastSeq unchanged to resume.
    * @param {unknown} [since] Opaque PouchDB checkpoint
    */
   async function getChanges(since = 0) {
      // Request every leaf revision so a winning document cannot hide a conflict.
      const { results, last_seq: lastSeq } = await pouch.changes({
         since,
         include_docs: true,
         style: 'all_docs'
      })
      const transactions = results.map(({ id, changes, doc, deleted }) => {
         if (changes.length > 1) throw new Error('Conflicting transaction revisions: ' + id)
         if (deleted) throw new Error('Deleted transaction: ' + id)
         if (changes.length !== 1 || changes[0].rev !== doc?._rev) {
            throw new Error('Missing or inconsistent transaction revision: ' + id)
         }
         return readDocument(id, doc)
      })
      return { transactions, lastSeq }
   }

   function getId() {
      return pouch.id()
   }

   // Notifications only. Recovery reads and validates the actual batch.
   function watchChanges(since) {
      return pouch.changes({ since, live: true, return_docs: false })
   }

   return { saveTransactionDocument, getTransactionDocument, getChanges, getId, watchChanges }
}
