**Shared search is an optional library candidate reader, not a disclosure or generation authority.** Keep one `Memory` with a database-enforced read-only driver for reads; pass the exact authorized scopes anew each time. Never expose the provisioning connection to the search consumer.

```mermaid
flowchart LR
  A[Explicit scope preparation] --> B[Covered chunks with exact scope tokens]
  B --> C[Single scoped Lucene lookup plus backend and stamp]
  C --> D[Host rechecks ready pair and visibility]
```

`prepareSharedFlatSearch(scope,{batch})` requires an exact write grant. Quiesce older writers and schema changes before enrollment; resume only writers that maintain the shared label and token. Call until ready: index population and incomplete chunk coverage return pending. Batch size bounds writes per transaction, not census work. Requalify coverage after any restore, incompatible writer or index replacement before reopening. No read registers scopes, backfills or mints a stamp.

`searchSharedFlatChunks(scopes,{query,limit})` accepts 1–64 exact flat names and returns at most 40 **chunk** candidates. Multiple candidates can belong to one conversation. Hex-encoded scope terms constrain Lucene before its limit; a matching parent in the same scope is required. Ready responses include `backend_digest`, `generation`, and `hits`; invalid coverage or stamp yields unavailable, never permission to show an empty successful search. A failed statement cannot attest metadata. Callers must compare the observed graph stamp to their current ready generation and store pair, and recheck origin, current access, and forget status before exposing any hit. No backend identity, score, snippet, count or omission flag from this internal API is a visibility grant. No route activation or latency qualification is implied.
