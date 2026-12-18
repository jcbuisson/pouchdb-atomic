export function deepFreeze(value) {
   if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return
   for (const child of Object.values(value)) deepFreeze(child)
   Object.freeze(value)
}
