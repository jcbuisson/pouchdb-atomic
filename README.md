# pouchdb-atomic

Use the transactional capabilities of IndexeDB.



AtomicDB is the main public JavaScript class of our library, defined in src/atomic-db.js and exported by src/index.js.

It provides a unified interface to the two underlying databases:

              Application
                   │
               AtomicDB
               /      \
          PouchDB     Dexie
          journal     localDB

Application developers interact exclusively with AtomicDB.

```
import { AtomicDB } from '@jcbuisson/pouchdb-atomic'

const db = new AtomicDB('my-database')

await db.ready()

await db.put({ _id: 'horse:123', weight: 500 })

const horse = await db.get('horse:123')

await db.close()
```

Each instance internally manages:

- A PouchDB database containing transaction documents.
- A Dexie database containing current logical documents.
- Transaction creation and application.
- Crash recovery and deterministic replay.
- Live journal observation.
