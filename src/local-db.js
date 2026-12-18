import Dexie from 'dexie'
import { evaluateOperations } from './operations.js'
import { compareTransactionOrder } from './ordering.js'
import { validateTransaction } from './validation.js'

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

export class ReplayRequiredError extends Error {}

/**
 * Apply one immutable journal entry in canonical order.
 * The caller owns batch checkpoints and replay of late entries.
 * @param {Dexie} localDB
 * @param {object} transaction
 */
export async function applyTransaction(localDB, transaction) {
   validateTransaction(transaction)
   const { _id, clock, operations } = transaction
   const { documents, appliedTransactions, metadata } = localDB

   return localDB.transaction('rw', documents, appliedTransactions, metadata, async () => {
      if (await appliedTransactions.get(_id)) return { status: 'duplicate' }

      const [logicalClock, lastOrder] = await metadata.bulkGet(['clock', 'lastOrder'])
      const last = lastOrder?.value
      if (last && compareTransactionOrder(transaction, last) < 0) {
         throw new ReplayRequiredError('Earlier transaction requires replay: ' + _id)
      }

      const ids = [...new Set(operations.map(operation => operation.id))]
      const rows = await documents.bulkGet(ids)
      const current = new Map(ids.map((id, index) => [id, rows[index]]))
      const result = evaluateOperations(operations, current)

      let outcome
      if (result.ok) {
         if (result.toSave.length) await documents.bulkPut(result.toSave)
         if (result.toDelete.length) await documents.bulkDelete(result.toDelete)
         outcome = { status: 'applied' }
      } else {
         const { reason, id, operationIndex } = result
         outcome = { status: 'rejected', reason, id, operationIndex }
      }

      await appliedTransactions.add({ _id, clock, ...outcome })
      await metadata.bulkPut([
         { key: 'clock', value: Math.max(logicalClock?.value ?? 0, clock) },
         { key: 'lastOrder', value: { clock, _id } }
      ])
      return outcome
   })
}
