import { finalizeTransaction } from './transaction.js'
import { deepFreeze } from './utils.js'
import { validateTransaction } from './validation.js'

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
    const stored = leaves[0].ok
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

  return { saveTransactionDocument, getTransactionDocument }
}
