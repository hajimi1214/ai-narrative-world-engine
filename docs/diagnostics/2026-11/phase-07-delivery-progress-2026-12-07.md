# Phase 07 private delivery progress

Date 2026-12-07, Asia/Shanghai.

## Latest engineering increment: lossless repair prompt (2026-12-07)

The provider-facing Repair request and its two correction messages now use unescaped Unicode JSON. An equal nested `renderable_source_refs` list is omitted only when both copies are lists and exactly equal, including order; all unique references, task/history/POV/length requirements and the original validation context remain. `_canonical` and `_fp` are unchanged. Independent final code review found no blocking or required-change issue.

A synthetic 100-reference Chinese fixture decreased the user-message character count from 35,603 to 10,916 (69.34%) and all-message characters from 36,733 to 12,194. Parsed payloads differ only by the duplicate list, and the input context remains unchanged. Actual model behavior, token savings and billed savings are unmeasured.

The frozen pre-patch full API baseline passed 1,881 tests with 41 skipped and 5,134 warnings in 898.46 seconds. After this patch, the complete quality module passed 166 tests with 652 warnings in 43.46 seconds. Both pytest/wrapper exits were zero, all 163 API source-file digests stayed stable, and isolation guards reported zero violations. A post-patch full API pass is not claimed.

Current Web tests passed 22/22; TypeScript and production build passed, each command once. Final six-width browser acceptance passed 248/248 assertions across the required product pages, navigation, forms, accessible dialogs and motion controls. Initial harness failures and targeted state/library-extra reruns are retained. Save 503/200 responses were intercepted synthetic fixtures; backend save persistence and wizard submission were not tested. Native unsaved-cancel confirmation and a new browser hidden-tab experiment are not counted as passed. Four existing poller unit tests cover the scoped polling lifecycle. The 56 Web source digests stayed unchanged, synthetic SQLite remained empty, browsers/services closed and ports 8057/3057 cleared. Screenshots and image views were zero.

Evidence and full limitations: `phase-07-repair-prompt-lossless-input-2026-12-07.md`; `logs/test-runs/phase07-current-full-api-20261207T115704Z/`; `logs/test-runs/phase07-repair-prompt-focused-20261207T1231/`; `logs/usability-qa/phase07-critic-prompt-scope-20261207T122637Z/`. This engineering increment made zero paid model calls and did not change the novel, experiment database, ledger, spend authorization or outstanding final acceptance.

## Current manuscript

Seven chapters have saved current working drafts. Following the chapter 3 v18 save, they contain 20,183 WriterWordCounter units and 19,336 Han characters. The aggregate decreases by the verified three-unit, three-Han-character deletion from the v17 checkpoint. Chapter 8 has an empty chapter record and an open branch. Chapters 8–12 still require prose.

The approved story plan remains v8. The refreshed v18 checkpoint records 90 Writer draft versions and 64 historical quality assessments. The frozen stage package retains its v17 bindings and its earlier 89-version snapshot.

| Chapter | Current draft | Stored quality | Effective quality | Freshness finding |
|---:|---:|---|---|---|
| 1 | v35 | STALE | NOT_ASSESSED | Current draft requires assessment |
| 2 | v2 | PASS | STALE | WRITER_SOURCE_CHANGED |
| 3 | v18 | STALE | NOT_ASSESSED | Current draft requires assessment |
| 4 | v4 | STALE | NOT_ASSESSED | Current draft requires assessment |
| 5 | v19 | STALE | NOT_ASSESSED | Current draft requires assessment |
| 6 | v10 | STALE | NOT_ASSESSED | Current draft requires assessment |
| 7 | v2 | PASS | STALE | QUALITY_SOURCE_CHANGED |

The existing progress snapshot builder supplied the v17 checkpoint's effective quality states. The verified v18 save supplies the current chapter 3 state above. All seven current drafts require a fresh applicable assessment before final acceptance.

## Completed private artifacts at the frozen v17 checkpoint

- The frozen v17 version-history JSON and CSV include 89 draft versions and 64 assessment records. Chapter versions and word counts match that seven-chapter manuscript snapshot, including chapter 3 v17. The separate v18 export checkpoint is recorded below.
- A new private structured export snapshot contains 12 files. Its provenance manifest binds 11 source and index files, with every recorded SHA-256 checked against the written bytes.
- The export index records current counts and effective quality states. Existing character, world, timeline, approved-plan and foreshadowing exports retain their source boundaries.
- A chapter 8 continuation package binds the existing run, chapter, branch and approved chapter task. It includes the available Canon, character, memory, world and thread sources, with unresolved dependencies preserved.
- Realized summaries cover the seven chapter drafts at the v17 checkpoint, with 65 sentence-level source locators and per-chapter draft and content bindings. Of the prior locators, 63 remained valid at that checkpoint. Two deleted chapter 3 locators were replaced with source-grounded actions. Their v18 freshness remains pending. Chapters 8–12 retain the UNWRITTEN state.
- A private revision matrix binds revisions in five chapters to parent versions, textual differences, source constraints, review records and save verification. Its 41 input fingerprints matched during generation. A subsequent independent chapter 3 review identified quote damage and attribution fragments in v16. The corrected v17 passed an exact-candidate local review and was saved through the normal author-editing service.
- The real-model runtime report, engineering issue register and next-upgrade roadmap have been incrementally rebound to v17 and read back. Their source manifest tracks the latest snapshot, saved revision and review records. They retain the current seven-chapter and pending-review completion boundaries.
- A v17 revision addendum and chapter 8 readiness overlay reconcile 13 source digests. They bind the accepted candidate, independent review, saved draft and unchanged chapter 8 run, task, branch and approved v8 plan.
- The private seven-of-twelve stage package maps all 12 requested deliverable categories to current stage files. Its 39 source copies and 43 files passed digest checks and UTF-8 readback. The three refreshed reports bind 44 matching source digests. The package records the remaining novel and final-acceptance work.

The v17 export snapshot uses a consistent SQLite backup from a source connection opened with `mode=ro` and `PRAGMA query_only=ON`. Live chapter pointers matched the snapshot at its finalization checkpoint. Source database, ledger and workspace-summary hashes remained unchanged during that packaging operation. This frozen historical snapshot retains its original bindings alongside the newer v18 checkpoint.

At the frozen checkpoint, chapter 3 v17 contains 2,703 WriterWordCounter units against its 2,700–3,600 rendering contract. Its 13 local patches address deletion remnants, dialogue punctuation, action placement and a dangling response. The independent review replayed the registered patches against the exact candidate. The v17 save preserved the parent version, other chapters, existing unrelated drafts, 87 protected tables and the Provider ledger. That checkpoint retained six preexisting dialogue-source risks and one source-location conflict. The subsequent v18 local edit is recorded below. Formal chapter quality still requires assessment.

The continuation must target `chapter_task_context(..., 8, required=True)` through the existing run's normal resume route. An unscoped maximum-chapter-plus-one lookup would select chapter 9 because the empty chapter 8 record already exists.

## Remaining acceptance work

The existing local cost gate continues to pause real generation. The current run remains at `COST_BUDGET_EXCEEDED`. Current drafts also require applicable quality assessments.

The source database has 65 active scenes and 67 active timeline events with unknown formal world times. Its formal character-knowledge table and foreshadowing ledger each contain zero entries. Existing memory records, plan declarations and private reference materials remain separately attributed.

Remaining work includes chapters 8–12, current quality approval, realized foreshadowing reconciliation, whole-book continuity and literary review, final revision, complete-book exports and final acceptance.

## Verification scope

Private delivery packaging used source reconciliation, file readback, record-count checks and digest verification. Packaging added zero Provider requests and zero product-test runs.

The earlier 10-case targeted API regression and completed six-width Web acceptance remain recorded in the beat-actor contract report. A later frozen full API baseline completed with 1,881 passed and 41 PostgreSQL-only skipped before the repair-prompt patch. The patched quality module then passed 166 tests. These scopes are distinct: the 1,881-test result does not establish a post-patch full API pass. The older interrupted attempt remains historical. Final acceptance still requires accurately scoped verification for the eventual final source state.

## Active-branch task selection repair

Two synthetic normal-entry reproductions showed an implicit task lookup selecting chapter 9 while the active branch was chapter 8 and an empty chapter 8 record existed. Director context construction and autonomous advancement now resolve the same-project active branch's chapter task. Explicitly supplied tasks have precedence. Calls without an active branch retain the existing next-chapter rule.

Director's shared read context leaves the task list empty when the branch has no matching approved task. Autonomous scheduling requires the matching task and follows its existing pause path when it is absent. This preserves explicit-task operation through internal history reads and prevents a missing branch task from selecting the next chapter.

The final focused regression passed 10 cases, with 104 deselected and 53 warnings, in 7.04 seconds. The run used in-memory SQLite and isolated settings, with Provider calls and socket connections blocked. Independent review found no remaining blocking issue. The API full suite was not rerun for this repair.

Web verification passed 22 unit tests, TypeScript checking and the production build. Responsive acceptance passed 24 groups across the library, new-book wizard, project navigation and chapter reader/editor at 320, 390, 768, 1024, 1440 and 1920 CSS pixels. Three additional 320px groups covered navigation, loading/error/retry and keyboard focus. A keyboard fixture initially omitted the edit required to enable Save. Only that subtest was rerun after correcting its setup. All 27 final groups passed. A fresh synthetic database and isolated services were used. Browser and service cleanup completed. Evidence is under `logs/usability-qa/phase07-branch-task-resolution-2026-12-07/`.

## Bounded chapter 3 semantic review

At the location-review checkpoint, chapter 3 v17 received a bounded review of `SOURCE28_LOCATION_CONFLICT`. The private scope package includes five neighboring context items, while the successful prompt used the target and the two nearest neighbors. Approved task evidence and observable same-POV action support the existing wording, while the formal scene source points to another valid entity and formal time remains unknown. The candidate is `NO_CHANGE`, the auxiliary real-model result is `KEEP`, and independent review is `PASS_NO_CHANGE_WITH_AUXILIARY_CRITIC_CONCURRENCE`. That checkpoint retained the source conflict and six dialogue-source risks as OPEN and preserved manuscript content, the database and formal quality assessments. The frozen stage package contains 39 source copies and 43 files.

The approved task and same-POV action support the reviewed paragraph's location, while the formal scene points to a different location entity. The independent review therefore retained `NO_CHANGE` and left the source conflict open. The location review preserved v17 and its 2,703 WriterWordCounter units.

The location-review sequence made four calls. Two proxy transport failures retain unknown-usage reservations. Two process-local direct calls followed, the first with empty visible content and the second with a valid `KEEP` after applying the official Critic helper. Confirmed use totals 1,046 tokens and an estimated 3,502 micro-CNY, with 6,612 micro-CNY of new unknown-use reservations retained. Before any subsequent dialogue review, the checkpoint ledger records estimated spend of CNY 19.421072, reservations of CNY 0.571594 and available allowance of CNY 0.007334 under the original CNY 20 additional-spend cap. A minimal bounded review may proceed when the existing estimator and Recorder confirm that its exact reservation fits. Ordinary chapter generation remains paused for budget. Paired unauthenticated diagnostics observed TLS failure through the current proxy and verified TLS with HTTP 404 on the direct path. The original model exceptions lack sufficient retained causes to establish that every historical failure shared that cause. The process-only proxy bypass preserves the normal route, TLS verification, credentials and Recorder.

The privacy record now covers three known incidents, including the latest stdout disclosure of two location-label values. The earlier nested-evidence disclosure and short-snippet probe remain recorded. Retained extent and retraction remain unverified. The additive `privacy-boundary-supplement-20261207.md` documents the third incident alongside the earlier two, while preserving the original incident report and frozen stage-package provenance. No known credential disclosure or private Git publication has been identified.

### Dialogue review checkpoint (2026-12-07)

Two bounded real Critic calls reviewed existing chapter 3 v17 dialogue-source risks. `BASELINE-SPEECH-001` returned `UNRESOLVED` after 345 input and 56 output tokens, 401 total, with an estimated cost of 1,138 micro-CNY. `BASELINE-SPEECH-005` used 459 input and 68 output tokens, 527 total, with an estimated cost of 1,462 micro-CNY. Its raw JSON returned `decision=ACCEPT_CANDIDATE` while the system instruction required `verdict=ACCEPT`, so strict-protocol validation is false. This protocol failure remains recorded as a failure. Independent alias acceptance was pending at this pre-save checkpoint.

The two calls total 928 tokens and an estimated 2,600 micro-CNY. The ledger summary after these calls is estimated spend 19,423,672 micro-CNY, reserved 571,594 micro-CNY, available 4,734 micro-CNY and zero in-flight requests. The existing additional-spend cap is 20 CNY. Unknown reservations remain held and have not been released.

At this pre-save checkpoint, the chapter 3 `BASELINE-SPEECH-005` proposal deletes six characters, or three WriterWordCounter units, changing the candidate count from 2,703 to 2,700. Fifty structural checks passed. Review of the two neighboring paragraphs was pending independent acceptance, and all semantic mappings to required task events remained unknown. This checkpoint preceded the author save recorded below. The other four `cannot_repair` triage results remain issue-level findings with their original scope.

### Chapter 3 v18 author-save checkpoint (2026-12-07)

The deletion candidate was saved and verified through the normal `AuthorDraftService`. The current chapter 3 draft is v18, ID `2bad1a21-c9d7-4b59-8310-eef2f557a2fd`, with parent v17, ID `15458e3e-e7c3-4a05-b2cc-5a6fe7e9ad2a`. The saved content SHA-256 is `e3396046942ebe8915e86d31b11e6dceed21e19ee37eedce081a217ea4a45f1a`. The saved count is 2,700 WriterWordCounter units after the three-unit deletion.

An additive independent note records exact-alias admission as true for the local response, with raw protocol compliance false. The original strict response-protocol failure remains preserved. The `BASELINE-SPEECH-005` deletion is applied and the local edit is addressed. Source attribution and semantic coverage of approved task events remain `UNKNOWN` and open. Effective quality is `NOT_ASSESSED`, stored quality is `STALE`, and `formal_quality_approved=false`.

Author-save verification records zero Provider calls, zero network requests, 87 protected tables unchanged and the Provider ledger unchanged. The earlier two controlled diagnostic outputs contained zero manuscript or location-label text and added zero privacy incidents. The three previously recorded incidents retain their existing records. The cost figures above identify the checkpoint after the two dialogue calls, and the author save added zero model usage.

The frozen v17 stage package retains its 39 source copies and 43 files. Its existing source manifests and snapshots remain intact with their v17 bindings. Overall novel completion remains `INCOMPLETE_7_OF_12`, with current chapter quality and final complete-book exports pending.

### Refreshed v18 export checkpoint (2026-12-07)

Checkpoint `20261207T094948Z` refreshed the current working-manuscript and independent export snapshots. The normal manuscript route produced Markdown and TXT exports covering seven chapters each. The checkpoint records 90 Writer draft versions, 64 unchanged historical quality assessments, 20,183 WriterWordCounter units and 19,336 Han characters. Chapter 3 is v18 with 2,700 units.

Six newly exported files passed fingerprint verification, with verification records counted separately. The read-only export preserved the source database and Provider ledger hashes and added zero Provider calls. Source-state SHA-256 is `3b84a40d1cbcc8593248694c491c5b38546d52605a63086beee7fb76bbdd3e95`. The v18 exports are recorded as a separate checkpoint alongside the frozen v17 stage package of 39 source copies and 43 files.

Private v18 supplement reports and the stage supplement index are written, with nine source hashes verified and zero frozen v17 source files rewritten. Chapter summaries retain their v17 draft bindings and require review against v18. Refresh of all 12 delivery categories remains incomplete.

### Current v18 stage package (2026-12-07)

The private `stage-delivery/v18-current` package now maps all 12 requested delivery categories to the current seven-chapter stage material. It contains 76 files, with `delivery-verification.json` indexing the other 75. Root independently checked every indexed file's digest and byte count, verified paths remain inside the package and reconciled the complete inventory. Mismatch count is zero.

The package includes current working-manuscript Markdown/TXT, 90-draft version history, progress and revision records, supporting references and current interim reports. It retains a 44-file frozen v17 copy, comprising the original 43-file package and the existing additive v18 supplement index. All original source-tree hashes remain unchanged.

The summaries preserve their existing wording and now bind chapters 1–7 at v35/v2/v18/v4/v19/v10/v2. All 65 sentence anchors match the current prose. Two source-action paragraph anchors and five remaining source-risk line locators also match. The local v18 deletion removes six raw characters and three counting units, with no matching deletion text in the summary fields. Its obsolete current locator is cleared and the former locator is retained as history. Source mapping remains unresolved. Summary semantic reassessment remains `PENDING` and approved-task semantic coverage remains `UNKNOWN`.

The manifest SHA-256 is `c9941cad6abd56e2fb81b98f67b1bf4217cd0ba11693fea67f6c28521c2cd022`. Package verification SHA-256 is `8793f90091b64279c9f740c921b9309a87779d86ea95bf9fb0e3252fefcf4340`. Summary verification SHA-256 is `d679449928c57b53d5035c2e28f247e0cc6eb74756488261a31a8610e995c6c3`. Packaging preserves database and ledger hashes and adds zero Provider calls, database writes or product-test runs.

Independent code review found zero blocking issues and accepted the seven-chapter stage package and the three public progress documents. It checked all 31 category references, the 75-file index, 44 historical copies, current draft counts and summary source anchors. This file-level review leaves literary semantic assessment and formal quality approval pending.

A developer separately reconciled 17 existing chapter 3 candidate files with saved history and review records. The admitted local candidate is already saved as v18, and no additional current-source candidate has a completed adoption evidence chain. Five dialogue-source issues and the location-source conflict remain open. This review adds zero edits or model calls.

The spend-authorization investigation confirms the user's recorded instruction “追加上限20” and finds no subsequent explicit increase or cancellation. The same cost pause appears in the December 2, 4, 6 and 7 checkpoints. Current allowance remains 4,734 micro-CNY, while the normal Writer's output-only reservation lower bound is 262,144 micro-CNY. Real continuation requires additional spending authorization. The current required chapter 8 task resolves and the existing branch is open and empty. No new credential or network probe was attempted. Supplier-balance questions remain unnecessary.

The current public acceptance matrix is refreshed to v18. The preceding matrix update was pushed as `3a162682cb460846ae624051bd018e23f5a5d0b0` and directly verified against remote `main`. The existing 15-minute GitHub progress automation remains active. Final novel completion, current formal quality, whole-book review and complete-book exports remain open.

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
