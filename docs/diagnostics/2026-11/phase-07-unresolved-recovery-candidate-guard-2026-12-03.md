# Phase 07 unresolved recovery-candidate guard

Date

2026-12-03 (Asia/Shanghai)

## Finding

The author-guided chapter path requires a chapter-, plan-, run-, and branch-scoped marker before an unresolved world resolution may continue as a no-op. A recovery candidate could be manually changed from a different resolver error to a structurally valid `UNRESOLVED` result with no objective facts or state effects. The generic recovery adoption route previously marked every adopted world resolution `VALID` without requiring that chapter-scoped authorization.

Candidate list and detail actions correctly need to describe the current version, while execution-trace responses use a separate action projection. Both projections must agree with the adoption endpoint.

## Guard

The generic recovery adoption endpoint now rejects every `UNRESOLVED` world-resolution candidate with `UNRESOLVED_REQUIRES_SCOPED_AUTHORIZATION`. The rejection occurs before changing the candidate, resolution, or performance. The normal author-guided no-op path remains responsible for scoped unresolved authorization.

Recovery-candidate list/detail and execution-trace payloads omit the `ADOPT` action for an unresolved world-resolution version. Other candidate types and other world-resolution outcomes retain their existing actions.

## Regression coverage

An in-memory API regression creates a validated unresolved candidate under a non-missing-world error code. It verifies that the candidate-list and execution-trace projections both omit `ADOPT`, the generic adopt endpoint returns the scoped-authorization error, and the candidate remains `VALIDATED`. A second regression verifies that a commit with unknown project world time preserves `None` in the resulting Scene and TimelineEvent.

The focused `test_recovery_candidate.py` and `test_scene_commit.py` run passed 110 tests with Provider and embedding providers disabled. The full current-code `apps/api/tests` suite passed 1,681 tests with 41 skips in 533.14 seconds; the redacted summary is `logs/test-runs/phase07-full-provider-disabled-api-regression-post-unresolved-guard-2026-12-03.log`.

No Tidal Echo or author database was accessed, no Provider was called, and no novel text, prompts, or model responses were read.
