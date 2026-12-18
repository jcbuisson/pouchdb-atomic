import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createTransaction } from '../src/transaction.js'
import { createJournal } from '../src/journal.js'

let pouch

beforeEach(async () => {
   vi.stubGlobal('self', globalThis)
   const { default: PouchDB } = await import('pouchdb-browser')
   pouch = new PouchDB('journal-' + crypto.randomUUID())
})

afterEach(async () => {
   await pouch?.destroy()
   vi.unstubAllGlobals()
})

it('stores one journal entry and returns the frozen logical document', async () => {
   const { saveTransactionDocument } = createJournal(pouch)
   const tx = createTransaction('client')
   tx.put({ _id: 'horse', weight: 500 })
   tx.update('horse', { weight: 520 })
   const saving = saveTransactionDocument(tx, 42)
   expect(() => tx.delete('horse')).toThrow(/finished/)
   const document = await saving
   expect(document.clock).toBe(42)
   expect(document.operations).toHaveLength(2)
   expect(Object.isFrozen(document.operations[0].data)).toBe(true)
   expect(document).not.toHaveProperty('_rev')
   expect(await pouch.get(document._id)).toEqual({ ...document, _rev: expect.any(String) })
   await expect(saveTransactionDocument(tx, 43)).rejects.toThrow(/finished/)
   expect((await pouch.info()).doc_count).toBe(1)
})

it('rejects invalid batches before persistence', async () => {
   const put = vi.fn()
   const { saveTransactionDocument } = createJournal({ put })
   const tx = createTransaction('client')
   await expect(saveTransactionDocument(tx, 1)).rejects.toThrow(/operations/)
   tx.delete('x')
   await expect(saveTransactionDocument(tx, 0)).rejects.toThrow(/clock/)
   await expect(saveTransactionDocument({}, 1)).rejects.toThrow(TypeError)
   expect(put).not.toHaveBeenCalled()
})

it('propagates storage failure and prevents reuse of the sealed transaction', async () => {
   const failure = new Error('Write failed')
   const put = vi.fn().mockRejectedValue(failure)
   const { saveTransactionDocument } = createJournal({ put })
   const tx = createTransaction('client')
   tx.delete('x')
   await expect(saveTransactionDocument(tx, 1)).rejects.toBe(failure)
   await expect(saveTransactionDocument(tx, 2)).rejects.toThrow(/finished/)
   expect(put).toHaveBeenCalledTimes(1)
})

async function saveEntry(clock = 5) {
   const tx = createTransaction('client')
   tx.put({ _id: 'horse', tags: ['pony'] })
   return createJournal(pouch).saveTransactionDocument(tx, clock)
}

it('reads a frozen logical document without changing the journal', async () => {
   const entry = await saveEntry()
   const before = await pouch.info()
   const stored = await pouch.get(entry._id)
   const result = await createJournal(pouch).getTransactionDocument(entry._id)
   expect(result).toEqual(entry)
   expect(Object.isFrozen(result)).toBe(true)
   expect(() => result.operations[0].data.tags.push('other')).toThrow(TypeError)
   expect(await pouch.get(entry._id)).toEqual(stored)
   expect((await pouch.info()).update_seq).toEqual(before.update_seq)
})

it('rejects malformed first revisions', async () => {
   const id = 'tx:' + crypto.randomUUID()
   await pouch.put({ _id: id, schemaVersion: 2 })
   await expect(createJournal(pouch).getTransactionDocument(id)).rejects.toThrow(/Unsupported schemaVersion/)
})

it('rejects an otherwise valid updated entry', async () => {
   const { _id } = await saveEntry()
   await pouch.put({ ...await pouch.get(_id), clock: 6 })
   await expect(createJournal(pouch).getTransactionDocument(_id)).rejects.toThrow(/Unexpected transaction revision/)
})

it('rejects competing first revisions introduced through replication', async () => {
   const entry = await saveEntry()
   await pouch.bulkDocs([{ ...entry, _rev: '1-abcdef', clock: 7 }], { new_edits: false })
   await expect(createJournal(pouch).getTransactionDocument(entry._id)).rejects.toThrow(/Conflicting/)
})

it('rejects deleted entries', async () => {
   const { _id } = await saveEntry()
   await pouch.remove(await pouch.get(_id))
   await expect(createJournal(pouch).getTransactionDocument(_id)).rejects.toThrow(/Deleted transaction/)
})

it('rejects missing entries', async () => {
   await expect(createJournal(pouch).getTransactionDocument('tx:' + crypto.randomUUID())).rejects.toThrow()
})

it('scans from the beginning in feed order and resumes without duplicates', async () => {
   const { getChanges } = createJournal(pouch)
   const first = await saveEntry(9)
   const second = await saveEntry(2)
   const batch = await getChanges()
   expect(batch.transactions).toEqual([first, second])
   expect(Object.isFrozen(batch.transactions[0].operations[0].data.tags)).toBe(true)
   expect(batch.lastSeq).toEqual((await pouch.info()).update_seq)

   const third = await saveEntry(3)
   const next = await getChanges(batch.lastSeq)
   expect(next.transactions).toEqual([third])
   expect(await getChanges(next.lastSeq)).toEqual({ transactions: [], lastSeq: next.lastSeq })
})

it('passes opaque checkpoints through unchanged', async () => {
   const changes = vi.fn().mockResolvedValue({ results: [], last_seq: '7-end' })
   const batch = await createJournal({ changes }).getChanges('4-start')
   expect(changes).toHaveBeenCalledWith(expect.objectContaining({ since: '4-start' }))
   expect(batch).toEqual({ transactions: [], lastSeq: '7-end' })
})

it('rejects the whole batch when a later entry is malformed', async () => {
   await saveEntry()
   await pouch.put({ _id: 'tx:' + crypto.randomUUID(), schemaVersion: 2 })
   await expect(createJournal(pouch).getChanges()).rejects.toThrow(/Unsupported schemaVersion/)
})

it('detects an edit after the checkpoint', async () => {
   const { _id } = await saveEntry()
   const { getChanges } = createJournal(pouch)
   const { lastSeq } = await getChanges()
   await pouch.put({ ...await pouch.get(_id), clock: 10 })
   await expect(getChanges(lastSeq)).rejects.toThrow(/Unexpected transaction revision/)
})

it('detects a conflicting branch in the feed', async () => {
   const entry = await saveEntry()
   await pouch.bulkDocs([{ ...entry, _rev: '1-abcdef', clock: 7 }], { new_edits: false })
   await expect(createJournal(pouch).getChanges()).rejects.toThrow(/Conflicting/)
})

it('rejects tombstones in the feed', async () => {
   const { _id } = await saveEntry()
   await pouch.remove(await pouch.get(_id))
   await expect(createJournal(pouch).getChanges()).rejects.toThrow(/Deleted transaction/)
})
