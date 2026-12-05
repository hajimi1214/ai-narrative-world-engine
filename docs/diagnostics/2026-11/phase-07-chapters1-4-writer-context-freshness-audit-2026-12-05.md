# Chapters 1–4 Writer context freshness audit

Date

2026-12-05 (Asia/Shanghai)

## Result

| Chapter | Current draft | Chapter source fingerprint | Rebuilt Writer context fingerprint | Preview outcome |
|---:|---:|---|---|---|
| 1 | v34 | Matches current source | Mismatch | `WRITER_SOURCE_CHANGED` |
| 2 | v2 | Matches current source | Mismatch | `WRITER_SOURCE_CHANGED` |
| 3 | v15 | Matches current source | Mismatch | `WRITER_SOURCE_CHANGED` |
| 4 | v3 | Matches current source | Mismatch | `WRITER_SOURCE_CHANGED` |

The four drafts' `source_manifest` values do not contain the component-level Writer context fingerprints required to identify which context component changed. The mismatch therefore cannot be safely repaired by replacing a fingerprint with the current value. Doing so would erase the evidence that the persisted draft was created from a different context.

Keep these drafts `STALE` until they can be regenerated or validated against the current Writer context and formally assessed. Chapter 4 also remains below its required minimum of 2,700 WriterWordCounter units.

## Execution boundary

The audit used the isolated Phase 07 SQLite database through a URI read-only connection with `PRAGMA query_only=ON`; Provider and embedding provider were disabled. It inspected source fingerprints, context fingerprints, version metadata, and collection counts only. It did not emit or persist manuscript prose, prompts, responses, or excerpts. Chapter pointers and row counts stayed unchanged, and the ORM unit of work remained clean. No database, export, or Provider configuration was modified.
