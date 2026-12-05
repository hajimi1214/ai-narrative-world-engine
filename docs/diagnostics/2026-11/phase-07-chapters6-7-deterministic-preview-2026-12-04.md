# Chapters 6–7 deterministic quality previews

Date

2026-12-04 (Asia/Shanghai)

## Results

These are deterministic, read-only previews of the current adopted drafts. Preview findings are diagnostic evidence and do not replace the formal quality assessments or change the current formal `PASS` states.

| Chapter | Draft length (WriterWordCounter units) | Deterministic findings | Continuity findings | Severity counts | Rule codes | Scenes | Timeline / location errors | Required events verified | Scene beats |
|---:|---:|---:|---:|---|---|---:|---:|---:|---:|
| 6 | 2,799 | 6 | 20 | 20 blocking, 6 minor | `PLAN_REQUIRED_EVENT_REVIEW_REQUIRED`, `REPEATED_SENTENCE_PREFIX`, `WORLD_RESOLUTION_LINEAGE_MISSING` | 9 | 0 / 0 | 0 / 2 | 5 / 5 |
| 7 | 2,800 | 6 | 8 | 8 blocking, 6 minor | `PLAN_REQUIRED_EVENT_REVIEW_REQUIRED`, `REPEATED_SENTENCE_PREFIX`, `WORLD_RESOLUTION_LINEAGE_MISSING` | 9 | 0 / 0 | 0 / 5 | 5 / 5 |

## Execution boundary

The previews called `QualityGateService.preview` with reviewer execution disabled. The isolated SQLite database was opened with URI `mode=ro` and `PRAGMA query_only=ON`. Both calls made zero Provider requests. Before and after each call, the SQLAlchemy session had zero dirty, new, or deleted objects. Re-query confirmed that each chapter's current draft, formal quality status, current assessment ID, and assessment count were unchanged.

The rule codes identify missing review/evidence inputs for the deterministic preview path. The preview intentionally does not supply Critic review payloads, so its counts must not be interpreted as a replacement for the persisted formal assessment. The formal statuses for both chapters remain `PASS`.
