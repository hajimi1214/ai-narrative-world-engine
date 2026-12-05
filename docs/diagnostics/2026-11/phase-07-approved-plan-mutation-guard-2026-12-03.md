# Phase 07 approved-plan mutation guard

Date

2026-12-03 (Asia/Shanghai)

## Finding

`AuthorGuidedVolumeService.refine_window_plan` selected mutable tasks and rewrote them in place when author-window input changed. It did not reject a `StoryPlan` already in `APPROVED` state. A direct/recovery invocation could therefore change task fields, plan style, and `source_fingerprint` while retaining the same plan ID and version. Writer contexts include the approved plan fingerprint and task contract, so that mutation could make previously assessed chapters stale even when their individual task did not change.

The normal `advance_run` path refines a draft plan before setting it to approved, but the service itself previously lacked an invariant for an approved plan.

## Guard

Before any model call, an approved plan with mutable tasks now returns `FAILED` using `AUTHOR_WINDOW_PLAN_APPROVED`. The run and window expose the failure, and the approved plan, task fields, source fingerprint, generation report, and window fingerprint remain unchanged. The request does not reach the model provider.

The guard does not create a replacement plan version. A complete plan-revision workflow would need version-specific historical task resolution for existing Writer drafts, as `approved_plan()` otherwise selects the latest approved plan. Until that exists, the service rejects this mutation path instead of silently invalidating existing chapter contexts.

## Verification

- Added an in-memory regression that sets the synthetic plan to `APPROVED`, changes the author note, and verifies rejection before `generate_plan`, unchanged task/plan/window fingerprints, and unchanged generation report.
- `test_author_guided_constraints.py` and `test_author_guided_volume.py` passed 63 tests with fake or disabled providers.
- No Tidal Echo database was accessed, no Provider was called, and no supplier account or budget setting was changed.
- After the guard was added, the full `apps/api/tests` suite passed with 1,679 tests and 41 skips in 548.54 seconds. PostgreSQL-specific tests are skipped under the SQLite environment guard. Provider and embedding providers were disabled, and the database URL was the in-memory SQLite form. The test suite isolation scan found no direct outbound network requests. The redacted run summary is `logs/test-runs/phase07-full-provider-disabled-api-regression-post-approved-plan-guard-2026-12-03.log`.
