# Phase 07 private delivery progress

Date 2026-12-07, Asia/Shanghai.

## Current manuscript

Seven chapters have saved current working drafts. Together they contain 20,186 WriterWordCounter units and 19,339 Han characters. Chapter 8 has an empty chapter record and an open branch. Chapters 8–12 still require prose.

The approved story plan remains v8. The current database contains 89 Writer draft versions and 64 historical quality assessments.

| Chapter | Current draft | Stored quality | Effective quality | Freshness finding |
|---:|---:|---|---|---|
| 1 | v35 | STALE | NOT_ASSESSED | Current draft requires assessment |
| 2 | v2 | PASS | STALE | WRITER_SOURCE_CHANGED |
| 3 | v17 | STALE | NOT_ASSESSED | Current draft requires assessment |
| 4 | v4 | STALE | NOT_ASSESSED | Current draft requires assessment |
| 5 | v19 | STALE | NOT_ASSESSED | Current draft requires assessment |
| 6 | v10 | STALE | NOT_ASSESSED | Current draft requires assessment |
| 7 | v2 | PASS | STALE | QUALITY_SOURCE_CHANGED |

The existing progress snapshot builder supplied the effective quality states. All seven current drafts require a fresh applicable assessment before final acceptance.

## Completed private artifacts

- Refreshed version-history JSON and CSV include all 89 draft versions and 64 assessment records. Current chapter versions and word counts match the latest seven-chapter manuscript snapshot, including chapter 3 v17.
- A new private structured export snapshot contains 12 files. Its provenance manifest binds 11 source and index files, with every recorded SHA-256 checked against the written bytes.
- The export index records current counts and effective quality states. Existing character, world, timeline, approved-plan and foreshadowing exports retain their source boundaries.
- A chapter 8 continuation package binds the existing run, chapter, branch and approved chapter task. It includes the available Canon, character, memory, world and thread sources, with unresolved dependencies preserved.
- Realized summaries now cover the current seven chapter drafts, including chapter 3 v17, with 65 sentence-level source locators and per-chapter draft and content bindings. Of the prior locators, 63 remain valid. Two deleted chapter 3 locators were replaced with current source-grounded actions. Chapters 8–12 retain the UNWRITTEN state.
- A private revision matrix binds revisions in five chapters to parent versions, textual differences, source constraints, review records and save verification. Its 41 input fingerprints matched during generation. A subsequent independent chapter 3 review identified quote damage and attribution fragments in v16. The corrected v17 passed an exact-candidate local review and was saved through the normal author-editing service.
- The real-model runtime report, engineering issue register and next-upgrade roadmap have been incrementally rebound to v17 and read back. Their source manifest tracks the latest snapshot, saved revision and review records. They retain the current seven-chapter and pending-review completion boundaries.
- A v17 revision addendum and chapter 8 readiness overlay reconcile 13 source digests. They bind the accepted candidate, independent review, saved draft and unchanged chapter 8 run, task, branch and approved v8 plan.
- The private seven-of-twelve stage package maps all 12 requested deliverable categories to current stage files. Its 39 source copies and 43 files passed digest checks and UTF-8 readback. The three refreshed reports bind 44 matching source digests. The package records the remaining novel and final-acceptance work.

The new export snapshot uses a consistent SQLite backup from a source connection opened with `mode=ro` and `PRAGMA query_only=ON`. The live chapter pointers match the snapshot. Source database, ledger and workspace-summary hashes remained unchanged during finalization.

Chapter 3 v17 contains 2,703 WriterWordCounter units against its 2,700–3,600 rendering contract. Its 13 local patches address deletion remnants, dialogue punctuation, action placement and a dangling response. The independent review replayed the registered patches against the exact candidate. The save preserved the parent version, other chapters, existing unrelated drafts, 87 protected tables and the Provider ledger. Six preexisting dialogue-source risks and one source-location conflict remain open. Formal chapter quality still requires assessment.

The continuation must target `chapter_task_context(..., 8, required=True)` through the existing run's normal resume route. An unscoped maximum-chapter-plus-one lookup would select chapter 9 because the empty chapter 8 record already exists.

## Remaining acceptance work

The existing local cost gate continues to pause real generation. The current run remains at `COST_BUDGET_EXCEEDED`. Current drafts also require applicable quality assessments.

The source database has 65 active scenes and 67 active timeline events with unknown formal world times. Its formal character-knowledge table and foreshadowing ledger each contain zero entries. Existing memory records, plan declarations and private reference materials remain separately attributed.

Remaining work includes chapters 8–12, current quality approval, realized foreshadowing reconciliation, whole-book continuity and literary review, final revision, complete-book exports and final acceptance.

## Verification scope

Private delivery packaging used source reconciliation, file readback, record-count checks and digest verification. Packaging added zero Provider requests and zero product-test runs.

The earlier 10-case targeted API regression and completed six-width Web acceptance remain recorded in the beat-actor contract report. The latest attempted full API regression was interrupted. Final acceptance still requires an accurately scoped engineering verification result for the eventual final source state.

## Active-branch task selection repair

Two synthetic normal-entry reproductions showed an implicit task lookup selecting chapter 9 while the active branch was chapter 8 and an empty chapter 8 record existed. Director context construction and autonomous advancement now resolve the same-project active branch's chapter task. Explicitly supplied tasks have precedence. Calls without an active branch retain the existing next-chapter rule.

Director's shared read context leaves the task list empty when the branch has no matching approved task. Autonomous scheduling requires the matching task and follows its existing pause path when it is absent. This preserves explicit-task operation through internal history reads and prevents a missing branch task from selecting the next chapter.

The final focused regression passed 10 cases, with 104 deselected and 53 warnings, in 7.04 seconds. The run used in-memory SQLite and isolated settings, with Provider calls and socket connections blocked. Independent review found no remaining blocking issue. The API full suite was not rerun for this repair.

Web verification passed 22 unit tests, TypeScript checking and the production build. Responsive acceptance passed 24 groups across the library, new-book wizard, project navigation and chapter reader/editor at 320, 390, 768, 1024, 1440 and 1920 CSS pixels. Three additional 320px groups covered navigation, loading/error/retry and keyboard focus. A keyboard fixture initially omitted the edit required to enable Save. Only that subtest was rerun after correcting its setup. All 27 final groups passed. A fresh synthetic database and isolated services were used. Browser and service cleanup completed. Evidence is under `logs/usability-qa/phase07-branch-task-resolution-2026-12-07/`.

## Bounded chapter 3 semantic review

Chapter 3 v17 received a bounded review of `SOURCE28_LOCATION_CONFLICT`. The private scope package includes five neighboring context items, while the successful prompt used the target and the two nearest neighbors. Approved task evidence and observable same-POV action support the existing wording, while the formal scene source points to another valid entity and formal time remains unknown. The candidate is `NO_CHANGE`, the auxiliary real-model result is `KEEP`, and independent review is `PASS_NO_CHANGE_WITH_AUXILIARY_CRITIC_CONCURRENCE`. The source conflict and six dialogue-source risks remain OPEN. Manuscript content, the database and formal quality assessments are unchanged. The stage package contains 39 source copies and 43 files.

The approved task and same-POV action support the current paragraph's location, while the formal scene points to a different location entity. The independent review therefore retained `NO_CHANGE` and left the source conflict open. Current draft v17 and its 2,703 WriterWordCounter units are unchanged.

The location-review sequence made four calls. Two proxy transport failures retain unknown-usage reservations. Two process-local direct calls followed, the first with empty visible content and the second with a valid `KEEP` after applying the official Critic helper. Confirmed use totals 1,046 tokens and an estimated 3,502 micro-CNY, with 6,612 micro-CNY of new unknown-use reservations retained. Before any subsequent dialogue review, the checkpoint ledger records estimated spend of CNY 19.421072, reservations of CNY 0.571594 and available allowance of CNY 0.007334 under the original CNY 20 additional-spend cap. A minimal bounded review may proceed when the existing estimator and Recorder confirm that its exact reservation fits. Ordinary chapter generation remains paused for budget. Paired unauthenticated diagnostics observed TLS failure through the current proxy and verified TLS with HTTP 404 on the direct path. The original model exceptions lack sufficient retained causes to establish that every historical failure shared that cause. The process-only proxy bypass preserves the normal route, TLS verification, credentials and Recorder.

The privacy record now covers three known incidents, including the latest stdout disclosure of two location-label values. The earlier nested-evidence disclosure and short-snippet probe remain recorded. Retained extent and retraction remain unverified. The additive `privacy-boundary-supplement-20261207.md` documents the third incident alongside the earlier two, while preserving the original incident report and frozen stage-package provenance. No known credential disclosure or private Git publication has been identified.

## Six acceptance statuses

| Status | Current result |
|---|---|
| ENGINEERING_STATUS | PARTIAL_PASS |
| REAL_MODEL_STATUS | CONNECTED_WITH_CAPABILITY_EVIDENCE_PAUSED |
| NOVEL_COMPLETION_STATUS | INCOMPLETE_7_OF_12 |
| NARRATIVE_CONSISTENCY_STATUS | PARTIAL_AND_OPEN |
| LITERARY_QUALITY_STATUS | EVIDENCED_LOCAL_REVISIONS_CURRENT_REVIEW_PENDING |
| EXPORT_STATUS | PARTIAL_WORKING_MANUSCRIPT_AND_SUPPORT_MATERIALS |

Private manuscripts, source packages, database backups, raw ledgers and provider payloads remain in the isolated experiment workspace.
