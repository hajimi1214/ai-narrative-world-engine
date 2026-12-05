# Phase 07 unresolved world-effects guard

Date

2026-12-03 (Asia/Shanghai)

## Finding

The world-resolution checker required an `UNRESOLVED` result to include missing information and no objective facts. It did not reject `state_effects`. A result could therefore claim the requested fact remained unknown while proposing a formal world mutation. Separate state-delta/path validation could accept the effect, and downstream runtime consumers could otherwise treat the resolution as a valid state-change candidate.

This is distinct from the chapter-scoped author opt-in for a clean unresolved no-op, which already requires both zero objective facts and zero state effects.

## Guard

`WorldResolutionConstraintChecker` now rejects an `UNRESOLVED` result if either `objective_facts` or `state_effects` is non-empty, while still requiring `missing_information`. The resolver will classify that candidate as rejected. It cannot produce a validated state-delta batch.

## Verification

- Added a synthetic world-resolution test with a structurally valid, in-scope state effect and an `UNRESOLVED` outcome. The checker rejects it with `INVALID_RESOLUTION_STATE`.
- The test also runs the invalid result through `WorldResolutionRuntimeService`, verifies the resolution remains `REJECTED`, and confirms there is no `StateDeltaBatch` for it.
- World-resolution, autonomous-world-loop and scene-commit tests passed 173 cases with Provider disabled.
- The current full Provider-disabled API suite passed 1,685 tests with 41 skips in 665.61 seconds. The final complete run exited 0. An earlier run's output capture ended before pytest reported a final summary and is not counted. Summary: `logs/test-runs/phase07-full-provider-disabled-api-regression-final-unresolved-state-guard-2026-12-03.log`.

No Provider was called, no Tidal Echo or author database was accessed, and no novel prose, prompts, or model responses were read.
