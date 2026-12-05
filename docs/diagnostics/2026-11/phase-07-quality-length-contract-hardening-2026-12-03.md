# Phase 07 quality length-contract hardening

Date

2026-12-03 (Asia/Shanghai)

## Finding

The isolated project configuration requires 2,700–3,600 WriterWordCounter units per chapter. Chapter 4's adopted draft v3 has 2,550 units and an active score-84 `PASS` assessment created under `novel-continuity-v2`. That report did not include a length finding. Historical audits replay the protocol persisted with the assessment, preserving the original result, while the current v3 checker enforces length only for new v3 evaluations.

## Engineering change

- The current v3 deterministic length check now runs even when a chapter has no planning task. A missing task no longer skips a configured Writer length contract.
- Quality freshness independently checks the current rendering-length contract. It can surface a missing-range finding even when writer-source reconstruction fails, while retaining the original source error.
- If the active assessment no longer meets the current freshness contract, `QualityGateService.assess` marks the assessment `STALE`, clears its current approval pointers, and proceeds through the current assessment path. A fresh v3 assessment then blocks an under-length draft.
- Historical deterministic reports remain auditable under their stored protocol. Current approval freshness separately prevents a historical PASS from authorizing an under-length draft.

## Verification

- Four focused tests passed for v3 length blocking, the no-planning-task case, stale historical PASS replacement, and existing approval-freshness behavior.
- Full quality-gate suite: 155 passed.
- Authoring and Writer suites: 121 passed.
- A SQLite `mode=ro` check of chapter 4 found 2,550 units against 2,700–3,600 and returned `fresh=false` with `QUALITY_WRITER_WORD_COUNT_OUT_OF_RANGE`. It also returned `WRITER_SOURCE_CHANGED`. Chapter and assessment row counts remained unchanged. The stored database fields remain `QUALITY_APPROVED / PASS` because this was a read-only check.
- No Provider calls or author-database access occurred.

## Follow-up

Chapter 4 remains below its configured minimum. The database was not modified. A human revision or a later authorized Writer revision and a fresh Critic assessment are still required before its current stored approval can be replaced under the hardened code path.
