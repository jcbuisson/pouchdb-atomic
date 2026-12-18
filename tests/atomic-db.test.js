import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createJournal } from '../src/journal.js'
import { createLocalDB } from '../src/local-db.js'
import { createTransaction } from '../src/transaction.js'

let AtomicDB, PouchDB, name, db, pouch, localDB

beforeEach(async () => {
   vi.stubGlobal('self', globalThis)
   vi.stubGlobal('navigator', { userAgent: navigator.userAgent, locks: { request: vi.fn((key, options, run) => run()) } })
   PouchDB = (await import('pouchdb-browser')).default
   AtomicDB = (await import('../src/index.js')).AtomicDB
   name = crypto.randomUUID()
   db = new AtomicDB(name)
   pouch = new PouchDB(name)
   localDB = createLocalDB(name)
})

afterEach(async () => {
   await db.close()
   await localDB.delete()
   await new PouchDB(name).destroy()
   vi.unstubAllGlobals()
})

function append(id, clock) {
   const tx = createTransaction('writer')
   tx.put({ _id: id })
   return createJournal(pouch).saveTransactionDocument(tx, clock)
}

it('recovers once for concurrent ready calls and observes subsequent writes', async () => {
   await append('a', 1)
   await Promise.all([db.ready(), db.ready()])
   await db.ready()
   expect(navigator.locks.request).toHaveBeenCalledTimes(1)
   expect(await localDB.documents.get('a')).toEqual({ _id: 'a' })
   await append('b', 2)
   await vi.waitFor(async () => expect(await localDB.documents.count()).toBe(2))
})

it('closes before startup and rejects subsequent ready calls', async () => {
   await Promise.all([db.close(), db.close()])
   await expect(db.ready()).rejects.toThrow(/closed/)
   expect(navigator.locks.request).not.toHaveBeenCalled()
})

it('waits for pending startup, cancels observation and preserves data on reopen', async () => {
   await append('a', 1)
   let release
   const gate = new Promise(resolve => { release = resolve })
   navigator.locks.request.mockImplementationOnce((key, options, run) => gate.then(run))
   const startup = db.ready()
   const closing = db.close()
   await expect(db.ready()).rejects.toThrow(/closed/)
   release()
   await Promise.all([startup, closing])
   pouch = new PouchDB(name)
   expect(await localDB.documents.get('a')).toEqual({ _id: 'a' })

   await append('b', 2)
   expect(await localDB.documents.get('b')).toBeUndefined()
   db = new AtomicDB(name)
   await db.ready()
   expect(await localDB.documents.count()).toBe(2)
})

it('allows cleanup after a failed startup', async () => {
   const failure = new Error('Lock failed')
   navigator.locks.request.mockRejectedValueOnce(failure)
   await expect(db.ready()).rejects.toBe(failure)
   await db.close()
   await expect(db.ready()).rejects.toThrow(/closed/)
})

it('surfaces a failed live observer on subsequent ready calls', async () => {
   await db.ready()
   await pouch.put({ _id: 'tx:' + crypto.randomUUID(), schemaVersion: 2 })
   await vi.waitFor(async () => {
      await expect(db.ready()).rejects.toThrow(/Unsupported schemaVersion/)
   })
})

it('requires a nonempty local name', () => {
   expect(() => new AtomicDB(' ')).toThrow(TypeError)
   expect(() => new AtomicDB('https://example.com/db')).toThrow(TypeError)
})

it('get waits for recovery and returns a detached logical document without journal metadata', async () => {
   const tx = createTransaction('writer')
   tx.put({ _id: 'horse:123', details: { weight: 500 } })
   await createJournal(pouch).saveTransactionDocument(tx, 1)

   const horse = await db.get('horse:123')
   expect(horse).toEqual({ _id: 'horse:123', details: { weight: 500 } })
   horse.details.weight = 520
   expect((await db.get('horse:123')).details.weight).toBe(500)
})

it('get returns undefined for missing documents', async () => {
   expect(await db.get('missing')).toBeUndefined()
})

it('get rejects blank IDs and object queries', async () => {
   await expect(db.get('  ')).rejects.toThrow(TypeError)
   await expect(db.get({ _id: 'a' })).rejects.toThrow(TypeError)
})

it('get rejects reads after close', async () => {
   await db.ready()
   await db.close()
   await expect(db.get('a')).rejects.toThrow(/closed/)
})
