import { expect, it } from 'vitest'
import { evaluateOperations } from '../src/operations.js'

it('creates, replaces and deletes documents without changing the input map', () => {
   const documents = new Map([
      ['a', { _id: 'a', old: true }],
      ['b', { _id: 'b' }],
      ['c', { _id: 'c' }]
   ])
   const before = structuredClone(documents)
   const result = evaluateOperations([
      { op: 'put', id: 'a', data: { weight: 500 } },
      { op: 'put', id: 'd', data: { name: 'Ponpon' } },
      { op: 'delete', id: 'b' }
   ], documents)
   expect(result).toEqual({
      ok: true,
      toSave: [{ _id: 'a', weight: 500 }, { _id: 'd', name: 'Ponpon' }],
      toDelete: ['b']
   })
   expect(documents).toEqual(before)
})

it('merges updates shallowly and preserves the original document', () => {
   const original = Object.freeze({ _id: 'a', name: 'Ponpon', details: { age: 5 } })
   const result = evaluateOperations([
      { op: 'update', id: 'a', data: { details: { weight: 520 } } },
      { op: 'update', id: 'a', data: { active: true } }
   ], new Map([['a', original]]))
   expect(result.toSave).toEqual([{ _id: 'a', name: 'Ponpon', details: { weight: 520 }, active: true }])
   expect(original.details).toEqual({ age: 5 })
})

it('uses only the final state after deletion and recreation', () => {
   const result = evaluateOperations([
      { op: 'delete', id: 'a' },
      { op: 'put', id: 'a', data: Object.freeze({ weight: 500 }) },
      { op: 'update', id: 'a', data: { weight: 520 } }
   ], new Map([['a', { _id: 'a', old: true }]]))
   expect(result).toEqual({ ok: true, toSave: [{ _id: 'a', weight: 520 }], toDelete: [] })
})

it('deletes an existing document once and skips absent or transient documents', () => {
   const result = evaluateOperations([
      { op: 'delete', id: 'a' },
      { op: 'delete', id: 'a' },
      { op: 'delete', id: 'b' },
      { op: 'put', id: 'c', data: {} },
      { op: 'delete', id: 'c' }
   ], new Map([['a', { _id: 'a' }]]))
   expect(result).toEqual({ ok: true, toSave: [], toDelete: ['a'] })
})

it('discards all staged changes when an update targets a missing document', () => {
   const documents = new Map([['a', { _id: 'a' }]])
   const result = evaluateOperations([
      { op: 'delete', id: 'a' },
      { op: 'put', id: 'b', data: {} },
      { op: 'update', id: 'c', data: { weight: 500 } },
      { op: 'put', id: 'c', data: {} }
   ], documents)
   expect(result).toEqual({ ok: false, reason: 'missing-document', id: 'c', operationIndex: 2 })
   expect([...documents]).toEqual([['a', { _id: 'a' }]])
})

it('rejects an update after a deletion even when the original document exists', () => {
   const result = evaluateOperations([
      { op: 'delete', id: 'a' },
      { op: 'update', id: 'a', data: {} }
   ], new Map([['a', { _id: 'a' }]]))
   expect(result).toEqual({ ok: false, reason: 'missing-document', id: 'a', operationIndex: 1 })
})

it('throws on unsupported operations', () => {
   expect(() => evaluateOperations([{ op: 'merge', id: 'a' }], new Map())).toThrow(TypeError)
})
