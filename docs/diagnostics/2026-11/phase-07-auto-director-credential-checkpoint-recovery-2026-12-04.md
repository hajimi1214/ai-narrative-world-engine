# Phase 07 Auto Director credential-checkpoint recovery

Date

2026-12-04 (Asia/Shanghai)

## Failure and correction

The isolated Auto Director run was paused at the start of chapter 8. Its persisted autonomous world run held one uncommitted scene step at `WORLD_RESOLUTION`, paused with `MODEL_CREDENTIAL_VAULT_NOT_CONFIGURED`. After the workspace credential vault became available, the standard resume route did not resume this persisted step. The chapter orchestrator only recognized the generic `AUTONOMY_SCENE_FAILED` reason as a recoverable paused scene checkpoint.

The recovery allowlist now accepts persisted, paused, uncommitted scene checkpoints for credential configuration/validation errors, provider configuration/authentication errors, invalid model output, token-budget exhaustion, and the existing cost-budget checkpoint. The checkpoint must still be `PAUSED`, reference a saved performance, and have no committed scene. Credential vault failures now place the book run in `BLOCKED` with an author-action state. They do not regenerate or overwrite prior scene data.

Targeted regression in `apps/api/tests/test_auto_director.py` passed all 92 tests, recorded in `logs/test-runs/phase07-auto-director-credential-checkpoint-recovery-2026-12-04.log`. It covers the resumable error codes, the committed-scene exclusion, and author-action classification for vault errors.

## Chapter 8 resume attempt

The normal API resume route resumed the existing chapter 8 checkpoint. A chapter-scoped continuation instruction and unresolved-no-op policy were attached to a later resume request, based on the author's earlier direction to preserve unknown information. The saved unresolved resolution predates that policy and has no author-acceptance marker, so the policy has not yet been demonstrated on a newly saved resolution.

Six Provider calls completed with confirmed usage during the recovery window, totaling 62,612 tokens and ¥0.225610 in local peak-rate estimates. The world audit recorded one `VALID`/`PARTIAL` resolution with two objective facts and one state effect, plus one earlier `UNRESOLVED` resolution with zero objective facts and zero state effects. The unresolved row has no chapter-scoped author-acceptance marker. Its associated StateDeltaBatch is `VALIDATED` but has no applied scene, commit, or timestamp.

No scene was committed, and chapter 8 has no current Writer draft. The branch remains `OPEN` with zero scenes. The run then paused at the local cost gate before another provider call could be reserved.

## Spend and data boundary

The 2026-12-04 14:03 snapshot records 709 ledger rows, 688 succeeded, 21 failed, and no in-flight calls. Local estimated spend is ¥19.417538, reserved unknown usage is ¥0.564982, and ¥0.017480 remains under the unchanged ¥20 local limit. The latest denied request required a ¥0.065448 reservation. The provider account total remains unreconciled and the user has said the supplier bill has not updated. No bill question was sent and no gate or provider limit was changed.

The run used the isolated Tidal Echo workspace. The API Provider remained the configured real model behind the existing recorder and local gate. No API key, novel text, prompt, or response was emitted into this report. SQLite diagnosis used read-only mode and `PRAGMA query_only=ON`. The resume created audit records for three autonomous attempts, three performances, two WorldResolution rows, and one validated StateDeltaBatch. No scene was committed, no StateDelta was applied, and chapter 8 received no current Writer draft, formal assessment, or adoption.
