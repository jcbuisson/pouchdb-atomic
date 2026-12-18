/**
 * Evaluate validated operations in order without changing the input map.
 * @param {Array<{op: string, id: string, data?: object}>} operations
 * @param {Map<string, object>} documents Current documents keyed by logical ID
 * @returns {{ok: true, toSave: object[], toDelete: string[]} |
 *   {ok: false, reason: string, id: string, operationIndex: number}}
 */
export function evaluateOperations(operations, documents) {
   // A staged deletion must hide the original document from later updates.
   const staged = new Map()
   for (const [operationIndex, { op, id, data }] of operations.entries()) {
      switch (op) {
         case 'put':
            staged.set(id, { ...data, _id: id })
            break
         case 'update': {
            const current = staged.has(id) ? staged.get(id) : documents.get(id)
            if (current == null) {
               return { ok: false, reason: 'missing-document', id, operationIndex }
            }
            staged.set(id, { ...current, ...data, _id: id })
            break
         }
         case 'delete':
            staged.set(id, null)
            break
         default:
            throw new TypeError('Unsupported operation: ' + op)
      }
   }

   const toSave = []
   const toDelete = []
   for (const [id, document] of staged) {
      if (document !== null) toSave.push(document)
      else if (documents.get(id) != null) toDelete.push(id)
   }
   return { ok: true, toSave, toDelete }
}
