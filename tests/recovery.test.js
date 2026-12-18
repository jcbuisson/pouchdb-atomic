import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createJournal } from '../src/journal.js'
import { createLocalDB } from '../src/local-db.js'
import { createRecoveryQueue, observeJournal, rebuild, recover } from '../src/recovery.js'
import { createTransaction } from '../src/transaction.js'

let name, pouch, journal, localDB, PouchDB

beforeEach(async () => {
   vi.stubGlobal('self', globalThis)
   vi.stubGlobal('navigator', { userAgent: navigator.userAgent, locks: { request: vi.fn((name, options, run) => run()) } })
   PouchDB = (await import('pouchdb-browser')).default
   name = crypto.randomUUID()
   pouch = new PouchDB(name)
   journal = createJournal(pouch)
   localDB = createLocalDB(name)
})

afterEach(async () => {
   await localDB.delete()
   await pouch.destroy()
   vi.unstubAllGlobals()
})

async function restart() {
   localDB.close()
   await pouch.close()
   localDB = createLocalDB(name)
   pouch = new PouchDB(name)
   journal = createJournal(pouch)
}

function append(clock, record) {
   const tx = createTransaction('client')
   record(tx)
   return journal.saveTransactionDocument(tx, clock)
}

it('recovers persisted entries after restart and resumes from the saved cursor', async () => {
   await append(1, tx => tx.put({ _id: 'a', weight: 500 }))
   await restart()
   await recover(localDB, journal)
   const checkpoint = await localDB.metadata.get('checkpoint')
   expect(checkpoint).toEqual({ key: 'checkpoint', journalId: await pouch.id(), value: (await pouch.info()).update_seq })
   await append(2, tx => tx.update('a', { weight: 520 }))
   await restart()
   const changes = vi.spyOn(journal, 'getChanges')
   await recover(localDB, journal)
   expect(changes).toHaveBeenCalledWith(checkpoint.value)
   expect(await localDB.documents.get('a')).toEqual({ _id: 'a', weight: 520 })
})

it('retries an interrupted batch without advancing past the failed write', async () => {
   await recover(localDB, journal)
   const before = await localDB.metadata.get('checkpoint')
   await append(1, tx => tx.put({ _id: 'a' }))
   await append(2, tx => tx.put({ _id: 'b' }))
   localDB.documents.hook('creating', id => {
      if (id === 'b') throw new Error('Write interrupted')
   })
   await expect(recover(localDB, journal)).rejects.toThrow(/Write interrupted/)
   expect(await localDB.metadata.get('checkpoint')).toEqual(before)
   expect(await localDB.documents.toArray()).toEqual([{ _id: 'a' }])
   await restart()
   await recover(localDB, journal)
   expect(await localDB.documents.toArray()).toEqual([{ _id: 'a' }, { _id: 'b' }])
   expect(await localDB.appliedTransactions.count()).toBe(2)
})

it('skips committed outcomes after a failed first checkpoint advance', async () => {
   const rejected = await append(1, tx => tx.update('a', { weight: 500 }))
   await append(2, tx => tx.put({ _id: 'a' }))
   localDB.metadata.hook('updating', (changes, key) => {
      if (key === 'checkpoint') throw new Error('Checkpoint interrupted')
   })
   await expect(recover(localDB, journal)).rejects.toThrow(/Checkpoint interrupted/)
   expect(await localDB.metadata.get('checkpoint')).toEqual({ key: 'checkpoint', journalId: await pouch.id(), value: 0 })
   expect(await localDB.appliedTransactions.count()).toBe(2)
   await restart()
   localDB.documents.hook('updating', () => { throw new Error('Unexpected reapplication') })
   await recover(localDB, journal)
   expect((await localDB.appliedTransactions.get(rejected._id)).status).toBe('rejected')
   expect(await localDB.documents.get('a')).toEqual({ _id: 'a' })
   expect((await localDB.metadata.get('checkpoint')).value).toBe((await pouch.info()).update_seq)
})

it('refuses to mix state with a replacement journal of the same name', async () => {
   await append(1, tx => tx.put({ _id: 'a' }))
   await recover(localDB, journal)
   const before = await localDB.metadata.get('checkpoint')
   await pouch.destroy()
   pouch = new PouchDB(name)
   journal = createJournal(pouch)
   await expect(recover(localDB, journal)).rejects.toThrow(/requires a rebuild/)
   expect(await localDB.metadata.get('checkpoint')).toEqual(before)
})

it('preserves opaque cursors and leaves the checkpoint intact on feed failure', async () => {
   const changes = vi.spyOn(journal, 'getChanges')
      .mockResolvedValueOnce({ transactions: [], lastSeq: '3-opaque' })
      .mockRejectedValueOnce(new Error('Feed interrupted'))
   await recover(localDB, journal)
   await expect(recover(localDB, journal)).rejects.toThrow(/Feed interrupted/)
   expect(changes).toHaveBeenLastCalledWith('3-opaque')
   expect((await localDB.metadata.get('checkpoint')).value).toBe('3-opaque')
})

it('requires a rebuild when existing state has lost its journal binding', async () => {
   await append(1, tx => tx.put({ _id: 'a' }))
   await recover(localDB, journal)
   await localDB.metadata.delete('checkpoint')
   await expect(recover(localDB, journal)).rejects.toThrow(/Missing journal checkpoint/)
   expect(await localDB.metadata.get('checkpoint')).toBeUndefined()
})

it('serializes overlapping requests across queues for the same localDB instance', async () => {
   const queue = createRecoveryQueue(localDB, journal)
   const other = createRecoveryQueue(localDB, journal)
   const changes = vi.spyOn(journal, 'getChanges')
      .mockResolvedValueOnce({ transactions: [], lastSeq: 'first' })
      .mockResolvedValueOnce({ transactions: [], lastSeq: 'second' })
      .mockResolvedValueOnce({ transactions: [], lastSeq: 'third' })

   await Promise.all([queue.recover(), other.recover(), queue.recover()])

   expect(changes.mock.calls).toEqual([[0], ['first'], ['second']])
   expect((await localDB.metadata.get('checkpoint')).value).toBe('third')
})

it('rejects only the failed request and runs the next queued recovery', async () => {
   const queue = createRecoveryQueue(localDB, journal)
   await append(1, tx => tx.put({ _id: 'a' }))
   const failure = new Error('Temporary feed failure')
   vi.spyOn(journal, 'getChanges').mockRejectedValueOnce(failure)

   const [first, second] = await Promise.allSettled([queue.recover(), queue.recover()])

   expect(first.status).toBe('rejected')
   expect(first.reason).toBe(failure)
   expect(second.status).toBe('fulfilled')
   expect(await localDB.documents.get('a')).toEqual({ _id: 'a' })
})

it('holds the same exclusive lock across handles until the checkpoint commits', async () => {
   const other = createLocalDB(name)
   const { request } = navigator.locks
   let available = Promise.resolve()
   request.mockImplementation((key, options, run) => {
      available = available.then(run)
      return available
   })
   const changes = vi.spyOn(journal, 'getChanges')
      .mockResolvedValueOnce({ transactions: [], lastSeq: 'first' })
      .mockResolvedValueOnce({ transactions: [], lastSeq: 'second' })
   try {
      await Promise.all([
         createRecoveryQueue(localDB, journal).recover(),
         createRecoveryQueue(other, journal).recover()
      ])
      expect(request).toHaveBeenCalledTimes(2)
      for (const [key, options] of request.mock.calls) {
         expect(key).toBe('pouchdb-atomic:' + localDB.name)
         expect(options.mode).toBe('exclusive')
      }
      expect(changes.mock.calls).toEqual([[0], ['first']])
      expect((await localDB.metadata.get('checkpoint')).value).toBe('second')
   } finally {
      other.close()
   }
})

it('does not access the journal or local state before the lock is granted', async () => {
   const getId = vi.spyOn(journal, 'getId')
   const failure = new Error('Lock request failed')
   navigator.locks.request.mockRejectedValueOnce(failure)
   await expect(recover(localDB, journal)).rejects.toBe(failure)
   expect(getId).not.toHaveBeenCalled()
   expect(await localDB.metadata.count()).toBe(0)
})

it('fails explicitly without Web Locks', async () => {
   vi.stubGlobal('navigator', { userAgent: navigator.userAgent })
   await expect(recover(localDB, journal)).rejects.toThrow(/Web Locks API/)
   expect(await localDB.metadata.count()).toBe(0)
})

it('observes writes made during startup and after subscription', async () => {
   await append(1, tx => tx.put({ _id: 'a' }))
   const scan = journal.getChanges
   vi.spyOn(journal, 'getChanges').mockImplementationOnce(async since => {
      const batch = await scan(since)
      await append(2, tx => tx.put({ _id: 'b' }))
      return batch
   })
   const onError = vi.fn()
   const listener = await observeJournal(localDB, journal, onError)
   try {
      await vi.waitFor(async () => expect(await localDB.documents.count()).toBe(2))
      await append(3, tx => tx.update('b', { weight: 520 }))
      await vi.waitFor(async () => expect((await localDB.documents.get('b')).weight).toBe(520))
   } finally {
      await listener.cancel()
   }
   expect(onError).not.toHaveBeenCalled()
})

it('stops receiving changes on cancellation and catches up on restart', async () => {
   const onError = vi.fn()
   const listener = await observeJournal(localDB, journal, onError)
   await listener.cancel()
   await listener.cancel()
   await append(1, tx => tx.put({ _id: 'a' }))
   expect(await localDB.documents.count()).toBe(0)
   const restarted = await observeJournal(localDB, journal, onError)
   await restarted.cancel()
   expect(await localDB.documents.count()).toBe(1)
   expect(onError).not.toHaveBeenCalled()
})

it('reports a live recovery error once and stops at the last good checkpoint', async () => {
   const onError = vi.fn()
   const listener = await observeJournal(localDB, journal, onError)
   const before = await localDB.metadata.get('checkpoint')
   try {
      await pouch.put({ _id: 'tx:' + crypto.randomUUID(), schemaVersion: 2 })
      await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1))
      expect(onError.mock.calls[0][0].message).toMatch(/Unsupported schemaVersion/)
      expect(await localDB.metadata.get('checkpoint')).toEqual(before)
   } finally {
      await listener.cancel()
   }
})

it('reports feed errors and cancels the subscription', async () => {
   const watch = vi.spyOn(journal, 'watchChanges')
   const onError = vi.fn()
   const listener = await observeJournal(localDB, journal, onError)
   const feed = watch.mock.results[0].value
   const cancel = vi.spyOn(feed, 'cancel')
   const error = new Error('Feed failed')
   feed.emit('error', error)
   await listener.cancel()
   expect(onError).toHaveBeenCalledWith(error)
   expect(cancel).toHaveBeenCalledTimes(1)
})

it('applies entries received through standard PouchDB replication', async () => {
   const remote = new PouchDB(crypto.randomUUID())
   const onError = vi.fn()
   const listener = await observeJournal(localDB, journal, onError)
   try {
      const tx = createTransaction('remote')
      tx.put({ _id: 'a' })
      tx.put({ _id: 'b' })
      await createJournal(remote).saveTransactionDocument(tx, 1)
      await remote.replicate.to(pouch)
      await vi.waitFor(async () => {
         expect(await localDB.documents.toArray()).toEqual([{ _id: 'a' }, { _id: 'b' }])
      })
      expect(await localDB.appliedTransactions.count()).toBe(1)
      expect(onError).not.toHaveBeenCalled()
   } finally {
      await listener.cancel()
      await remote.destroy()
   }
})

it('rebuilds in canonical order and replaces prior outcomes while preserving reservations', async () => {
   const update = await append(2, tx => tx.update('a', { weight: 520 }))
   await recover(localDB, journal)
   expect((await localDB.appliedTransactions.get(update._id)).status).toBe('rejected')
   await append(1, tx => tx.put({ _id: 'a', weight: 500 }))
   await localDB.documents.add({ _id: 'stale' })
   await localDB.metadata.put({ key: 'clock', value: 10 })

   await rebuild(localDB, journal)

   expect(navigator.locks.request).toHaveBeenLastCalledWith(
      'pouchdb-atomic:' + localDB.name, { mode: 'exclusive' }, expect.any(Function)
   )
   expect(await localDB.documents.toArray()).toEqual([{ _id: 'a', weight: 520 }])
   expect(await localDB.appliedTransactions.count()).toBe(2)
   expect((await localDB.appliedTransactions.get(update._id)).status).toBe('applied')
   expect((await localDB.metadata.get('clock')).value).toBe(10)
   expect((await localDB.metadata.get('lastOrder')).value).toEqual({ clock: 2, _id: update._id })
   expect(await localDB.metadata.get('checkpoint')).toEqual({
      key: 'checkpoint', value: (await pouch.info()).update_seq, journalId: await pouch.id()
   })
})

it('restores a deleted local database including rejected entries and their clocks', async () => {
   await append(1, tx => tx.put({ _id: 'a' }))
   const rejected = await append(7, tx => tx.update('missing', { weight: 1 }))
   await recover(localDB, journal)
   const before = await Promise.all(localDB.tables.map(table => table.toArray()))
   await localDB.delete()
   localDB = createLocalDB(name)
   await rebuild(localDB, journal)
   expect(await Promise.all(localDB.tables.map(table => table.toArray()))).toEqual(before)
   expect((await localDB.appliedTransactions.get(rejected._id)).status).toBe('rejected')
   expect((await localDB.metadata.get('clock')).value).toBe(7)
})

it('replaces stale state when rebuilding from an empty journal', async () => {
   await localDB.documents.add({ _id: 'stale' })
   await localDB.appliedTransactions.add({ _id: 'old' })
   await localDB.metadata.add({ key: 'checkpoint', journalId: 'old', value: 123 })
   await rebuild(localDB, journal)
   expect(await localDB.documents.count()).toBe(0)
   expect(await localDB.appliedTransactions.count()).toBe(0)
   expect((await localDB.metadata.get('lastOrder')).value).toBeNull()
   expect((await localDB.metadata.get('checkpoint')).journalId).toBe(await pouch.id())
})

it('rolls back all three tables if rebuilding fails during metadata writes', async () => {
   await append(1, tx => tx.put({ _id: 'a' }))
   await recover(localDB, journal)
   const before = await Promise.all(localDB.tables.map(table => table.toArray()))
   await append(2, tx => tx.delete('a'))
   localDB.metadata.hook('creating', key => {
      if (key === 'checkpoint') throw new Error('Checkpoint failed')
   })
   await expect(rebuild(localDB, journal)).rejects.toThrow(/Checkpoint failed/)
   expect(await Promise.all(localDB.tables.map(table => table.toArray()))).toEqual(before)
})

it('leaves entries arriving after the rebuild scan for the next recovery', async () => {
   await append(1, tx => tx.put({ _id: 'a' }))
   const scan = journal.getChanges
   vi.spyOn(journal, 'getChanges').mockImplementationOnce(async since => {
      const batch = await scan(since)
      await append(2, tx => tx.put({ _id: 'b' }))
      return batch
   })
   await rebuild(localDB, journal)
   expect(await localDB.documents.count()).toBe(1)
   await recover(localDB, journal)
   expect(await localDB.documents.count()).toBe(2)
})

it('reconsiders a rejected update on late creation without reacquiring the lock', async () => {
   const update = await append(2, tx => tx.update('a', { weight: 520 }))
   await recover(localDB, journal)
   expect((await localDB.appliedTransactions.get(update._id)).status).toBe('rejected')
   await append(1, tx => tx.put({ _id: 'a', weight: 500 }))
   navigator.locks.request.mockClear()
   await recover(localDB, journal)
   expect(navigator.locks.request).toHaveBeenCalledTimes(1)
   expect(await localDB.documents.get('a')).toEqual({ _id: 'a', weight: 520 })
   expect((await localDB.appliedTransactions.get(update._id)).status).toBe('applied')
})

it('keeps the newer full scan checkpoint when a late entry interrupts a batch', async () => {
   await append(2, tx => tx.put({ _id: 'a', weight: 500 }))
   await recover(localDB, journal)
   await append(1, tx => tx.put({ _id: 'a', weight: 400 }))
   await append(3, tx => tx.update('a', { weight: 520 }))
   const scan = journal.getChanges
   const changes = vi.spyOn(journal, 'getChanges').mockImplementationOnce(async since => {
      const batch = await scan(since)
      await append(4, tx => tx.update('a', { weight: 540 }))
      return batch
   })
   await recover(localDB, journal)
   expect(changes).toHaveBeenNthCalledWith(2, 0)
   expect(await localDB.documents.get('a')).toEqual({ _id: 'a', weight: 540 })
   expect(await localDB.appliedTransactions.count()).toBe(4)
   expect((await localDB.metadata.get('checkpoint')).value).toBe((await pouch.info()).update_seq)
})

it('retries a failed automatic rebuild from the previous checkpoint', async () => {
   await append(2, tx => tx.update('a', { weight: 520 }))
   await recover(localDB, journal)
   const before = await localDB.metadata.get('checkpoint')
   await append(1, tx => tx.put({ _id: 'a' }))
   const scan = journal.getChanges
   vi.spyOn(journal, 'getChanges').mockImplementationOnce(scan).mockRejectedValueOnce(new Error('Scan failed'))
   await expect(recover(localDB, journal)).rejects.toThrow(/Scan failed/)
   expect(await localDB.metadata.get('checkpoint')).toEqual(before)
   await recover(localDB, journal)
   expect(await localDB.documents.get('a')).toEqual({ _id: 'a', weight: 520 })
})
