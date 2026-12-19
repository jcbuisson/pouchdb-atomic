import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createJournal } from '../src/journal.js'
import * as storage from '../src/local-db.js'
import { createLocalDB } from '../src/local-db.js'
import { createTransaction } from '../src/transaction.js'

let AtomicDB, PouchDB, name, db, pouch, localDB

beforeEach(async () => {
   vi.stubGlobal('self', globalThis)
   let tail = Promise.resolve()
   const request = vi.fn((key, options, run) => {
      const result = tail.then(run)
      tail = result.catch(() => {})
      return result
   })
   vi.stubGlobal('navigator', { userAgent: navigator.userAgent, locks: { request } })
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

it('atomic persists one entry and resolves after all operations are visible', async () => {
   await append('old', 8)
   let recorded
   const result = await db.atomic(async tx => {
      recorded = tx
      tx.put({ _id: 'a', weight: 500 })
      await Promise.resolve()
      tx.update('a', { weight: 520 })
      tx.put({ _id: 'b' })
      tx.delete('old')
   })
   expect(result.status).toBe('applied')
   expect(await db.get('a')).toEqual({ _id: 'a', weight: 520 })
   expect(await db.get('b')).toEqual({ _id: 'b' })
   expect(await db.get('old')).toBeUndefined()
   const entry = await pouch.get(result.transactionId)
   expect(entry.clock).toBe(9)
   expect(entry.operations).toHaveLength(4)
   expect(entry.clientId).toBe(await pouch.id())
   expect((await pouch.info()).doc_count).toBe(2)
   expect(() => recorded.delete('a')).toThrow(/finished/)
})

it('does not append on callback failure or an empty batch', async () => {
   const failure = new Error('Aborted by caller')
   await expect(db.atomic(async tx => {
      tx.put({ _id: 'a' })
      throw failure
   })).rejects.toBe(failure)
   await expect(db.atomic(() => {})).rejects.toThrow(/operations/)
   expect((await pouch.info()).doc_count).toBe(0)
})

it('reports a persisted semantic rejection with no partial changes', async () => {
   const result = db.atomic(tx => {
      tx.put({ _id: 'a' })
      tx.update('missing', { weight: 500 })
   })
   const error = await result.catch(error => error)
   expect(error).toMatchObject({
      status: 'rejected', reason: 'missing-document', id: 'missing', operationIndex: 1
   })
   expect((await pouch.get(error.transactionId)).operations).toHaveLength(2)
   expect(await db.get('a')).toBeUndefined()
})

it('assigns consecutive clocks to concurrent commits and keeps all edits', async () => {
   await db.atomic(tx => tx.put({ _id: 'a' }))
   await Promise.all(['x', 'y', 'z'].map(key => db.atomic(tx => tx.update('a', { [key]: true }))))
   const { transactions } = await createJournal(pouch).getChanges()
   expect(transactions.map(tx => tx.clock)).toEqual([1, 2, 3, 4])
   expect(await db.get('a')).toEqual({ _id: 'a', x: true, y: true, z: true })
})

it('reports a pending ID on a post-append failure and recovers without resubmitting', async () => {
   await db.ready()
   const cause = new Error('Storage unavailable')
   const apply = vi.spyOn(storage, 'applyTransaction').mockRejectedValueOnce(cause)
   try {
      const error = await db.atomic(tx => tx.put({ _id: 'a' })).catch(error => error)
      expect(error).toMatchObject({ status: 'pending', cause })
      expect((await pouch.get(error.transactionId)).clock).toBe(1)
      await vi.waitFor(async () => expect(await db.get('a')).toEqual({ _id: 'a' }))
      expect((await pouch.info()).doc_count).toBe(1)
   } finally {
      apply.mockRestore()
   }
})

it('refuses clock overflow before appending', async () => {
   await db.ready()
   await localDB.metadata.put({ key: 'clock', value: Number.MAX_SAFE_INTEGER })
   await expect(db.atomic(tx => tx.delete('a'))).rejects.toThrow(/overflow/)
   expect((await pouch.info()).doc_count).toBe(0)
})

it('close waits for a commit already queued for the database lock', async () => {
   await db.ready()
   let release
   const gate = new Promise(resolve => { release = resolve })
   let queued
   const waiting = new Promise(resolve => { queued = resolve })
   navigator.locks.request.mockImplementationOnce((key, options, run) => {
      queued()
      return gate.then(run)
   })
   const write = db.atomic(tx => tx.put({ _id: 'a' }))
   await waiting
   const closing = db.close()
   release()
   await Promise.all([write, closing])
   expect(await localDB.documents.get('a')).toEqual({ _id: 'a' })
   await expect(db.atomic(tx => tx.delete('a'))).rejects.toThrow(/closed/)
})

it('records each single-document write as one atomic journal entry', async () => {
   const put = await db.put({ _id: 'horse', name: 'Ponpon', weight: 500 })
   const update = await db.update('horse', { weight: 520 })
   expect(await db.get('horse')).toEqual({ _id: 'horse', name: 'Ponpon', weight: 520 })
   const remove = await db.remove('horse')
   expect(await db.get('horse')).toBeUndefined()

   const { transactions } = await createJournal(pouch).getChanges()
   expect([put, update, remove]).toEqual(transactions.map(entry => ({
      status: 'applied', transactionId: entry._id
   })))
   expect(transactions.map(entry => entry.operations)).toEqual([
      [{ op: 'put', id: 'horse', data: { name: 'Ponpon', weight: 500 } }],
      [{ op: 'update', id: 'horse', data: { weight: 520 } }],
      [{ op: 'delete', id: 'horse' }]
   ])
})

it('put replaces existing fields and remove tolerates repeated deletion', async () => {
   await db.put({ _id: 'a', old: true })
   await db.put({ _id: 'a', weight: 500 })
   expect(await db.get('a')).toEqual({ _id: 'a', weight: 500 })
   await db.remove('a')
   await expect(db.remove('a')).resolves.toMatchObject({ status: 'applied' })
   expect(await db.get('a')).toBeUndefined()
})

it('update reports the persisted rejection for a missing document', async () => {
   await expect(db.update('missing', { weight: 520 })).rejects.toMatchObject({
      transactionId: expect.stringMatching(/^tx:/),
      status: 'rejected', reason: 'missing-document', id: 'missing', operationIndex: 0
   })
   expect(await db.get('missing')).toBeUndefined()
})

it('rejects invalid single-document writes before persistence', async () => {
   await expect(db.put({ weight: 500 })).rejects.toThrow(TypeError)
   await expect(db.update('a', { _id: 'b' })).rejects.toThrow(TypeError)
   await expect(db.remove('')).rejects.toThrow(TypeError)
   expect((await pouch.info()).doc_count).toBe(0)
})

it('rebuild repairs a failed startup and resumes live observation', async () => {
   await append('a', 1)
   await localDB.metadata.put({ key: 'checkpoint', journalId: 'stale', value: 99 })
   await expect(db.ready()).rejects.toThrow(/checkpoint mismatch/)
   await db.rebuild()
   expect(await db.get('a')).toEqual({ _id: 'a' })
   await append('b', 2)
   await vi.waitFor(async () => expect(await db.get('b')).toEqual({ _id: 'b' }))
})

it('rebuild replaces stale local state without writing to the journal', async () => {
   await append('a', 1)
   await db.ready()
   const before = await pouch.info()
   await localDB.documents.clear()
   await localDB.documents.add({ _id: 'stale' })
   const rebuilding = db.rebuild()
   const read = db.get('a')
   await rebuilding
   expect(await read).toEqual({ _id: 'a' })
   expect(await db.get('stale')).toBeUndefined()
   expect((await pouch.info()).update_seq).toBe(before.update_seq)
})

it('rebuild clears an earlier live recovery error', async () => {
   await db.ready()
   const failure = new Error('Temporary lock failure')
   navigator.locks.request.mockRejectedValueOnce(failure)
   await append('a', 1)
   await vi.waitFor(async () => expect(db.ready()).rejects.toBe(failure))
   await db.rebuild()
   expect(await db.get('a')).toEqual({ _id: 'a' })
})

it('reports failed reconstruction and allows a later retry', async () => {
   await append('a', 1)
   const failure = new Error('Rebuild lock failed')
   navigator.locks.request.mockRejectedValueOnce(failure)
   await expect(db.rebuild()).rejects.toBe(failure)
   await expect(db.ready()).rejects.toBe(failure)
   await db.rebuild()
   expect(await db.get('a')).toEqual({ _id: 'a' })
})

it('close waits for reconstruction and prevents subsequent rebuilds', async () => {
   await append('a', 1)
   const rebuilding = db.rebuild()
   const closing = db.close()
   await Promise.all([rebuilding, closing])
   expect(await localDB.documents.get('a')).toEqual({ _id: 'a' })
   await expect(db.rebuild()).rejects.toThrow(/closed/)
})

it('destroy removes both local databases and leaves a replicated peer intact', async () => {
   const peer = new PouchDB(crypto.randomUUID())
   try {
      const { transactionId } = await db.put({ _id: 'horse' })
      await pouch.replicate.to(peer)
      const originalId = await pouch.id()
      const originalPeerEntry = await peer.get(transactionId)
      const before = await indexedDB.databases()
      const localNames = before.filter(database => database.name.includes(name)).map(database => database.name)
      expect(localNames).toHaveLength(2)

      await Promise.all([db.destroy(), db.destroy(), db.close()])
      const remaining = await indexedDB.databases()
      expect(remaining.filter(database => localNames.includes(database.name))).toEqual([])
      expect(await peer.get(transactionId)).toEqual(originalPeerEntry)
      await expect(db.ready()).rejects.toThrow(/closed/)
      await expect(db.put({ _id: 'new' })).rejects.toThrow(/closed/)

      db = new AtomicDB(name)
      pouch = new PouchDB(name)
      expect(await pouch.id()).not.toBe(originalId)
      expect(await db.get('horse')).toBeUndefined()
   } finally {
      await peer.destroy()
   }
})

it('destroy waits for a queued commit before deleting its databases', async () => {
   await db.ready()
   let release
   const gate = new Promise(resolve => { release = resolve })
   let queued
   const waiting = new Promise(resolve => { queued = resolve })
   navigator.locks.request.mockImplementationOnce((key, options, run) => {
      queued()
      return gate.then(run)
   })
   const write = db.put({ _id: 'a' })
   await waiting
   const deleting = db.destroy()
   release()
   await expect(write).resolves.toMatchObject({ status: 'applied' })
   await deleting
   expect((await indexedDB.databases()).some(database => database.name.includes(name))).toBe(false)
})

it('destroy works after failed startup without recovering the journal', async () => {
   await append('a', 1)
   await localDB.metadata.put({ key: 'checkpoint', journalId: 'stale', value: 1 })
   await expect(db.ready()).rejects.toThrow(/checkpoint mismatch/)
   await db.destroy()
   expect((await indexedDB.databases()).some(database => database.name.includes(name))).toBe(false)
})

it('a closed handle cannot destroy the database', async () => {
   await db.put({ _id: 'a' })
   await db.close()
   await expect(db.destroy()).rejects.toThrow(/closed/)
   db = new AtomicDB(name)
   expect(await db.get('a')).toEqual({ _id: 'a' })
})

it('find waits for recovery and returns matching logical documents in ID order', async () => {
   const tx = createTransaction('writer')
   tx.put({ _id: 'c', type: 'horse', active: true })
   tx.put({ _id: 'b', type: 'stable', active: true })
   tx.put({ _id: 'a', type: 'horse', active: false })
   await createJournal(pouch).saveTransactionDocument(tx, 1)
   expect(await db.find({ selector: { type: 'horse' } })).toEqual([
      { _id: 'a', type: 'horse', active: false },
      { _id: 'c', type: 'horse', active: true }
   ])
   expect(await db.find({ selector: { type: 'horse', active: false } })).toEqual([
      { _id: 'a', type: 'horse', active: false }
   ])
   expect(await db.find({ selector: {} })).toHaveLength(3)
   expect(await db.find({ selector: { type: 'pony' } })).toEqual([])
})

it('find distinguishes missing fields, nulls and scalar types', async () => {
   await db.atomic(tx => {
      tx.put({ _id: 'a', value: null })
      tx.put({ _id: 'b' })
      tx.put({ _id: 'c', value: 0 })
      tx.put({ _id: 'd', value: '0' })
   })
   expect(await db.find({ selector: { value: null } })).toEqual([{ _id: 'a', value: null }])
   expect(await db.find({ selector: { value: 0 } })).toEqual([{ _id: 'c', value: 0 }])
})

it('find captures the selector at call time and returns detached data', async () => {
   await db.put({ _id: 'a', tags: ['pony'] })
   const selector = { _id: 'a' }
   const pending = db.find({ selector })
   selector._id = 'b'
   const [result] = await pending
   result.tags.push('other')
   expect(await db.get('a')).toEqual({ _id: 'a', tags: ['pony'] })
})

it.each([
   null, {}, { selector: [] }, { selector: null }, { selector: {}, limit: 1 },
   { selector: { $or: [] } }, { selector: { weight: { $gt: 500 } } },
   { selector: { 'details.weight': 500 } }, { selector: { tags: ['pony'] } },
   { selector: { weight: NaN } }, { selector: { weight: undefined } }
])('find rejects invalid or unsupported query %# even on an empty database', async query => {
   await expect(db.find(query)).rejects.toThrow(TypeError)
})

it('find rejects reads after close', async () => {
   await db.close()
   await expect(db.find({ selector: {} })).rejects.toThrow(/closed/)
})

it('liveQuery recovers on first use and emits only complete matching batches', async () => {
   await append('existing', 1)
   const results = []
   const error = vi.fn()
   const horses = db.liveQuery(() => db.find({ selector: { type: 'horse' } }))
   const subscription = horses.subscribe({ next: rows => results.push(rows.map(row => row._id)), error })
   try {
      await vi.waitFor(() => expect(results).toEqual([[]]))
      await db.atomic(tx => {
         tx.put({ _id: 'a', type: 'horse' })
         tx.put({ _id: 'b', type: 'horse' })
         tx.put({ _id: 'c', type: 'stable' })
      })
      await vi.waitFor(() => expect(results.at(-1)).toEqual(['a', 'b']))
      await db.atomic(tx => {
         tx.delete('a')
         tx.delete('b')
      })
      await vi.waitFor(() => expect(results.at(-1)).toEqual([]))
      expect(results.every(ids => ids.length === 0 || ids.length === 2)).toBe(true)
      expect(error).not.toHaveBeenCalled()
   } finally {
      subscription.unsubscribe()
   }
})

it('liveQuery keeps sequential reads in the same read-only transaction', async () => {
   const { default: Dexie } = await import('dexie')
   await db.atomic(tx => {
      tx.put({ _id: 'a', value: 1 })
      tx.put({ _id: 'b', value: 1 })
   })
   const values = []
   const error = vi.fn()
   const subscription = db.liveQuery(async () => {
      const transaction = Dexie.currentTransaction
      const a = await db.get('a')
      const b = await db.get('b')
      return [a.value, b.value, transaction?.mode, transaction === Dexie.currentTransaction]
   }).subscribe({ next: pair => values.push(pair), error })
   try {
      await vi.waitFor(() => expect(values.at(-1)).toEqual([1, 1, 'readonly', true]))
      await db.atomic(tx => {
         tx.update('a', { value: 2 })
         tx.update('b', { value: 2 })
      })
      await vi.waitFor(() => expect(values.at(-1)).toEqual([2, 2, 'readonly', true]))
      expect(values.every(([a, b]) => a === b)).toBe(true)
      expect(error).not.toHaveBeenCalled()
   } finally {
      subscription.unsubscribe()
   }
})

it('unsubscribing stops further notifications without affecting other subscribers', async () => {
   const query = db.liveQuery(() => db.get('a'))
   const next = vi.fn()
   const other = vi.fn()
   const first = query.subscribe({ next })
   const second = query.subscribe({ next: other })
   try {
      await vi.waitFor(() => expect(next).toHaveBeenCalledWith(undefined))
      first.unsubscribe()
      await db.put({ _id: 'a' })
      await vi.waitFor(() => expect(other).toHaveBeenCalledWith({ _id: 'a' }))
      expect(next).toHaveBeenCalledTimes(1)
   } finally {
      first.unsubscribe()
      second.unsubscribe()
   }
})

it('liveQuery forwards unsupported selector errors to the subscriber', async () => {
   const error = vi.fn()
   const subscription = db.liveQuery(() => db.find({ selector: { $or: [] } })).subscribe({ error })
   try {
      await vi.waitFor(() => expect(error).toHaveBeenCalledWith(expect.any(TypeError)))
   } finally {
      subscription.unsubscribe()
   }
})

it('liveQuery never emits staged changes from a rejected transaction', async () => {
   const snapshots = []
   const subscription = db.liveQuery(() => db.find({ selector: {} })).subscribe({
      next: rows => snapshots.push(rows.map(row => row._id))
   })
   try {
      await vi.waitFor(() => expect(snapshots).toEqual([[]]))
      await expect(db.atomic(tx => {
         tx.put({ _id: 'staged' })
         tx.update('missing', { weight: 500 })
      })).rejects.toMatchObject({ status: 'rejected' })
      await db.put({ _id: 'committed' })
      await vi.waitFor(() => expect(snapshots.at(-1)).toEqual(['committed']))
      expect(snapshots.flat()).not.toContain('staged')
   } finally {
      subscription.unsubscribe()
   }
})

it('liveQuery delivers startup failure to its error handler', async () => {
   const failure = new Error('Startup failed')
   navigator.locks.request.mockRejectedValueOnce(failure)
   const error = vi.fn()
   const subscription = db.liveQuery(() => db.get('a')).subscribe({ error })
   try {
      await vi.waitFor(() => expect(error).toHaveBeenCalledWith(failure))
   } finally {
      subscription.unsubscribe()
   }
})

it('sync pushes and pulls complete journal entries through the native handle', async () => {
   const peer = new PouchDB(crypto.randomUUID())
   try {
      const local = await db.put({ _id: 'local' })
      const tx = createTransaction('peer')
      tx.put({ _id: 'a' })
      tx.put({ _id: 'b' })
      const incoming = await createJournal(peer).saveTransactionDocument(tx, 2)
      const changes = []
      const replication = db.sync(peer)
      replication.on('change', event => changes.push(event.direction))
      const result = await replication
      expect(result.push.ok).toBe(true)
      expect(result.pull.ok).toBe(true)
      expect(changes.sort()).toEqual(['pull', 'push'])
      expect((await peer.get(local.transactionId)).operations).toHaveLength(1)
      expect((await pouch.get(incoming._id)).operations).toHaveLength(2)
      await vi.waitFor(async () => {
         expect(await db.find({ selector: {} })).toEqual([{ _id: 'a' }, { _id: 'b' }, { _id: 'local' }])
      })
   } finally {
      await peer.destroy()
   }
})

it('live sync observes later writes in both directions and catches up after cancellation', async () => {
   const peer = new PouchDB(crypto.randomUUID())
   const replication = db.sync(peer, { live: true, retry: true })
   try {
      await db.ready()
      const first = await db.put({ _id: 'first' })
      await vi.waitFor(async () => expect((await peer.get(first.transactionId)).clock).toBe(1))
      const tx = createTransaction('peer')
      tx.put({ _id: 'second' })
      await createJournal(peer).saveTransactionDocument(tx, 2)
      await vi.waitFor(async () => expect(await db.get('second')).toEqual({ _id: 'second' }))
      replication.cancel()
      await replication
      const offline = await db.put({ _id: 'offline' })
      await expect(peer.get(offline.transactionId)).rejects.toMatchObject({ status: 404 })
      await db.sync(peer)
      expect((await peer.get(offline.transactionId)).clock).toBe(3)
   } finally {
      replication.cancel()
      await replication
      await peer.destroy()
   }
})

it.each(['close', 'destroy'])('%s cancels live sync and leaves the peer available', async method => {
   const peer = new PouchDB(crypto.randomUUID())
   try {
      await db.ready()
      const replication = db.sync(peer, { live: true })
      const cancel = vi.spyOn(replication, 'cancel')
      await db[method]()
      expect(cancel).toHaveBeenCalled()
      expect(() => db.sync(peer)).toThrow(/closed/)
      expect((await peer.info()).doc_count).toBe(0)
   } finally {
      await peer.destroy()
   }
})
