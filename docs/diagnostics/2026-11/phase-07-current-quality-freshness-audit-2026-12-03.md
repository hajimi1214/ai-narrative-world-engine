# Phase 07 current quality freshness audit

Date

2026-12-03 (Asia/Shanghai)

## Source and method

Read-only audit of `%LOCALAPPDATA%\AI Narrative World Engine\phase07-runs\tidal-echo\tidal-echo.sqlite` through the current `GET /projects/{project}/chapters/{chapter}/quality` handler logic and `QualityAssessmentFreshnessChecker`. SQLite ran with `PRAGMA query_only=ON`. Chapter, assessment, draft, and finding row counts remained unchanged. No prose, prompt, response, or private manuscript text was included in the output. No Provider call occurred.

## Stored and effective status

| Chapter | Stored chapter status | Stored assessment | Effective quality status | Freshness result |
|---:|---|---|---|---|
| 1 | `QUALITY_APPROVED` | `PASS`, 84 | `STALE` | `WRITER_SOURCE_CHANGED` |
| 2 | `QUALITY_APPROVED` | `PASS`, 92 | `STALE` | `WRITER_SOURCE_CHANGED` |
| 3 | `QUALITY_APPROVED` | `PASS`, 90 | `STALE` | `WRITER_SOURCE_CHANGED` |
| 4 | `QUALITY_APPROVED` | `PASS`, 84 | `STALE` | `WRITER_SOURCE_CHANGED`, `QUALITY_WRITER_WORD_COUNT_OUT_OF_RANGE` |
| 5 | `DRAFT` | latest assessment `FAILED`, no score | `FAILED` | Current assessment is bound to v18; Critic output was invalid |
| 6 | `QUALITY_APPROVED` | `PASS`, 86 | `PASS` | Fresh |
| 7 | `QUALITY_APPROVED` | `PASS`, 82 | `PASS` | Fresh |
| 8 | `DRAFT` | no current assessment | `NOT_ASSESSED` | No current writer draft |

The stored PASS labels for chapters 1–4 remain as historical database fields. The API exposes them as effectively stale because their present Writer contexts no longer match the context recorded when those assessments were made.

## Writer-context difference

For chapters 1–4, current chapter-source and chapter-structure fingerprints match the saved draft values. Rendering configuration, POV mode/character, and writing-bible fingerprint also match. The current `planning_task` differs from each saved draft's task only in the plan/chapter-plan IDs, plan version, and plan fingerprint. All other task fields compare equal.

Replacing the task in the rebuilt context with the saved task still does not reproduce the saved Writer-context fingerprint. At least one additional context component differs and is not separately represented by those matching top-level metadata fields. The audit therefore cannot attribute staleness solely to plan identity or safely rebind the old approvals. A current assessment requires a rebuilt Writer context.

Chapter 4 has an additional independent violation. Its current draft has 2,550 WriterWordCounter units, while the rendering contract is 2,700–3,600. The read-only endpoint reports that range violation explicitly. No status or chapter data was written during this audit.

## Current audit and project completion

- Chapters 6–7 are the only chapters from 1–7 that currently have effective `PASS` quality status.
- Chapters 1–4 require a refreshed Writer context and new assessment. Chapter 4 also requires a revision to meet the minimum length.
- Chapter 5 requires a valid assessment against approved plan v8.
- Chapters 8–12 remain unfinished; chapter 8 has no current draft.
- Scene and timeline world times remain unrecorded, and no complete book export or full manuscript review exists.
- The Provider ledger remains `USAGE_UNKNOWN`; this audit did not contact a Provider.

## Evidence boundary

The API freshness check is the authoritative effective status. The chapter and assessment status columns are retained as historical stored state until a new assessment or explicit repair changes them. This audit did not manually clear the old PASS pointers.
