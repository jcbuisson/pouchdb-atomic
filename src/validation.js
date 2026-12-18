const transactionId = /^tx:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const unsafeKeys = new Set(['__proto__', 'constructor', 'prototype'])
const reservedFields = ['_id', '_rev', '_revisions', '_revs_info', '_conflicts',
   '_deleted_conflicts', '_deleted', '_attachments', '_local_seq']

function check(condition, message) {
   if (!condition) throw new TypeError(message)
}

function isRecord(value) {
   if (value === null || typeof value !== 'object') return false
   const prototype = Object.getPrototypeOf(value)
   return prototype === Object.prototype || prototype === null
}

// Inspect descriptors before reading values so validation never calls a getter.
function validateJson(value, path, ancestors) {
   if (value === null || typeof value === 'string' || typeof value === 'boolean') return
   if (typeof value === 'number') {
      check(Number.isFinite(value) && !Object.is(value, -0), path + ' must be a lossless JSON number')
      return
   }

   const array = Array.isArray(value)
   check(array ? Object.getPrototypeOf(value) === Array.prototype : isRecord(value),
      path + ' must contain only JSON values')
   check(!ancestors.has(value), path + ' contains a cycle')
   ancestors.add(value)

   const keys = Reflect.ownKeys(value)
   if (array) check(keys.length === value.length + 1, path + ' must be a dense array')
   for (const [index, key] of keys.entries()) {
      if (array && key === 'length') continue
      if (array) check(key === String(index), path + ' has an invalid array key')
      check(typeof key === 'string' && !unsafeKeys.has(key), path + ' has an unsafe key')
      const field = Object.getOwnPropertyDescriptor(value, key)
      check(field.enumerable && Object.hasOwn(field, 'value'), path + ' requires enumerable data fields')
      validateJson(field.value, path + '.' + key, ancestors)
   }
   ancestors.delete(value)
}

function requireFields(record, fields, path) {
   check(isRecord(record) && Object.keys(record).length === fields.length &&
      fields.every(key => Object.hasOwn(record, key)), path + ' has missing or unexpected fields')
}

function isId(value) {
   return typeof value === 'string' && value.trim().length > 0
}

function validateOperation(operation, index) {
   const path = 'operations[' + index + ']'
   check(isRecord(operation) && Object.hasOwn(operation, 'op') &&
      ['put', 'update', 'delete'].includes(operation.op), path + ' has an invalid op')
   const deleting = operation.op === 'delete'
   requireFields(operation, deleting ? ['op', 'id'] : ['op', 'id', 'data'], path)
   check(isId(operation.id), path + ' has an invalid id')
   if (deleting) return

   check(isRecord(operation.data), path + '.data must be an object')
   for (const key of reservedFields) {
      check(!Object.hasOwn(operation.data, key), path + '.data contains reserved field ' + key)
   }
}

/**
 * Validate a logical transaction after journal metadata has been removed.
 * @param {unknown} tx
 * @returns {void}
 * @throws {TypeError} If the transaction is malformed or unsupported.
 */
export function validateTransaction(tx) {
   validateJson(tx, 'transaction', new Set())
   check(isRecord(tx) && Object.hasOwn(tx, 'schemaVersion'), 'Missing schemaVersion')
   check(tx.schemaVersion === 1, 'Unsupported schemaVersion')
   requireFields(tx, ['_id', 'type', 'schemaVersion', 'clientId', 'clock', 'timestamp', 'operations'], 'transaction')
   check(typeof tx._id === 'string' && transactionId.test(tx._id), 'Invalid transaction _id')
   check(tx.type === 'transaction', 'Invalid transaction type')
   check(isId(tx.clientId), 'Invalid clientId')
   check(Number.isSafeInteger(tx.clock) && tx.clock > 0, 'Invalid clock')
   check(Number.isSafeInteger(tx.timestamp) && tx.timestamp >= 0, 'Invalid timestamp')
   check(Array.isArray(tx.operations) && tx.operations.length > 0, 'Expected nonempty operations array')
   tx.operations.forEach(validateOperation)
}
