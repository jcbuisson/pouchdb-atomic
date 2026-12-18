import { applyTransaction, ReplayRequiredError } from './local-db.js'
import { replayTransactions } from './replay.js'

export async function withDatabaseLock(localDB, run) {
   const locks = globalThis.navigator?.locks
   if (!locks?.request) throw new Error('Recovery requires the Web Locks API')

   const lockName = 'pouchdb-atomic:' + localDB.name
   return locks.request(lockName, { mode: 'exclusive' }, run)
}

/**
 * Drain one finite changes batch under a database-wide Web Lock.
 * A failed batch is safe to retry because each outcome commits with its writes.
 * @param {import('dexie').default} localDB
 * @param {ReturnType<import('./journal.js').createJournal>} journal
 */
export async function recover(localDB, journal) {
   return withDatabaseLock(localDB, () => recoverLocked(localDB, journal))
}

/** Commit a recorded batch without nesting Web Lock requests. */
export function commitTransaction(localDB, journal, tx) {
   return withDatabaseLock(localDB, async () => {
      await recoverLocked(localDB, journal)
      const current = await localDB.metadata.get('clock')
      const clock = (current?.value ?? 0) + 1
      if (!Number.isSafeInteger(clock)) throw new RangeError('Lamport clock overflow')
      await localDB.metadata.put({ key: 'clock', value: clock })

      const { _id: transactionId } = await journal.saveTransactionDocument(tx, clock)
      let outcome
      try {
         await recoverLocked(localDB, journal)
         outcome = await localDB.appliedTransactions.get(transactionId)
         if (!outcome) throw new Error('Missing local transaction outcome')
      } catch (cause) {
         throw Object.assign(new Error('Transaction persisted but local processing is pending', { cause }), {
            transactionId, status: 'pending'
         })
      }

      if (outcome.status === 'rejected') {
         const { reason, id, operationIndex } = outcome
         throw Object.assign(new Error('Transaction rejected: ' + reason + ' (' + id + ')'), {
            transactionId, status: 'rejected', reason, id, operationIndex
         })
      }
      return { transactionId, status: 'applied' }
   })
}

async function recoverLocked(localDB, journal) {
   const journalId = await journal.getId()
   const checkpoint = await localDB.metadata.get('checkpoint')
   if (checkpoint && (checkpoint.journalId !== journalId || checkpoint.value == null)) {
      throw new Error('Journal checkpoint mismatch: localDB requires a rebuild')
   }

   // Bind the first batch to its source even if the first recovery is interrupted.
   if (!checkpoint) {
      if (await localDB.appliedTransactions.count() || await localDB.documents.count()) {
         throw new Error('Missing journal checkpoint: localDB requires a rebuild')
      }
      await localDB.metadata.add({ key: 'checkpoint', journalId, value: 0 })
   }

   const { transactions, lastSeq } = await journal.getChanges(checkpoint?.value ?? 0)
   for (const transaction of transactions) {
      try {
         await applyTransaction(localDB, transaction)
      } catch (error) {
         if (!(error instanceof ReplayRequiredError)) throw error
         // The full scan supersedes this batch and owns its checkpoint.
         return rebuildLocked(localDB, journal)
      }
   }

   await localDB.metadata.put({ key: 'checkpoint', journalId, value: lastSeq })
}

/**
 * Rebuild the local view from the complete journal under the recovery lock.
 * @param {import('dexie').default} localDB
 * @param {ReturnType<import('./journal.js').createJournal>} journal
 */
export function rebuild(localDB, journal) {
   return withDatabaseLock(localDB, () => rebuildLocked(localDB, journal))
}

async function rebuildLocked(localDB, journal) {
   const journalId = await journal.getId()
   const { transactions, lastSeq } = await journal.getChanges(0)
   const state = replayTransactions(transactions)
   const { documents, appliedTransactions, metadata } = localDB

   await localDB.transaction('rw', documents, appliedTransactions, metadata, async () => {
      const reserved = await metadata.get('clock')
      const clock = Math.max(reserved?.value ?? 0, state.lastOrder?.clock ?? 0)

      await documents.clear()
      await appliedTransactions.clear()
      await metadata.clear()

      if (state.documents.size) await documents.bulkAdd([...state.documents.values()])
      if (state.appliedTransactions.length) await appliedTransactions.bulkAdd(state.appliedTransactions)
      await metadata.bulkAdd([
         { key: 'clock', value: clock },
         { key: 'lastOrder', value: state.lastOrder },
         { key: 'checkpoint', journalId, value: lastSeq }
      ])
   })
}

const recoveryTails = new WeakMap()

/**
 * Serialize queued calls sharing the same Dexie instance.
 * @param {import('dexie').default} localDB
 * @param {ReturnType<import('./journal.js').createJournal>} journal
 */
export function createRecoveryQueue(localDB, journal) {
   function enqueue() {
      const previous = recoveryTails.get(localDB) ?? Promise.resolve()
      const request = previous.then(() => recover(localDB, journal))
      // Only the queue tail absorbs failures. The caller receives the original rejection.
      recoveryTails.set(localDB, request.catch(() => {}))
      return request
   }

   return { recover: enqueue }
}

/**
 * Catch up, then watch from the committed cursor. Startup failures reject.
 * A live failure stops observation and is reported once to onError.
 * @param {import('dexie').default} localDB
 * @param {ReturnType<import('./journal.js').createJournal>} journal
 * @param {(error: Error) => void} onError
 * @returns {Promise<{cancel: () => Promise<void>}>}
 */
export async function observeJournal(localDB, journal, onError) {
   if (typeof onError !== 'function') throw new TypeError('Expected an onError callback')
   const queue = createRecoveryQueue(localDB, journal)
   await queue.recover()
   const checkpoint = await localDB.metadata.get('checkpoint')
   const feed = journal.watchChanges(checkpoint.value)
   let stopped = false
   let pending = false
   let running

   function stop() {
      if (stopped) return
      stopped = true
      feed.cancel()
   }

   function fail(error) {
      if (stopped) return
      stop()
      onError(error)
   }

   // Collapse a burst into one extra scan if changes arrive during recovery.
   async function drain() {
      try {
         while (pending && !stopped) {
            pending = false
            await queue.recover()
         }
      } catch (error) {
         fail(error)
      } finally {
         running = undefined
      }
   }

   feed.on('change', () => {
      if (stopped) return
      pending = true
      running ??= drain()
   })
   feed.on('error', fail)
   feed.on('complete', () => fail(new Error('Live journal feed ended unexpectedly')))

   return {
      async cancel() {
         stop()
         await running
      }
   }
}
