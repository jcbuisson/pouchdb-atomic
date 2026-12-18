import { describe, expect, it, vi } from 'vitest'
import { createTransactionBuilder } from '../src/transaction.js'

describe('createTransactionBuilder', () => {
  it('builds a serializable version 1 entry in call order', () => {
    const { tx, finish } = createTransactionBuilder('client')
    tx.put({ _id: 'horse', weight: 500 })
    tx.update('horse', { weight: 520 })
    tx.delete('horse')
    const entry = finish(42)
    expect(entry).toEqual({
      _id: expect.stringMatching(/^tx:/),
      type: 'transaction',
      schemaVersion: 1,
      clientId: 'client',
      clock: 42,
      timestamp: expect.any(Number),
      operations: [
        { op: 'put', id: 'horse', data: { weight: 500 } },
        { op: 'update', id: 'horse', data: { weight: 520 } },
        { op: 'delete', id: 'horse' }
      ]
    })
    expect(JSON.parse(JSON.stringify(entry))).toEqual(entry)
  })

  it('assigns independent IDs even with identical inputs', () => {
    function build() {
      const { tx, finish } = createTransactionBuilder('client')
      tx.delete('x')
      return finish(1)
    }
    expect(build()._id).not.toBe(build()._id)
  })

  it('captures nested values at each call and leaves caller data mutable', () => {
    const { tx, finish } = createTransactionBuilder('client')
    const tags = ['a']
    const doc = { _id: 'x', nested: { tags } }
    tx.put(doc)
    doc._id = 'y'
    tags.push('b')
    tx.update('x', { tags })
    tags.push('c')
    const entry = finish(1)
    tags.push('d')
    expect(entry.operations[0]).toEqual({ op: 'put', id: 'x', data: { nested: { tags: ['a'] } } })
    expect(entry.operations[1].data.tags).toEqual(['a', 'b'])
  })

  it('freezes the full result and closes the builder', () => {
    const { tx, finish } = createTransactionBuilder('client')
    tx.put({ _id: 'x', items: [{ n: 1 }] })
    const entry = finish(1)
    expect(() => { entry.clock = 2 }).toThrow(TypeError)
    expect(() => entry.operations.pop()).toThrow(TypeError)
    expect(() => { entry.operations[0].data.items[0].n++ }).toThrow(TypeError)
    expect(() => tx.delete('x')).toThrow(/finished/)
    expect(() => finish(2)).toThrow(/finished/)
  })

  it('rejects empty batches and invalid final clocks', () => {
    const { tx, finish } = createTransactionBuilder('client')
    expect(() => finish(1)).toThrow(/operations/)
    tx.delete('x')
    expect(() => finish(0)).toThrow(/clock/)
  })

  it('rejects invalid inputs before appending them', () => {
    const { tx, finish } = createTransactionBuilder('client')
    expect(() => tx.put(null)).toThrow(TypeError)
    expect(() => tx.put({})).toThrow(TypeError)
    expect(() => tx.put({ _id: 'x', _rev: '1-a' })).toThrow(TypeError)
    expect(() => tx.update('x', { _id: 'y' })).toThrow(TypeError)
    expect(() => tx.update('x', { [Symbol()]: 1 })).toThrow(TypeError)
    expect(() => tx.delete('')).toThrow(TypeError)
    expect(() => finish(1)).toThrow(/operations/)
  })

  it('does not execute getters when capturing inputs', () => {
    const { tx } = createTransactionBuilder('client')
    const get = vi.fn()
    const field = { get, enumerable: true }
    expect(() => tx.put(Object.defineProperty({}, '_id', field))).toThrow(TypeError)
    const data = Object.defineProperty({ _id: 'x' }, 'name', field)
    expect(() => tx.put(data)).toThrow(TypeError)
    expect(() => tx.update('x', { data })).toThrow(TypeError)
    expect(get).not.toHaveBeenCalled()
  })
})
