import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createTransaction, finalizeTransaction } from '../src/transaction.js'
import { applyTransaction, createLocalDB } from '../src/local-db.js'

let name
let localDB

beforeEach(() => {
   name = crypto.randomUUID()
   localDB = createLocalDB(name)
})

afterEach(async () => {
   await localDB.delete()
})

it('opens the version 1 schema with the expected primary keys', async () => {
   await localDB.open()
   expect(localDB.name).toBe(`${name}-local`)
   expect(localDB.verno).toBe(1)
   const keys = localDB.tables.map(table => [table.name, table.schema.primKey.keyPath])
   expect(Object.fromEntries(keys)).toEqual({
      documents: '_id',
      appliedTransactions: '_id',
      metadata: 'key'
   })
   for (const table of localDB.tables) expect(table.schema.indexes).toEqual([])
})

it('isolates documents with the same ID in different databases', async () => {
   const other = createLocalDB(crypto.randomUUID())
   try {
      await localDB.documents.add({ _id: 'horse:1', weight: 500 })
      await other.documents.add({ _id: 'horse:1', weight: 520 })
      expect((await localDB.documents.get('horse:1')).weight).toBe(500)
      expect((await other.documents.get('horse:1')).weight).toBe(520)
   } finally {
      await other.delete()
   }
})

it('retains all three tables across a close and reopen', async () => {
   const document = { _id: 'horse:1', weight: 500 }
   const outcome = { _id: 'tx:1', status: 'applied' }
   const checkpoint = { key: 'checkpoint', value: '7-end' }
   await localDB.documents.add(document)
   await localDB.appliedTransactions.add(outcome)
   await localDB.metadata.add(checkpoint)
   localDB.close()

   localDB = createLocalDB(name)
   expect(await localDB.documents.get(document._id)).toEqual(document)
   expect(await localDB.appliedTransactions.get(outcome._id)).toEqual(outcome)
   expect(await localDB.metadata.get(checkpoint.key)).toEqual(checkpoint)
})

function entry(clock, record) {
   const tx = createTransaction('client')
   record(tx)
   return finalizeTransaction(tx, clock)
}

it('commits multiple documents, the outcome and ordering metadata together', async () => {
   const transaction = entry(5, tx => {
      tx.put({ _id: 'a', weight: 500 })
      tx.put({ _id: 'b' })
      tx.update('a', { weight: 520 })
   })
   expect(await applyTransaction(localDB, transaction)).toEqual({ status: 'applied' })
   expect(await localDB.documents.toArray()).toEqual([{ _id: 'a', weight: 520 }, { _id: 'b' }])
   const { _id, clock } = transaction
   expect(await localDB.appliedTransactions.get(_id)).toEqual({ _id, clock, status: 'applied' })
   expect(await localDB.metadata.bulkGet(['clock', 'lastOrder'])).toEqual([
      { key: 'clock', value: clock },
      { key: 'lastOrder', value: { clock, _id } }
   ])
})

it('updates and deletes atomically and ignores an older duplicate after reopening', async () => {
   const first = entry(1, tx => {
      tx.put({ _id: 'a', weight: 500 })
      tx.put({ _id: 'b' })
   })
   await applyTransaction(localDB, first)
   await applyTransaction(localDB, entry(2, tx => {
      tx.update('a', { weight: 520 })
      tx.delete('b')
   }))
   localDB.close()
   localDB = createLocalDB(name)
   expect(await applyTransaction(localDB, first)).toEqual({ status: 'duplicate' })
   expect(await localDB.documents.toArray()).toEqual([{ _id: 'a', weight: 520 }])
   expect((await localDB.metadata.get('lastOrder')).value.clock).toBe(2)
})

it('records rejection once without applying any operations or lowering the clock', async () => {
   await localDB.metadata.put({ key: 'clock', value: 10 })
   await localDB.documents.add({ _id: 'a' })
   const transaction = entry(3, tx => {
      tx.delete('a')
      tx.put({ _id: 'b' })
      tx.update('missing', { weight: 520 })
   })
   const outcome = { status: 'rejected', reason: 'missing-document', id: 'missing', operationIndex: 2 }
   expect(await applyTransaction(localDB, transaction)).toEqual(outcome)
   expect(await applyTransaction(localDB, transaction)).toEqual({ status: 'duplicate' })
   expect(await localDB.documents.toArray()).toEqual([{ _id: 'a' }])
   const { _id, clock } = transaction
   expect(await localDB.appliedTransactions.get(_id)).toEqual({ _id, clock, ...outcome })
   expect((await localDB.metadata.get('clock')).value).toBe(10)
   expect((await localDB.metadata.get('lastOrder')).value).toEqual({ _id, clock })
})

it('rolls back documents and outcome if the final metadata write fails', async () => {
   await localDB.documents.add({ _id: 'a' })
   const transaction = entry(1, tx => {
      tx.delete('a')
      tx.put({ _id: 'b' })
   })
   localDB.metadata.hook('creating', key => {
      if (key === 'lastOrder') throw new Error('Metadata write failed')
   })
   await expect(applyTransaction(localDB, transaction)).rejects.toThrow(/Metadata write failed/)
   expect(await localDB.documents.toArray()).toEqual([{ _id: 'a' }])
   expect(await localDB.appliedTransactions.count()).toBe(0)
   expect(await localDB.metadata.count()).toBe(0)
})

it('serializes competing applications of the same transaction', async () => {
   const transaction = entry(1, tx => tx.put({ _id: 'a' }))
   const outcomes = await Promise.all([applyTransaction(localDB, transaction), applyTransaction(localDB, transaction)])
   expect(outcomes.map(result => result.status).sort()).toEqual(['applied', 'duplicate'])
})

it('leaves late entries unprocessed for replay', async () => {
   await applyTransaction(localDB, entry(2, tx => tx.put({ _id: 'a' })))
   const late = entry(1, tx => tx.delete('a'))
   await expect(applyTransaction(localDB, late)).rejects.toThrow(/requires replay/)
   expect(await localDB.documents.get('a')).toEqual({ _id: 'a' })
   expect(await localDB.appliedTransactions.get(late._id)).toBeUndefined()
})
