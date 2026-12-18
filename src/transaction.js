import { validateTransaction } from './validation.js'

function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return
  for (const child of Object.values(value)) deepFreeze(child)
  Object.freeze(value)
}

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

/**
 * Pass only tx to the application callback. Supply the reserved Lamport clock
 * when finishing the batch under the database lock.
 * @param {string} clientId
 * @returns {{tx: {put: Function, update: Function, delete: Function}, finish: Function}}
 */
export function createTransactionBuilder(clientId) {
  const header = {
    _id: 'tx:' + crypto.randomUUID(),
    type: 'transaction',
    schemaVersion: 1,
    clientId,
    timestamp: Date.now()
  }
  const operations = []

  function append(operation) {
    if (Object.isFrozen(operations)) throw new Error('Transaction already finished')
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

  function finish(clock) {
    if (Object.isFrozen(operations)) throw new Error('Transaction already finished')
    const transaction = { ...header, clock, operations }
    validateTransaction(transaction)
    deepFreeze(transaction)
    return transaction
  }

  return { tx, finish }
}
