import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createLocalDB } from '../src/local-db.js'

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
