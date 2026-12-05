# Phase 07 Auto Director baseline-resume guard

Date

2026-12-02 (Asia/Shanghai)

## Scope

Reviewed and narrowed Auto Director's recovery path for `AUTONOMY_BASELINE_CHANGED`. The change protects existing chapter-branch state and limits baseline refresh to a verifiable runtime-context recovery. No chapter prose was copied into this report.

## Change

- A branch-backed runtime now fails with `CHAPTER_WORLD_BRANCH_CONTEXT_REQUIRED` before the context-seed helper can replace its baseline.
- A branchless runtime may use the existing context-seed recovery only when the Auto Director run points to a Canon fact for the same project and chapter with purpose `RUNTIME_CONTEXT_RECOVERY`.
- A matching seed retains the prior behavior of rebasing an untouched runtime after its own canon fact changes the fingerprint.
- Regression tests cover rejection of a staged chapter branch without mutating either baseline and successful continuation for a matching recovery fact.

## Current Tidal Echo state

The isolated database still has the latest Auto Director run failed at chapter 6. Its linked autonomous run is blocked with `AUTONOMY_BASELINE_CHANGED`, three committed runtime steps, and a mismatched world/history baseline. The open chapter branch has seven staged scenes, seven performances, and seven staged cognition scenes. The branch is nonempty, so the guarded branch service will not rebase it. This code change prevents a broad reset and does not resume the existing run.

Chapter 6 writer draft v2 has a new formal candidate-only Critic assessment v4 with `PASS` and verified spans for both required events. The assessment remains inactive because the chapter has no adopted writer-draft pointer. Cross-chapter schedule ambiguity remains open, so no chapter adoption or plan change was made.

## Provider ledger

- Ledger rows: 616.
- Calls under the existing authorization: 196.
- Confirmed tokens: 3,949,223.
- Unknown-usage calls: 3.
- In-flight calls: 0.
- Peak-rate estimate: ¥13.871626.
- Reserved unknown usage: ¥0.269438.
- Existing additional-spend limit: ¥20.
- Supplier account total: ¥29, not updated to reconcile later calls.

The assessment call succeeded with 16,244 confirmed tokens and no returned provider request ID. The quality assessment does not count as reader feedback. The user has asked that bill reconciliation questions stop. No balance question was asked and no account setting was changed.

## Verification

- `test_auto_director.py`: 73 passed.
- `test_autonomous_world_loop.py` and `test_scene_commit.py`: 145 passed.
- Web tests: 22 passed.
- TypeScript checking passed after the Next.js build completed.
- Production build passed with `CIRCLE_NODE_TOTAL=1`.
- Python compile check passed for the changed module and test.
- Existing responsive QA covers the unchanged web pages at the six required widths in `logs/usability-qa/phase07-worker-budget-web-2026-12-02.md`.

The initial concurrent TypeScript/build attempt observed partially generated `.next` type files and exited during page-data collection after an out-of-memory error. Serial TypeScript and build checks passed afterward.

## Evidence

- `logs/test-runs/phase07-baseline-resume-guard-auto-director-final-2026-12-02.log`
- `logs/test-runs/phase07-baseline-resume-guard-autonomy-2026-12-02.log`
- `logs/test-runs/phase07-baseline-resume-guard-web-2026-12-02.log`
- `logs/test-runs/phase07-baseline-resume-guard-typescript-final-2026-12-02.log`
- `logs/test-runs/phase07-baseline-resume-guard-build-serial-2026-12-02.log`
- `logs/test-runs/phase07-baseline-resume-guard-python-compile-2026-12-02.log`
- `docs/diagnostics/2026-11/phase-07-chapter6-writer-draft-2026-12-02.md`
