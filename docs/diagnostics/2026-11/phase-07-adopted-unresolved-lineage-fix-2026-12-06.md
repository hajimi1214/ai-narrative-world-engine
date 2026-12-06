# Phase 07 durable unresolved-lineage verification

Date: 2026-12-06, Asia/Shanghai.

## Finding

The quality continuity checker required an author-approved unresolved-world policy to remain on the active Auto Director run and limited the chapter branch to `OPEN` or `READY`. Publishing a chapter marks its branch `ADOPTED`. Advancing the director removes that chapter-local policy. The decision marker and unresolved resolution remain persisted on each turn, but the checker subsequently reported `WORLD_RESOLUTION_LINEAGE_MISSING` for adopted chapters 6 and 7.

## Change

Continuity protocol v4 accepts a persisted author-approved no-op on an adopted branch only when the chapter still points to that branch, the adoption timestamp and current/frozen source fingerprints agree, and the frozen scene, performance, and turn lineage matches the current projection. It also checks the project, chapter, originating run, resolution-to-turn binding, author marker, unresolved outcome, and absence of objective facts and state effects. The existing open-branch policy checks remain in place. Protocols v1–v3 retain their recorded behavior, including v3 length checks.

Quality-context fingerprints now include the continuity protocol and a boolean authorization proof per unresolved turn. This new lineage proof contains only a turn ID and authorization boolean. It excludes `missing_information` text and its content hash. The existing separate fingerprint for formally proven POV-visible unresolved information remains, so changes to that safe review input still invalidate an assessment. Revoking a marker or invalidating its adopted binding changes the quality context fingerprint while leaving the Writer fingerprint unchanged.

## Verification

- Synthetic API regression across the continuity checker, quality gate, and unresolved-context projection completed with 241 passed tests.
- The full Provider-disabled API suite completed with 1,847 passed, 41 skipped, and 0 failed. It emitted 4,969 warnings and took 1,080.20 seconds. Pytest and its wrapper both exited 0. The 147-file API source/test plus root pyproject tree hash matched before and after the run.
- Three focused context-freshness regressions confirm that marker revocation, removal of the branch adoption time, and adding a world effect invalidate the quality context.
- Read-only preview against the isolated experiment database reports 18 author-authorized unresolved no-ops in chapter 6 and 3 in chapter 7. Both previews retain their unresolved mandatory-event review findings. No formal assessment was created.
- The SQLite file hash was unchanged and the ORM unit of work remained clean during the previews.
- Provider, embedding provider, and dotenv were disabled for automated tests. No Provider calls were made.
- Responsive Web acceptance against a new synthetic database completed with 205/205 browser assertions. The 22 Web tests, TypeScript check, and production build all exited successfully. Source hashes for 202 application/test/config files matched from start to end. Provider and embedding were disabled, no real calls or projects were created, and the browser and ports were closed after the run. Details are in `logs/usability-qa/phase07-adopted-unresolved-lineage-2026-12-06/`.

Formal quality approval for chapters 6 and 7 remains pending under the existing spend authorization.
