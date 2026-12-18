function fields(record, label) {
   if (record === null || typeof record !== 'object' ||
         ![Object.prototype, null].includes(Object.getPrototypeOf(record))) {
      throw new TypeError(label + ' must be a plain object')
   }
   return Reflect.ownKeys(record).map(key => {
      const field = Object.getOwnPropertyDescriptor(record, key)
      if (typeof key !== 'string' || !field.enumerable || !Object.hasOwn(field, 'value')) {
         throw new TypeError('Invalid ' + label + ' field')
      }
      return [key, field.value]
   })
}

/** Capture top-level scalar equalities before starting an asynchronous read. */
export function compileSelector(query) {
   const options = fields(query, 'query')
   for (const [key] of options) {
      if (key !== 'selector') throw new TypeError('Unsupported query option: ' + key)
   }
   if (!options.length) throw new TypeError('Missing selector')

   const conditions = fields(options[0][1], 'selector')
   for (const [key, value] of conditions) {
      if (key.startsWith('$')) throw new TypeError('Unsupported selector operator: ' + key)
      if (!key || key.includes('.')) throw new TypeError('Unsupported selector field: ' + key)
      if (value !== null && typeof value !== 'string' && typeof value !== 'boolean' && !Number.isFinite(value)) {
         throw new TypeError('Only scalar equality is supported for field: ' + key)
      }
   }

   return document => conditions.every(([key, value]) =>
      Object.hasOwn(document, key) && document[key] === value)
}
