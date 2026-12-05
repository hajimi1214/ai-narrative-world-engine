# Phase 07 spend-ledger bypass hardening

Date

2026-12-03 (Asia/Shanghai)

## Audit findings

The standard Tidal Echo startup script removes `LITERARY_EXPERIMENT_ROOT`, and ordinary model calls use `TidalEchoProviderRecorder`. Two environment configurations still risked inconsistent billing control:

1. `TIDAL_ECHO_PROVIDER_LEDGER_DISABLED=1` disabled the recorder in the common provider factory even when a Tidal Echo workspace was active. No repository test or supported startup path requires this switch.
2. If `TIDAL_ECHO_WORKSPACE_ROOT` and `LITERARY_EXPERIMENT_ROOT` were both set, the project-level connection-test endpoint selected the literary-experiment ledger first. The request could then be absent from the Tidal Echo cost ledger.

The capability-call reservation, connection-test reservation, completion and reconciliation paths use the same cross-process lock and atomic ledger replacement. Unknown usage retains its reservation. No concurrent reservation path that bypasses the configured local limit was found. Existing tests did not directly race multiple processes against that shared ledger.

## Changes

- The common provider factory no longer honors the environment variable that disabled Tidal Echo recording. Standard startup also clears the obsolete variable.
- The project-level generation connection-test endpoint rejects simultaneous Tidal Echo and literary-experiment ledger roots before provider construction, returning `TIDAL_ECHO_LEDGER_CONFIGURATION_CONFLICT`.
- The intentionally unrecorded factory paths remain limited to project-scoped connection-test handlers, which perform their own reservation before sending the request. Unscoped previews remain blocked while either experiment workspace is active.

## Verification

- Added regression tests proving the legacy disable variable cannot disable the recorder and conflicting ledger roots are rejected before provider construction.
- `test_tidal_echo_connection.py` and `test_phase1_model_gateway.py` passed 54 tests with providers disabled or mocked.
- Added a multi-process regression that releases a capability-call process and a connection-test process against one shared ledger at the same time. Both reservations individually fit the budget, while their sum does not. Exactly one request reserves successfully, the other retries any transient lock contention and then fails the shared budget check, and the persisted reservation remains within the limit.
- The multi-process regression passed three consecutive focused runs. Its initial assertion expected the lower-level error string from both reservation APIs, while connection-test reservations wrap the same limit rejection as `COST_BUDGET_EXCEEDED`. The test now accepts the documented connection-test error code or the capability reservation's direct limit error, while still asserting one reservation succeeds and one is blocked.
- The final full Provider-disabled API suite passed 1,684 tests with 41 skips in 605.81 seconds. The run summary is `logs/test-runs/phase07-full-provider-disabled-api-regression-final-ledger-hardening-2026-12-03.log`.
- A static audit found no API test making direct outbound network requests. Tests used mocks, in-memory SQLite, or test-owned temporary databases.

No real Provider call or database write to Tidal Echo occurred during this audit.
