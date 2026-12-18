import { applyTransaction } from './local-db.js'

/**
 * Drain one finite changes batch under a database-wide Web Lock.
 * A failed batch is safe to retry because each outcome commits with its writes.
 * @param {import('dexie').default} localDB
 * @param {ReturnType<import('./journal.js').createJournal>} journal
 */
export async function recover(localDB, journal) {
   const locks = globalThis.navigator?.locks
   if (!locks?.request) throw new Error('Recovery requires the Web Locks API')

   const lockName = 'pouchdb-atomic:' + localDB.name
   return locks.request(lockName, { mode: 'exclusive' }, () => recoverLocked(localDB, journal))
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
      await applyTransaction(localDB, transaction)
   }

   await localDB.metadata.put({ key: 'checkpoint', journalId, value: lastSeq })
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
