# Chapters 1–4 deterministic preview audit

Date

2026-12-04 (Asia/Shanghai)

## Results

The current adopted drafts were assessed with the pure deterministic anti-AI style rule engine. Full `QualityGateService.preview` could not construct a fresh quality context for any of the four chapters because the stored Writer source no longer matches current source state. Each full preview returned `WRITER_SOURCE_CHANGED`. Continuity preview findings and metrics are therefore unavailable for chapters 1–4.

A follow-up read-only inspection confirmed that the current drafts' source manifests do not contain the later-added per-component Writer-context fingerprint snapshot. Rebuilding the current context returns `WRITER_SOURCE_CHANGED` without component mismatch names, so the exact historical context component cannot be recovered from these drafts. The failure is consistent with the freshness guard and does not establish that the current prose is invalid. Rebinding old assessments or bypassing the freshness check would be unsafe without the original context evidence.

| Chapter | Draft length (WriterWordCounter units) | Style findings | Severity counts | Rule codes | Characters | Paragraphs | Sentences | Dialogue ratio | Effective formal state |
|---:|---:|---:|---|---|---:|---:|---:|---:|---|
| 1 | 2,973 | 3 | 3 minor | `REPEATED_SENTENCE_PREFIX` | 4,025 | 45 | 160 | 0.318758 | `STALE` |
| 2 | 2,803 | 6 | 6 minor | `REPEATED_SENTENCE_PREFIX` | 3,986 | 80 | 177 | 0.000000 | `STALE` |
| 3 | 2,948 | 2 | 2 minor | `REPEATED_SENTENCE_PREFIX` | 3,712 | 71 | 174 | 0.156519 | `STALE` |
| 4 | 2,550 | 3 | 3 minor | `REPEATED_SENTENCE_PREFIX` | 3,078 | 46 | 118 | 0.166667 | `STALE` |

Chapter 4's effective freshness reasons also include `QUALITY_WRITER_WORD_COUNT_OUT_OF_RANGE`. The style-only pass does not clear or replace any formal assessment state.

## State and execution boundary

The isolated Tidal Echo database was opened with URI `mode=ro` and `PRAGMA query_only=ON`. No Provider was called. The style engine evaluated the adopted draft text in memory and returned only aggregate metrics, rule codes, and severity counts. No excerpts or prose were emitted.

Each full quality preview attempt left the SQLAlchemy session with zero dirty, new, or deleted objects. The follow-up context rebuild also used SQLite URI `mode=ro` with `PRAGMA query_only=ON` and had zero dirty, new, or deleted objects. A separate read-only session confirmed for all four chapters that the current draft ID and fingerprint, stored chapter quality status, current assessment ID and status, and assessment count were unchanged. The stored chapter and assessment status fields still say `PASS`; their effective states remain `STALE` because the existing assessments no longer match current source state.
