import { describe, expect, it } from 'vitest'
import { validateTransaction } from '../src/validation.js'

function transaction() {
   return {
      _id: 'tx:550e8400-e29b-41d4-a716-446655440000',
      type: 'transaction',
      schemaVersion: 1,
      clientId: 'client-123',
      clock: 42,
      timestamp: 1797580800000,
      operations: [
         { op: 'put', id: 'horse:123', data: { weight: 500 } },
         { op: 'update', id: 'horse:123', data: { weight: 520 } },
         { op: 'delete', id: 'horse:789' }
      ]
   }
}

function validateData(data) {
   const tx = transaction()
   tx.operations[0].data = data
   validateTransaction(tx)
}

describe('validateTransaction', () => {
   it('accepts ordered operations without changing the transaction', () => {
      const tx = transaction()
      const before = structuredClone(tx)
      validateTransaction(tx)
      expect(tx).toEqual(before)
   })

   it('accepts nested JSON and shared objects without cycles', () => {
      const shared = { values: [true, null, 'horse', 1.5] }
      validateData({ a: shared, b: shared })
   })

   it('leaves document existence checks to materialization', () => {
      const tx = transaction()
      tx.operations.shift()
      validateTransaction(tx)
   })

   it('identifies unsupported versions explicitly', () => {
      expect(() => validateTransaction({ schemaVersion: 2 })).toThrow(/Unsupported schemaVersion/)
   })

   it.each([null, [], {}, 'tx'])('rejects invalid envelope %#', value => {
      expect(() => validateTransaction(value)).toThrow(TypeError)
   })

   it.each([
      { _id: 'tx:bad' }, { type: 'document' }, { clientId: ' ' }, { clientId: 1 },
      { clock: 0 }, { clock: 1.5 }, { clock: 2 ** 53 }, { timestamp: -1 },
      { timestamp: 'now' }, { operations: [] }, { operations: {} }, { _rev: '1-a' }
   ])('rejects invalid transaction fields %#', fields => {
      expect(() => validateTransaction({ ...transaction(), ...fields })).toThrow(TypeError)
   })

   it.each([
      null, { op: 'merge', id: 'x', data: {} }, { op: 'put', id: 'x' },
      { op: 'update', id: 'x', data: [] }, { op: 'delete', id: '' },
      { op: 'delete', id: 'x', data: {} }, { op: 'put', id: 1, data: {} }
   ])('reports the malformed operation index %#', operation => {
      const tx = transaction()
      tx.operations.push(operation)
      expect(() => validateTransaction(tx)).toThrow(/operations\[3\]/)
   })

   it.each(['_id', '_rev', '_deleted', '_attachments', '_revisions'])('rejects %s', key => {
      expect(() => validateData({ [key]: 'x' })).toThrow(/reserved/)
   })

   it.each(['__proto__', 'constructor', 'prototype'])('rejects nested unsafe key %s', key => {
      expect(() => validateData({ nested: [{ [key]: {} }] })).toThrow(/unsafe/)
   })

   it.each([undefined, () => {}, Symbol(), 1n, NaN, Infinity, -0, new Date(), new Map(),
      Array(1), Object.assign([], { extra: 1 }), { [Symbol()]: 1 }])('rejects lossy JSON %#', value => {
      expect(() => validateData({ value })).toThrow(TypeError)
   })

   it('rejects cycles', () => {
      const data = {}
      data.self = data
      expect(() => validateData(data)).toThrow(/cycle/)
   })

   it('rejects accessors without invoking them', () => {
      expect(() => validateData({ get name() { throw new Error('invoked') } })).toThrow(/data fields/)
   })
})
