# Chapters 1–7 deterministic quality preview

Date

2026-12-05 (Asia/Shanghai)

## Result

| Chapter | Current draft | Effective quality state | Preview result |
|---:|---:|---|---|
| 1 | v34 | `STALE` | `WRITER_SOURCE_CHANGED` |
| 2 | v2 | `STALE` | `WRITER_SOURCE_CHANGED` |
| 3 | v15 | `STALE` | `WRITER_SOURCE_CHANGED` |
| 4 | v3 | `STALE` | `WRITER_SOURCE_CHANGED` |
| 5 | v18 | `FAILED` | 3 deterministic findings, 1 continuity finding |
| 6 | v8 | `NOT_ASSESSED` | 6 deterministic findings, 20 continuity findings |
| 7 | v2 | `PASS` | 6 deterministic findings, 8 continuity findings |

For chapter 5, the deterministic rule codes were `REPEATED_PARAGRAPH_OPENING` and `REPEATED_SENTENCE_PREFIX`; its continuity code was `PLAN_REQUIRED_EVENT_REVIEW_REQUIRED`.

For chapters 6 and 7, the deterministic code was `REPEATED_SENTENCE_PREFIX`. Both had continuity codes `PLAN_REQUIRED_EVENT_REVIEW_REQUIRED` and `WORLD_RESOLUTION_LINEAGE_MISSING`.

Chapter 1–4 previews could not produce a deterministic report because their writer source context is stale. Chapters 5–7 previews add local diagnostic evidence only. They do not create or replace formal quality assessments. Chapter 6 v8's semantic review of its 18 unresolved Canon resolutions remains open.

Current content fingerprints for chapters 5–7 were:

- Chapter 5 `writer-content-v1:4bfcd3d4f54a2e32826e1c567574043bcf3ec8c2fdb2f630dbe6c051ed913eb0`
- Chapter 6 `writer-content-v1:2497cb4a5285dacf3190f4bb7c2372fb6f1bac4dc4d596be153169b323ab1177`
- Chapter 7 `writer-content-v1:ec72ad7353f4f5f028da1be4dc5db88d16bdd66b3c0e967bf7497b9482fcc0d0`

## Execution boundary

Previews ran against the isolated Phase 07 SQLite database through a URI read-only connection with `PRAGMA query_only=ON`. Provider and embedding provider were disabled. The runner emitted only chapter numbers, versions, effective states, fingerprints, rule counts/codes, and read-only integrity indicators. It did not print, persist, or log prose, excerpts, prompts, or responses.

For all seven chapters, draft and assessment pointers and row counts were unchanged across the preview attempts, and the SQLAlchemy unit of work remained clean. A separate redacted progress projection confirmed the effective states above, `content_included=false`, `USAGE_UNKNOWN`, and zero in-flight calls. No database, export, ledger, or provider configuration was modified.
