# Flat chunk search

`Memory.searchFlatChunks(scope, input)` is a read-only library call for supplemental search in one authorized flat scope. It uses the existing chunk full-text index. It does not search records, call models, expand hits into evidence bundles, or provision an index.

| Input | Meaning |
|---|---|
| `scope` | One exact scope, 1–64 ASCII letters, digits, underscores or hyphens. No subtree or set. |
| `query` | Literal text, at most 256 characters. Up to 64 word tokens are matched as alternatives. Operators in the input are not interpreted and the final word is not prefix-matched. For nonempty input with no word tokens, report the observed backend identity and index readiness with no hits; do not run a full-text query. |
| `limit` | 1–20 conversations, default 10. |
| `per_conversation` | Omit or set to 1. Grouping uses `source` plus `conversation_id`. |

The reply contains `scope`, `status`, `reason`, `backend_digest`, `bounded`, and `hits`. `backend_digest` is the lowercase SHA-256 digest of `[system, database_id, record_contract]`, with the database identity observed in the same read transaction as index readiness and any full-text query. A failed operation returns `backend_digest: null` and no hits. The digest identifies the backend, not a revision of its contents. Each hit contains `source`, `conversation_id`, `turn_id`, `chunk_id`, `score`, `snippet`, and `occurred_at` (source event time, or null). Snippets are plain text, at most 240 UTF-16 code units. Returned candidates are ordered by score descending, then by turn ID and chunk ID. One search asks the full-text procedure for at most four times the requested hit limit; it does not guarantee exhaustiveness or bound index execution time. `bounded: true` indicates the candidate pool saturated, the output limit omitted another conversation, or a legacy row lacked indexed lineage identifiers.

| Status | Reason |
|---|---|
| `ready` | `null` |
| `pending` | `index_populating` |
| `unavailable` | `index_missing`, `index_unavailable`, or `search_failed` |

Invalid inputs and unauthorized scopes throw `invalid_input` and `scope_denied` respectively. The operation checks readiness before the candidate search in the same read transaction. Only a ready result can carry hits. Both database operations use explicit Neo4j READ transactions; this is defense in depth, not a database role.

## CLI

```sh
source-memory search --scope example --config config.json --input query.json
```

The input file is required; stdin is not read. A value following `--scope` is a scope name even when spelled `-h` or `--help`; it requires the same read grant as any other scope. It must be a JSON object with `query` and optional `limit` only. The CLI adds `ok: true` to the reply, including `pending` and `unavailable`. Invalid requests follow the ordinary CLI error and exit conventions. A trusted host must choose the subcommand, scope and paths; this CLI is not itself a search-only service.

**Visibility:** this returns retained candidates, not permission to display them. If the host has a forget or visibility policy, it must verify each candidate with its authoritative source before publishing anything. An unknown identity or unavailable authority is not permission. In a read-only host, use a dedicated database reader and a configuration with one exact read grant, no write grants, and no model endpoints. Application scope grants do not replace database privileges.
