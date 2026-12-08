# Phase 07: approved transition recovery

Date: 2026-12-08 (Asia/Shanghai)

## Observed failure

The real-model experiment stopped during the first scene of chapter 8. A character-performance candidate was repaired and adopted through the existing recovery API. The following world-resolution candidate failed with `UNSUPPORTED_STATE_EFFECT` and `UNSUPPORTED_TRANSITION_STATE_EFFECT`. One recorded AI repair removed the former issue but left the transition issue; the candidate remained OPEN at version 2. No scene was committed by those attempts.

The server already had an approved chapter transition and a deterministic helper for its participant location changes. The normal runtime called that helper only after a candidate had passed validation. Recovery validation, version persistence and adoption did not consistently use the same canonical payload. Repeating paid repair was therefore not a reliable response to this engine defect.

## Change and authorization boundary

- Runtime rebuilds and checks the context fingerprint, canonicalizes approved participant movement, then validates. It repeats this sequence after resolver repair.
- WORLD_RESOLUTION recovery validates against a fresh context, returns the canonical payload, and saves that payload and its fingerprint for manual edits and AI repairs.
- Adoption revalidates. A legacy validated version whose saved payload differs from the canonical payload receives `RECOVERY_NORMALIZATION_REQUIRED`; a normal manual edit must append a new version before adoption. Historical versions remain unchanged.
- Only approved participants' `CHARACTER_LOCATION` effects at `/current_state/location_id` are replaced. The server supplies the exact destination, UPSERT operation and approved-transition evidence. Other state effects remain subject to validation. Review found and corrected an overly broad filter that could have removed an effect with the same path but the wrong domain.
- No transition authority, FAILURE/UNRESOLVED outcomes, or an already-present participant creates a new move. Context staleness still prevents adoption. Adoption saves a valid resolution; the existing scene-commit workflow remains responsible for applying its effects.

No new dependency, migration, provider bypass or automatic change to historical version origins was introduced.

## Synthetic verification

Final test-engineer verification: 96 focused tests passed across the world-resolution, recovery-candidate and scene-performance modules; 44 broader author-recovery worker/stages and Phase 9 runtime-integration tests also passed, for **140 passed, 0 failed**. These use synthetic provider responses and isolated in-memory SQLite fixtures. The first new stale-adoption test exposed a fixture assertion that omitted schema defaults; correcting its expected baseline resolved the test failure without a production-code change.

Responsive browser evidence is kept locally at `logs/usability-qa/phase07-world-transition-20261208/`. Six widths (320, 390, 768, 1024, 1440 and 1920 CSS pixels) covered the library, new-book wizard, project navigation, chapter reader/editor, dialogs and loading/empty/error states. The harness reported 248/248 assertions. Web tests passed 22/22; TypeScript and the production build exited successfully. The 56 checked Web source files were unchanged.

Browser scope limitations: synthetic intercepted chapter/save responses do not prove backend persistence; the wizard was not submitted; native discard confirmation and an actual hidden-tab switch were not exercised. Expected injected 503 and synthetic-project 404 console errors were recorded separately from unexpected errors. This browser exercise does not test real-model or literary quality.

Independent code review accepted the final patch after the domain-filter correction and independently ran four boundary/stale-adoption cases successfully; those four cases overlap with the 140-test suite and are not additional unique tests. The initial focused test invocation also had eight setup failures because the QA shell set `TIDAL_ECHO_WORKSPACE_ROOT` to an empty string. Removing that variable and rerunning with the isolated database and empty provider keys produced the passing counts above.

Known recovery limitation: the existing API recovery path does not activate an arbitrary chapter branch. If its freshly rebuilt context differs from the candidate fingerprint, it must fail safely with a stale-context result. This patch does not guess a branch or claim general branch-aware recovery support. The current empty branch passed the same no-branch context preflight used by the API.

## Real continuation checkpoint

A read-only preflight against the private experiment found that the OPEN version-2 candidate still matched its fresh context. With the patched validator it was schema-valid and constraint-valid, with no issues, and canonicalization changed only the approved transition payload. Its chapter branch was OPEN, with zero scenes and no state overrides. This is preflight evidence, not adoption or chapter completion.

At this checkpoint the manuscript remained 7/12 chapters. Current effective quality states for chapters 1, 3, 4, 5 and 6 were NOT_ASSESSED; chapters 2 and 7 had STALE prior assessments. The chapter-8 shell had no completed prose. Whole-book continuity/literary review, evidenced final revisions and complete-book exports remained unfinished.

The authorized local additional-spend ceiling is CNY 30. Existing unknown-use reservations remain held; all real calls must pass the Recorder preflight. Estimated cost is not a confirmed supplier bill. No provider-account limit change, purchase or recharge is part of this fix.

Private manuscript, prompts, credentials, database and ledger records are excluded from this report and from Git.
