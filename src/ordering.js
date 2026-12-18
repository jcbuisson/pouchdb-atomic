/**
 * Compare Lamport clocks, breaking ties by locale-independent ID order.
 * @param {{clock: number, _id: string}} a
 * @param {{clock: number, _id: string}} b
 * @returns {number} Negative if a precedes b, positive if it follows, zero for equal keys.
 */
export function compareTransactionOrder(a, b) {
   if (a.clock !== b.clock) return a.clock - b.clock
   if (a._id === b._id) return 0
   return a._id < b._id ? -1 : 1
}
