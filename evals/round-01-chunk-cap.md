# Memory hill climb: chunk cap, round 1

**Keep the 1,920-token cap for this treatment.** Lowering the cap to 1,536 lost four top-five hits on dense fictional queries, gained none, and produced eight more chunks. Both arms retained gold-span coverage for all 13 queries.

```mermaid
flowchart LR
  F[Fixed fictional corpus and embedding setup] --> A[1,920-token control]
  F --> B[1,536-token candidate]
  A --> C[Same exact-cosine scorer]
  B --> C
  C --> D[Retain control]
```

| Metric | 1,920 control | 1,536 candidate |
|---|---:|---:|
| Embedded recall@1, all | 4/13 | 1/13 |
| Embedded recall@5, all | 13/13 | 9/13 |
| Embedded recall@10, all | 13/13 | 11/13 |
| Embedded recall@5, dense | 9/9 | 5/9 |
| Embedded recall@5, ordinary | 4/4 | 4/4 |
| Gold spans covered by a full chunk | 13/13 | 13/13 |
| Derived gaps / over-context chunks | 0 / 0 | 0 / 0 |
| Derived chunks | 49 | 57 |
| Embedded inputs (documents + queries) | 62 | 70 |
| Stored MRR@10 | 0.564 | 0.282 |

The four top-five losses were all in the dense subset: two base64 queries fell from ranks 3 and 2 to ranks 7 and 8, respectively; two log queries fell from rank 3 to outside the top ten. Full coverage passed, but both regression gates failed. Both arms were freshly measured; earlier evaluations were not reused.

**Method.** A separately sealed external harness used the same fictional corpus, embeddinggemma at 768 dimensions via local Ollama 0.21.0, word and overlap settings, and exact-cosine scorer for both arms. Only the token cap changed. Gold-span coverage and context fit use the pinned local tokenizer; a two-input compatibility witness matched server counts at 11 and 1,900 tokens, not a per-input no-truncation attestation. The arms ran sequentially once; this is not a latency or cost benchmark, end-to-end answer or citation evidence, or production qualification.

**Reproducibility pins:** library commit `6e14209cb10192667c57b36ff30e07e517225374`; evaluator `source-memory.chunk-eval/1`; corpus digest `0af32ec0f218c58e5427e5ee4d2d919050b8b49a0dac9a2447dd1a4c9bf6d3a5`; harness SHA-256 `26072f7e3707d9872b0f35d93c6aa0497c7b8f282abb316182d8b8624e0bd4c9`; paired-result SHA-256 `312c79a080bf5e22372e044d96c58740bc3640b810fdd16d33cad1fe3337bd32`.

Retrieval reranking, distillation, and remote embedding were not run in this round. No combination result yet.
