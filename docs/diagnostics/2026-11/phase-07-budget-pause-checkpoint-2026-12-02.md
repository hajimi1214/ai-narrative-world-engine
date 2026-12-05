# Phase 07 budget-pause checkpoint

Date: 2026-12-02 (Asia/Shanghai)

This checkpoint records the isolated project after chapter 7 passed the chapter quality gate and the next request exceeded the remaining local spend allowance. It contains metadata only and no chapter prose.

## Status

- `ENGINEERING_STATUS`: PARTIAL_PASS. The isolated API regression across autonomy, scene commit, Auto Director, and chapter-branch recovery passed 228 tests with 1,329 warnings. The run took 95.39 seconds. Python compilation and `git diff --check` passed. The suite uses isolated database fixtures and does not call a model provider.
- `REAL_MODEL_STATUS`: CONNECTED_WITH_CAPABILITY_EVIDENCE. The previous connection and capability evidence remains valid for the checks already recorded. This writing run used real provider calls. Additional calls are stopped at the existing local spend gate. The supplier invoice still reports the previously recorded ¥29 total and has not been updated. No account-limit setting was changed.
- `NOVEL_COMPLETION_STATUS`: INCOMPLETE. The approved v8 plan has 12 chapters with a target of 3,200 WriterWordCounter units and project range 2,700–3,600. Chapters 1–4, 6, and 7 are `QUALITY_APPROVED/PASS` at 2,973, 2,803, 2,948, 2,550, 2,799, and 2,800 units. Chapter 5 has a 2,900-unit current working draft, but its latest formal assessment failed with `CRITIC_OUTPUT_INVALID`, leaving it `DRAFT/STALE`. Chapter 8 has an open branch with no staged scenes. Chapters 9–12 have no completed chapters.
- `NARRATIVE_CONSISTENCY_STATUS`: PARTIAL_AND_OPEN. The current active assessment metadata for chapters 1–4 and 6–7 reports all required events verified, zero timeline-error flags, and zero location-conflict flags. These checks do not validate actual scene chronology. All 65 scenes and 67 active timeline events still have null `world_time`, so chapter-level dates and within-day order remain unverifiable from the structured timeline. The chapter 4–6 schedule conflict remains unresolved. The approved plan v8 remains active and v9 remains unapproved. Chapter 4's stored 2,550-unit count is below the configured 2,700 minimum despite its `PASS` state and needs a metadata/quality follow-up.
- `LITERARY_QUALITY_STATUS`: PARTIAL_AI_REVIEW. The six approved chapter assessments contain 38 findings, all minor or informational. Chapter 5's current v18 draft is not approved. No human-reader evaluation or complete-book literary review exists.
- `EXPORT_STATUS`: NOT_STARTED. No complete novel Markdown or TXT, reference-book package, or final experience report has been exported.

## Chapter 6 recovery and adoption

The chapter 6 branch had seven staged scenes, performances, and cognition entries. A preserved database backup reconstructed its original world fingerprint. Comparing that payload with the current formal snapshot showed only chapter 5 editorial/quality metadata fields changed. The chapter 6 branch retained all staged records while its baseline was reconciled through a guarded code path. A separate candidate restart retired one uncommitted rejected-resolution candidate without applying its proposed facts or effects.

Chapter 6 was subsequently adopted at 2,799 units with a formal `PASS` assessment scoring 86. It contains 18 unresolved world resolutions, zero objective facts, zero state effects, and zero Canon references. Its branch is `ADOPTED`.

The final chapter 5 v18 Critic assessment failed after three source-reference validation attempts. No score or valid finding set exists for v18. Chapter 5 remains `DRAFT/STALE`.

## Chapter 7 recovery and adoption

Chapter 7 initially held a branch with two staged scenes and a pending unresolved world request. The task-scoped unresolved policy was enabled for chapter 7 using the same no-op contract as chapter 6. It accepted only unresolved results with no objective facts or state effects. A later candidate with a rejected unsupported partial resolution was retired without adoption. A recovery edit fixed a scoped legacy-marker commit failure for the adopted chapter 6 branch.

Chapter 7 was adopted at 2,800 units with a formal `PASS` assessment scoring 82. It has nine staged scenes before adoption. The metadata audit recorded three author-approved unresolved no-op resolutions and no state effects.

## Provider ledger and spend boundary

At the latest ledger snapshot, the active authorization covered 283 calls: 279 with confirmed usage and 4 with unknown usage. Confirmed usage totaled 5,520,692 tokens. The peak-rate estimate is ¥19.191928 with ¥0.564982 reserved for unknown usage, leaving ¥0.243090 below the existing ¥20 additional-spend limit. There are no in-flight ledger calls. The ledger status is `USAGE_UNKNOWN`; the supplier account total remains ¥29 and is unreconciled with later calls.

The Auto Director is paused at chapter 8 with `COST_BUDGET_EXCEEDED`. The isolated API and web services were stopped after preserving the database at `tidal-echo.pre-budget-pause-20261202.sqlite`. No further provider calls were made after the budget gate.

## Engineering changes in this checkpoint

- Added `rebase_after_verified_editorial_changes` to accept a nonempty chapter branch only when a preserved snapshot proves that every formal-world difference is limited to approved editorial fields in earlier chapters. Other field, row, or history changes remain blocked. The reconciliation script performs a dry run by default and records the exact scope before an explicit apply.
- Allowed a failed `WORLD_RESOLUTION_REJECTED` candidate to be retired while preserving the staged branch prefix. Its facts or effects are never adopted through this recovery path.
- Made candidate restart eligibility ignore an earlier resolved world request when the current checkpoint is a separate character-decision failure. An unresolved-world blocker still requires unresolved information and absent author confirmation before restart.
- Allowed a complete, correctly scoped legacy unresolved marker with no reason-code field through scene commit, matching the existing quality-audit compatibility path. The unresolved record remains a no-op and creates no state-delta batch.
- Added regressions for cross-session world-fingerprint stability, editorial-only branch migration, rejected-candidate recovery, and scoped legacy unresolved commits.

Test evidence: `logs/test-runs/phase07-baseline-recovery-full-regression-2026-12-02.log`. The full provider-disabled suite passed 228 tests. The targeted restart and legacy-marker regressions passed 12 tests. Python compile checks and `git diff --check` also passed.

## Resume point

The isolated database, provider ledger, chapter drafts, and branch history are preserved. To continue real-model writing, the current ¥20 local allowance must have additional room under its recorded estimate/reserve or receive a separately authorized increase. Do not reconcile the stale ¥29 invoice by asking again. Continue from the paused chapter 8 checkpoint when requests fit the existing gate, then finish chapters 8–12, resolve chapter 5's formal quality state and the chapter 4–6 schedule, complete full-book audits and revision, and produce all requested exports.

## Continuation audit

The author confirmed that the latest ¥29 supplier total has not updated and asked not to receive repeated balance questions. No further reconciliation question was sent. The two latest successful calls were already included in the ledger snapshot: together they used 36,897 confirmed tokens and have a combined peak-rate estimate of ¥0.103146. Their supplier per-call costs remain unknown. A subsequent `WORLD_RESOLVER` request was rejected by the local cost gate before reaching the Provider, with zero Provider calls recorded for that step.

The ledger remains at 283 authorized calls, 5,520,692 confirmed tokens, four unknown-usage calls, and no in-flight calls. The local ¥20 limit has ¥19.191928 estimated spend and ¥0.564982 reserved for unknown usage, leaving ¥0.243090. Its status remains `USAGE_UNKNOWN`. The isolated API and web services were stopped after this read-only reconciliation.

Added `COST_BUDGET_EXCEEDED` to the existing Auto Director candidate-restart regression cases. The Provider-disabled, in-memory test run passed 13 cases. Evidence is in `logs/test-runs/phase07-cost-pause-candidate-restart-2026-12-02.log`. No novel text, plan, database, Provider setting, or supplier account setting was changed.

A read-only deterministic quality preview of chapter 5 draft v18 matched its saved fingerprint and left database row counts unchanged. The 2,900-unit draft is within the configured 2,700–3,600 range. It has one major repeated-paragraph-opening signal, two minor repeated-sentence-prefix signals, and one blocking `PLAN_REQUIRED_EVENT_REVIEW_REQUIRED` finding. The mandatory event count is one with zero verified events; the five planned scene beats are all represented. Timeline-error and location-conflict metrics are zero. This preview does not provide a Critic score or formal approval. Sanitized evidence is in `logs/test-runs/phase07-chapter5-v18-deterministic-preview-2026-12-02.log`.

The saved v18 Critic failure is `CRITIC_SOURCE_REF_INVALID` after three attempts, with no score or valid findings. Code review found the visible reference context and allowlist aligned and existing tests covering rejection and correction of unsupported references. The failed trace retained only the code and attempt count, so its exact rejected-reference counts could not be recovered. Future failures with this code now retain only the safe numeric fields `finding_index`, `invalid_reference_count`, and `allowed_reference_count` in the assessment diagnostic and execution trace. No reference ID, prompt, response, excerpt, or prose is persisted by this diagnostic. The Provider-disabled quality-gate suite passed 152 tests. Evidence is in `logs/test-runs/phase07-quality-gate-safe-critic-failure-diagnostics-2026-12-02.log`.

## Continuity data-source audit

Approved plan v8 has ten unique `foreshadow_create` references and nine unique `foreshadow_payoff` references. All nine payoff references match a planned creation reference. The adopted chapters 1–4 and 6–7 contain eight creation declarations and four payoff declarations. These are plan declarations only. Since `foreshadow_create` is not part of required-event Critic review, they do not prove a cue exists in adopted prose. The ledger remains empty rather than asserting unverified story facts.

The isolated database has 65 scenes and 67 timeline events with null `world_time`, a null project `current_world_time`, zero character-knowledge rows, zero character-knowledge search-index rows, and 477 character-memory rows. Chapter time anchors do not provide exact per-scene times. Character memories do not by themselves prove the character knows a fact. No timeline or knowledge backfill was applied.
