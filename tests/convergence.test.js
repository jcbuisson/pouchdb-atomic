import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createJournal } from '../src/journal.js'
import { createLocalDB } from '../src/local-db.js'
import { recover } from '../src/recovery.js'
import { createTransaction } from '../src/transaction.js'

let left, right

beforeEach(async () => {
   vi.stubGlobal('self', globalThis)
   vi.stubGlobal('navigator', { userAgent: navigator.userAgent, locks: { request: (key, options, run) => run() } })
   const { default: PouchDB } = await import('pouchdb-browser')
   function replica() {
      const name = crypto.randomUUID()
      const pouch = new PouchDB(name)
      return { name, pouch, journal: createJournal(pouch), localDB: createLocalDB(name) }
   }
   left = replica()
   right = replica()
})

afterEach(async () => {
   for (const replica of [left, right]) {
      await replica.localDB.delete()
      await replica.pouch.destroy()
   }
   vi.unstubAllGlobals()
})

async function write(replica, clock, record) {
   const tx = createTransaction(replica.name)
   record(tx)
   const entry = await replica.journal.saveTransactionDocument(tx, clock)
   await recover(replica.localDB, replica.journal)
   return entry
}

async function deliver(source, target) {
   await source.pouch.replicate.to(target.pouch)
   await recover(target.localDB, target.journal)
}

async function state({ localDB }) {
   return {
      documents: await localDB.documents.toArray(),
      outcomes: await localDB.appliedTransactions.toArray()
   }
}

it.each(['left', 'right'])('resolves concurrent offline creations with %s sending first', async sender => {
   const a = await write(left, 1, tx => tx.put({ _id: 'horse', weight: 500 }))
   const b = await write(right, 1, tx => tx.put({ _id: 'horse', weight: 520 }))
   expect((await state(left)).documents).not.toEqual((await state(right)).documents)

   const [first, second] = sender === 'left' ? [left, right] : [right, left]
   await deliver(first, second)
   await deliver(second, first)

   const result = await state(left)
   expect(await state(right)).toEqual(result)
   expect(result.documents).toEqual([{ _id: 'horse', weight: a._id > b._id ? 500 : 520 }])
   expect(result.outcomes.map(row => row.status)).toEqual(['applied', 'applied'])
})

it('preserves independent edits and resolves overlapping updates by transaction ID', async () => {
   await write(left, 1, tx => tx.put({ _id: 'horse', weight: 480 }))
   await deliver(left, right)
   const a = await write(left, 2, tx => tx.update('horse', { weight: 500, name: 'Ponpon' }))
   const b = await write(right, 2, tx => tx.update('horse', { weight: 520, age: 7 }))
   await deliver(right, left)
   await deliver(left, right)

   const result = await state(left)
   expect(await state(right)).toEqual(result)
   expect(result.documents).toEqual([
      { _id: 'horse', weight: a._id > b._id ? 500 : 520, name: 'Ponpon', age: 7 }
   ])
   expect(result.outcomes).toHaveLength(3)
})

it('reverses an entire accepted transaction when an earlier offline deletion arrives', async () => {
   await write(left, 1, tx => tx.put({ _id: 'horse' }))
   await deliver(left, right)
   await write(left, 2, tx => tx.delete('horse'))
   await write(right, 2, tx => tx.put({ _id: 'stable' }))
   const update = await write(right, 3, tx => {
      tx.put({ _id: 'visit' })
      tx.update('horse', { weight: 520 })
   })
   expect((await right.localDB.appliedTransactions.get(update._id)).status).toBe('applied')
   expect(await right.localDB.documents.get('visit')).toBeDefined()

   await deliver(left, right)
   await deliver(right, left)
   const result = await state(left)
   expect(await state(right)).toEqual(result)
   expect(result.documents).toEqual([{ _id: 'stable' }])
   expect(result.outcomes).toHaveLength(4)
   expect(result.outcomes).toContainEqual({
      _id: update._id, clock: 3, status: 'rejected', reason: 'missing-document',
      id: 'horse', operationIndex: 1
   })
})

it('reconsiders a rejected update after replication and remains stable on repeat sync', async () => {
   await write(left, 1, tx => tx.put({ _id: 'horse', weight: 500 }))
   await write(right, 1, tx => tx.put({ _id: 'stable' }))
   const update = await write(right, 2, tx => tx.update('horse', { weight: 520 }))
   expect((await right.localDB.appliedTransactions.get(update._id)).status).toBe('rejected')

   await deliver(right, left)
   await deliver(left, right)
   const result = await state(left)
   expect(await state(right)).toEqual(result)
   expect(result.documents).toEqual([{ _id: 'horse', weight: 520 }, { _id: 'stable' }])
   expect(result.outcomes.map(row => row.status)).toEqual(['applied', 'applied', 'applied'])

   await deliver(left, right)
   await deliver(right, left)
   expect(await state(left)).toEqual(result)
   expect(await state(right)).toEqual(result)
})
