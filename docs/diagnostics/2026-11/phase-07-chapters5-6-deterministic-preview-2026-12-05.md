# Chapters 5–6 deterministic quality preview

Date

2026-12-05 (Asia/Shanghai)

## Result

| Chapter | Current draft | Effective quality state | Deterministic findings | Continuity findings | Current content fingerprint |
|---:|---:|---|---:|---:|---|
| 5 | v18 | `FAILED` | 3 | 1 | `writer-content-v1:4bfcd3d4f54a2e32826e1c567574043bcf3ec8c2fdb2f630dbe6c051ed913eb0` |
| 6 | v8 | `NOT_ASSESSED` | 6 | 20 | `writer-content-v1:2497cb4a5285dacf3190f4bb7c2372fb6f1bac4dc4d596be153169b323ab1177` |

Chapter 5 deterministic rule codes were `REPEATED_PARAGRAPH_OPENING` and `REPEATED_SENTENCE_PREFIX`. Its continuity finding was `PLAN_REQUIRED_EVENT_REVIEW_REQUIRED`.

Chapter 6 deterministic findings included `REPEATED_SENTENCE_PREFIX`. Its continuity findings included `PLAN_REQUIRED_EVENT_REVIEW_REQUIRED` and `WORLD_RESOLUTION_LINEAGE_MISSING`.

The preview does not create a formal assessment or change chapter status. Chapter 5 remains `FAILED` because its current formal Critic assessment failed output validation. Chapter 6 v8 remains `NOT_ASSESSED`; the preview does not address the unresolved semantic review of its 18 Canon resolutions.

## Execution boundary

`QualityGateService.preview` ran against the isolated Phase 07 SQLite database through a URI read-only connection with `PRAGMA query_only=ON`. Provider and embedding provider were disabled. The runner serialized only chapter numbers, fingerprints, finding counts, static rule codes, and state-integrity booleans. It did not print, persist, or log manuscript prose, excerpts, prompts, or responses.

For both chapters, the current-draft and assessment pointers and row counts were unchanged before and after preview, and the SQLAlchemy unit of work remained clean. A separate redacted progress projection confirmed the effective states above, `content_included=false`, `USAGE_UNKNOWN`, and zero in-flight calls. No database, export, ledger, or provider configuration was modified.
