import { expect, it } from 'vitest'
import { replayTransactions } from '../src/replay.js'
import { createTransaction, finalizeTransaction } from '../src/transaction.js'

function entry(clock, record) {
   const tx = createTransaction('client')
   record(tx)
   return finalizeTransaction(tx, clock)
}

it('starts with an empty state and no order key', () => {
   expect(replayTransactions([])).toEqual({
      documents: new Map(), appliedTransactions: [], lastOrder: null
   })
})

it('reconsiders a rejected update after an earlier creation arrives', () => {
   const update = entry(2, tx => tx.update('a', { weight: 520 }))
   const create = entry(1, tx => tx.put({ _id: 'a', weight: 500 }))
   const before = replayTransactions([update])
   expect(before.appliedTransactions).toEqual([{
      _id: update._id, clock: 2, status: 'rejected', reason: 'missing-document', id: 'a', operationIndex: 0
   }])
   expect(before.lastOrder).toEqual({ _id: update._id, clock: 2 })
   const after = replayTransactions(Object.freeze([update, create]))
   expect(after.documents.get('a')).toEqual({ _id: 'a', weight: 520 })
   expect(after.appliedTransactions).toEqual([
      { _id: create._id, clock: 1, status: 'applied' },
      { _id: update._id, clock: 2, status: 'applied' }
   ])
})

it('rejects a whole batch after an earlier deletion and continues replay', () => {
   const create = entry(1, tx => tx.put({ _id: 'a' }))
   const remove = entry(2, tx => tx.delete('a'))
   const batch = entry(3, tx => {
      tx.put({ _id: 'b' })
      tx.update('a', { weight: 520 })
   })
   const later = entry(4, tx => tx.put({ _id: 'c' }))
   expect(replayTransactions([create, batch]).documents.has('b')).toBe(true)
   const result = replayTransactions([batch, later, remove, create])
   expect([...result.documents.values()]).toEqual([{ _id: 'c' }])
   expect(result.appliedTransactions[2]).toMatchObject({ status: 'rejected', operationIndex: 1 })
})

it('converges across all delivery orders including tied clocks', () => {
   const a = entry(1, tx => tx.put({ _id: 'a', weight: 500 }))
   const b = { ...entry(2, tx => tx.update('a', { weight: 510 })),
      _id: 'tx:00000000-0000-4000-8000-000000000001' }
   const c = { ...entry(2, tx => tx.update('a', { weight: 520 })),
      _id: 'tx:00000000-0000-4000-8000-000000000002' }
   const expected = replayTransactions([a, b, c])
   expect(expected.documents.get('a').weight).toBe(520)
   expect(expected.lastOrder).toEqual({ clock: 2, _id: c._id })
   for (const order of [[a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]]) {
      expect(replayTransactions(order)).toEqual(expected)
   }
})

it('deduplicates equivalent JSON with reordered fields', () => {
   const original = entry(1, tx => tx.put({ _id: 'a', nested: { x: 1, y: 2 } }))
   const copy = structuredClone(original)
   copy.operations[0].data.nested = { y: 2, x: 1 }
   expect(replayTransactions([original, copy])).toEqual(replayTransactions([original]))
})

it('rejects conflicting content under one ID', () => {
   const original = entry(1, tx => tx.put({ _id: 'a', tags: ['a', 'b'] }))
   const copy = structuredClone(original)
   copy.operations[0].data.tags.reverse()
   expect(() => replayTransactions([original, copy])).toThrow(/Conflicting transaction ID/)
})

it('validates even a previously encountered ID', () => {
   const original = entry(1, tx => tx.delete('a'))
   expect(() => replayTransactions([original, { ...original, schemaVersion: 2 }])).toThrow(/Unsupported schemaVersion/)
})
