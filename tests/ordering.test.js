import { expect, it } from 'vitest'
import { compareTransactionOrder } from '../src/ordering.js'

it('orders clocks numerically before comparing IDs', () => {
   const first = { clock: 2, _id: 'tx:f' }
   const second = { clock: 10, _id: 'tx:a' }
   expect(compareTransactionOrder(first, second)).toBeLessThan(0)
   expect(compareTransactionOrder(second, first)).toBeGreaterThan(0)
})

it('breaks clock ties by code unit regardless of arrival order', () => {
   const first = { clock: 5, _id: 'tx:B' }
   const second = { clock: 5, _id: 'tx:a' }
   expect([second, first].sort(compareTransactionOrder)).toEqual([first, second])
   expect([first, second].sort(compareTransactionOrder)).toEqual([first, second])
})

it('compares a transaction and its stored order key as equal', () => {
   const key = { clock: 7, _id: 'tx:a' }
   expect(compareTransactionOrder({ ...key, timestamp: 123 }, key)).toBe(0)
})
