# Architecture of @jcbuisson/pouchdb-atomic

This document defines the first version's design. The guarantees below depend on a complete, immutable journal and successful local storage operations.

## Storage and visibility

Each database belongs to one authorization scope. PouchDB stores one immutable document per logical transaction. Standard PouchDB replication transfers those documents to and from CouchDB. All application reads use a derived Dexie database.

| Dexie table | Contents |
| --- | --- |
| `documents` | Current logical documents keyed by `_id` |
| `appliedTransactions` | One row per processed transaction ID with its order key, applied or rejected outcome and any deterministic rejection reason |
| `metadata` | Local journal identity, opaque changes checkpoint, greatest processed order key and Lamport clock |

The local journal identity binds a checkpoint to the PouchDB instance that issued it. Missing or incompatible metadata requires a rebuild. A complete journal can reconstruct all logical state and outcomes. A fresh scan supplies a new checkpoint.

A successful PouchDB write and a Dexie commit are separate durability boundaries. Until the Dexie commit, readers can see the previous state. No global ACID or distributed serializability guarantee applies.

## Journal contract

A version 1 entry has this shape.

```json
{
  "_id": "tx:550e8400-e29b-41d4-a716-446655440000",
  "type": "transaction",
  "schemaVersion": 1,
  "clientId": "client-123",
  "clock": 42,
  "timestamp": 1797580800000,
  "operations": [
    { "op": "put", "id": "horse:123", "data": { "weight": 500 } },
    { "op": "update", "id": "horse:123", "data": { "weight": 520 } },
    { "op": "delete", "id": "horse:789" }
  ]
}
```

Generate each transaction ID from a cryptographically random UUID. The client ID identifies the writer. The timestamp records wall time for diagnostics. Neither determines ordering. PouchDB revision metadata stays internal to the journal.

Validate local entries before persistence and validate every incoming entry before processing. Check the envelope, supported version, IDs, positive safe integer clock, timestamp, nonempty operation list and operation payloads. Require JSON data that round-trips without loss. Reject functions, unsafe property writes and attempts to change logical identity or supply revision metadata. Keep the logical ID in the operation's `id` field, outside `data`.

An invalid entry, unsupported version, conflicting revision, mutation or deletion of a transaction is a journal integrity error. Report it and stop before advancing past it. Recovery requires correcting the journal or upgrading the reader. A repeated ID qualifies as a duplicate only for the same immutable entry. Client checks alone cannot prove journal integrity.

## Local writes and ordering

Single-document writes use `atomic(callback)`. The callback records operations in order. A callback failure discards the batch before persistence. Replay executes only serialized operations.

Use one local queue per instance and an exclusive Web Lock named for the shared local database. All cooperating tabs use the same lock for clock allocation, journal appends, checkpoint processing and rebuilds. Reload shared metadata after acquiring the lock. Keep application callbacks outside the lock. Replication may append entries concurrently. Web Locks are required for this coordination design. An in-memory queue alone cannot coordinate tabs.

1. Catch up with locally available changes under the lock.
2. Allocate one more than the greatest observed or allocated clock and persist the reservation in Dexie. Fail explicitly on overflow. Gaps are harmless.
3. Append the validated entry to PouchDB once.
4. Drain the local changes feed through the new entry and return its committed outcome.

On receipt, persist the maximum of the stored clock and the incoming clock, including for rejected entries. Preserve higher reservations during rebuild. After loss of Dexie, recover the observed maximum from the journal before allowing writes.

Sort by numeric clock, then by transaction ID in ascending code-unit order. Use the same comparison on every replica. PouchDB sequence tokens serve only as local feed cursors. Never sort, increment or compare them to establish transaction order.

## Deterministic application

Evaluate each operation against the result of earlier operations in the same transaction.

| Operation | Existing document | Missing document |
| --- | --- | --- |
| `put` | Replace all user fields | Create |
| `update` | Shallow merge supplied fields | Reject the whole transaction |
| `delete` | Remove | Succeed with no change |

Later puts replace earlier creations. Later updates overwrite overlapping fields and preserve unrelated fields. A delete after an update removes the document. An update after a delete rejects its transaction unless an intervening put recreated the document. Repeated deletes succeed.

Stage touched documents until every operation succeeds. Discard all staged changes on semantic rejection. For incremental application, read, evaluate and commit within one Dexie read-write transaction spanning all three tables. Commit either the successful changes or a rejection with no document changes, together with the outcome, clock, greatest processed key and checkpoint. Unexpected exceptions abort the entire Dexie transaction. Storage failures remain retryable and never produce semantic rejections.

## Changes, replay and recovery

At startup, `ready()` drains a finite PouchDB changes feed from the stored checkpoint, or from the beginning for a fresh view. Resume live observation from the caught-up cursor. Feed notifications schedule serialized drains. Each drain reads the current committed cursor under the lock. Resume interrupted feeds from that cursor.

- For an identical processed entry, advance the checkpoint without repeating its effects.
- For a new key after the greatest processed key, apply incrementally.
- For an earlier key, rebuild from the complete local journal. Include previously rejected transactions.

For a rebuild, read a finite changes feed from the beginning with documents included. Use the ending sequence returned by that same scan. Validate and deduplicate entries, sort them and evaluate them from empty state in memory. Publish the entire replacement view, outcomes and metadata in one Dexie read-write transaction. Keep PouchDB I/O outside Dexie transactions. Discard any older pending batch and resume from the scan's ending sequence so concurrent arrivals are processed. Explicit `rebuild()` uses the same procedure.

For example, an update at clock 11 can initially fail because its document is missing. A late put at clock 10 can make the update succeed on replay. A late delete can likewise invalidate a previously successful update. Equal valid transaction sets converge because every replica evaluates the same ordered operations from the same empty state.

| Interruption | Recovery |
| --- | --- |
| Before append | No journal entry to apply. A reserved clock may be skipped. |
| After append, before materialization | The next drain discovers the entry. |
| During a Dexie write or rebuild | IndexedDB rolls back the incomplete commit. Resume at the previous cursor. |
| After commit, before acknowledgement | The checkpoint and outcome already committed together. Duplicate delivery is harmless. |
| During replication | Resume standard replication. Process locally persisted entries independently. |

## API outcomes and reads

`atomic()` resolves after local application. A semantic rejection reports the persisted transaction ID and reason. If persistence succeeded but processing failed, report the ID and pending outcome separately. Retrying with a new ID creates a distinct transaction. A crash before acknowledgement can leave the caller uncertain about success.

Replication progress and errors belong to the sync handle. A local success gives no assurance of remote delivery. A replicated transaction may be rejected locally or remotely during replay.

Use one Dexie read transaction per consistent read, including all database reads within a single `liveQuery` evaluation. Keep external asynchronous work outside that transaction. Dexie live queries may skip intermediate commits. Each emission must represent one committed view. Initially support exact equality on top-level scalar fields combined by implicit AND. Reject unsupported Mango operators and query options explicitly.

## Trust and operational limits

Replication discloses every operation and payload in a transaction to its recipients. Use separate databases for separate scopes. A trusted server or replication proxy must authenticate peers, authorize reads and writes for the whole scope, check every operation and validate the transaction schema. It must enforce create-only transaction IDs and reject changes, conflicting histories and deletions on every ingestion path, including replication. Standard replication alone provides no such enforcement.

Retain the complete journal. Deleting history can prevent offline peers from reconstructing missing state or reconsidering earlier rejections. An offline peer may also reintroduce old entries. Full replay costs memory for the journal and candidate state, and sorting costs O(n log n) for n transactions. Repeated late arrivals can trigger repeated rebuilds. Future snapshots must preserve enough history to handle insertions before the snapshot boundary. Version 1 performs no automatic history pruning.
