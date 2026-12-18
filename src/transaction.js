import { validateTransaction } from './validation.js'
import { deepFreeze } from './utils.js'

// Preserve descriptors until validation so copying cannot hide invalid fields.
function putOperation(document) {
   if (document === null || typeof document !== 'object' || Array.isArray(document) ||
         ![Object.prototype, null].includes(Object.getPrototypeOf(document))) {
      throw new TypeError('Expected a plain document')
   }
   const fields = Object.getOwnPropertyDescriptors(document)
   const id = fields._id
   if (!Object.hasOwn(fields, '_id') || !id.enumerable || !Object.hasOwn(id, 'value')) {
      throw new TypeError('Expected an own _id data field')
   }
   delete fields._id
   return { op: 'put', id: id.value, data: Object.defineProperties({}, fields) }
}

const pending = new WeakMap()

/**
 * Create the operation interface passed to an atomic callback.
 * @param {string} clientId
 */
export function createTransaction(clientId) {
   const header = {
      _id: 'tx:' + crypto.randomUUID(),
      type: 'transaction',
      schemaVersion: 1,
      clientId,
      timestamp: Date.now()
   }
   const operations = []
   let sealed = false

   function append(operation) {
      if (sealed) throw new Error('Transaction already finished')
      // Validate before structuredClone can invoke getters or discard fields.
      // The real clock is allocated after the callback.
      validateTransaction({ ...header, clock: 1, operations: [operation] })
      operations.push(structuredClone(operation))
   }

   const tx = {
      put(document) {
         append(putOperation(document))
      },
      update(id, changes) {
         append({ op: 'update', id, data: changes })
      },
      delete(id) {
         append({ op: 'delete', id })
      }
   }

   pending.set(tx, { header, operations, seal() { sealed = true } })
   return tx
}

/** @internal End callback recording before waiting for the database lock. */
export function sealTransaction(tx) {
   pending.get(tx).seal()
}

/** @internal Used only by the journal when saving a transaction. */
export function finalizeTransaction(tx, clock) {
   const state = pending.get(tx)
   if (!state) throw new TypeError('Unknown or already finished transaction')
   const document = { ...state.header, clock, operations: state.operations }
   validateTransaction(document)
   deepFreeze(document)
   state.seal()
   pending.delete(tx)
   return document
}
