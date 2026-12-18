import { evaluateOperations } from './operations.js'
import { compareTransactionOrder } from './ordering.js'
import { validateTransaction } from './validation.js'

// JSON object field order is irrelevant, but array positions must match.
function sameJson(a, b) {
   if (a === b) return true
   if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
   if (Array.isArray(a) !== Array.isArray(b)) return false
   const keys = Object.keys(a)
   return keys.length === Object.keys(b).length &&
      keys.every(key => Object.hasOwn(b, key) && sameJson(a[key], b[key]))
}

/**
 * Reconstruct the complete state from immutable journal entries in any order.
 * @param {Iterable<object>} transactions
 * @returns {{documents: Map<string, object>, appliedTransactions: object[],
 *   lastOrder: {clock: number, _id: string} | null}}
 */
export function replayTransactions(transactions) {
   const unique = new Map()
   for (const transaction of transactions) {
      validateTransaction(transaction)
      const previous = unique.get(transaction._id)
      if (!previous) unique.set(transaction._id, transaction)
      else if (!sameJson(previous, transaction)) {
         throw new Error('Conflicting transaction ID: ' + transaction._id)
      }
   }

   const documents = new Map()
   const appliedTransactions = []
   let lastOrder = null
   const ordered = [...unique.values()].sort(compareTransactionOrder)
   for (const { _id, clock, operations } of ordered) {
      const result = evaluateOperations(operations, documents)
      lastOrder = { clock, _id }
      if (result.ok) {
         for (const document of result.toSave) documents.set(document._id, document)
         for (const id of result.toDelete) documents.delete(id)
         appliedTransactions.push({ _id, clock, status: 'applied' })
      } else {
         const { reason, id, operationIndex } = result
         appliedTransactions.push({ _id, clock, status: 'rejected', reason, id, operationIndex })
      }
   }
   return { documents, appliedTransactions, lastOrder }
}
