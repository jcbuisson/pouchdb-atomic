import 'fake-indexeddb/auto'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { createTransaction } from '../src/transaction.js'
import { createJournal } from '../src/journal.js'

let pouch

beforeAll(async () => {
  vi.stubGlobal('self', globalThis)
  const { default: PouchDB } = await import('pouchdb-browser')
  pouch = new PouchDB('journal-' + crypto.randomUUID())
})

afterAll(async () => {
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

async function saveEntry() {
  const tx = createTransaction('client')
  tx.put({ _id: 'horse', tags: ['pony'] })
  return createJournal(pouch).saveTransactionDocument(tx, 5)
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
