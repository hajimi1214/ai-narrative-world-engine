# Phase 07 lossless repair prompt input

Date: 2026-12-07, Asia/Shanghai. This is an engineering increment, not final novel acceptance.

## Reproduced problem

The real-model continuation is paused at the existing local spend gate. A code inspection and synthetic reproduction identified two avoidable sources of input expansion in the quality-repair request:

- `QualityRepairPromptBuilder` serialized Chinese prose, source history and findings through the ASCII canonical serializer used by persisted fingerprints.
- The same `renderable_source_refs` list occurred at both the quality-context root and inside its Writer context.

In a synthetic 100-reference case, the original prompt contained 35,603 characters. The same parsed JSON represented with unescaped Unicode contained 16,743 characters. Both source-reference lists contained 100 identical entries. This establishes request expansion; it does not measure provider tokens, billed savings, or the cause of historical large requests.

The reproduction uses invented test text, not the experiment manuscript. Its script and numeric-only result are in `logs/test-runs/quality-repair-context-synthetic-20261207/`.

## Repair boundary

The implementation is limited to the provider-facing quality-repair projection:

- Use compact unescaped Unicode JSON for repair requests and their correction messages.
- Remove a nested reference list only when both reference fields are present lists and exactly equal, including order. Preserve the nested list when the top-level value is missing, null, different, or reordered.
- Preserve full formal history, task/event requirements, original prose, findings, POV, rendering lengths and all unique source references. Repair does not use the Critic's smaller review projection.
- Keep the original input context, `_canonical`, `_fp`, historical drafts, quality records and ledger unchanged. Grounding validation continues to use the original Writer context.

New request bytes and their prompt fingerprints will differ. Existing context fingerprints keep their canonical serialization. Actual model behavior and provider savings require a later authorized real call.

## Completed implementation and synthetic comparison

The patch changes `apps/api/app/quality.py` and regression coverage in `apps/api/tests/test_quality_gate.py`. The initial repair request and both output-contract/grounding correction messages now use unescaped Unicode JSON with the same sorted keys, compact separators and string fallback. The prompt explicitly locates the complete allowed references at `quality_context.renderable_source_refs` when the equal nested copy is omitted.

A synthetic 100-reference Chinese fixture compared the pre-patch source with the patch:

| Measurement | Before | After |
|---|---:|---:|
| User-message characters | 35,603 | 10,916 |
| All-message characters | 36,733 | 12,194 |
| Complete top-level references | 100 | 100 |

The user-message character reduction is 69.34%. Parsed payload equality passes after accounting only for the removed duplicate reference list; the input context remains unchanged. This is a character-count comparison, not a token or billing measurement. The original reproduction script assumed the nested list would always exist and raised `KeyError` after the repair; the dedicated comparison harness handles the intended omission and passes. The original evidence is preserved.

Independent final code review found no blocking or required-change issue. It confirmed that grounding validation receives the complete original context, only exactly equal list copies are removed, `_canonical` and `_fp` remain unchanged, and Unicode coverage includes the initial request and both correction paths. Actual provider behavior, token use and billed savings have not been measured.

Evidence: `logs/test-runs/quality-repair-context-synthetic-20261207/comparison.json` and `compare_synthetic.py`. Both comparison model-call and real-database counts are zero.

## Completed baseline regression

Before this patch, the frozen API suite completed with 1,881 passed, 41 skipped, zero failures and zero errors. The skipped cases require real PostgreSQL. Pytest reported 5,134 warnings and took 898.46 seconds; both pytest and the wrapper exited zero.

The runner verified unchanged hashes for 163 API source, test and script files. It disabled dotenv, cleared credentials and experiment-workspace environment, used synthetic SQLite and blocked network, private-file and non-synthetic SQLite access. Its guard log recorded zero violations. No real Provider request or author database access occurred.

Evidence: `logs/test-runs/phase07-current-full-api-20261207T115704Z/`, including `pytest.log`, `result.json`, `isolation.json`, `junit.xml` and source manifests. This full-suite result applies to the pre-patch source; subsequent targeted results must be reported separately.

## Post-patch quality regression

The complete quality module passed 166 tests with 652 warnings in 43.46 seconds; pytest and the wrapper both exited zero. Coverage includes unescaped Chinese, equal and unequal reference lists, missing/null/reordered top-level references, preservation of full repair payload and input immutability, the correction paths, and a fixed historical finding fingerprint.

The isolated wrapper took 45.031 seconds. It checked stable hashes for 163 API source, test and script files and recorded zero guard violations. This result applies to the patched quality module. The 1,881-test full API result above is the completed pre-patch baseline; no post-patch full API run is claimed.

Evidence: `logs/test-runs/phase07-repair-prompt-focused-20261207T1231/`, including `pytest.log`, `result.json` and `wrapper-result.json`.

## Post-patch Web and responsive acceptance

Web unit tests passed 22/22. TypeScript checking and the production build exited zero; each command ran once. Final browser verification passed 248/248 assertions. Library, new-book wizard, chapter reader/editor, project navigation, populated library, long-Chinese forms and the accessible product dialog were checked at 320, 390, 768, 1024, 1440 and 1920 CSS pixels. Loading/error/empty/retry, keyboard focus and intercepted chapter-save 503-to-200 retry were checked at 320px. Motion pause and reduced-motion checks passed.

Four existing live-poller unit tests passed for serial requests, backoff and last-update retention, hidden-tab abort/resume, disposal and timeout. No new browser hidden-tab lifecycle experiment was performed. The wizard was not submitted; intercepted chapter responses do not prove backend save persistence. Native unsaved-cancel confirmation was not verified after CLI modal interception.

The first wrapper had a root-path error and stopped before services or tests. A later native-confirm interruption left the initial state segment incomplete and affected one subsequent intercepted synthetic project request. The initial 246/248 verification is preserved. Only the incomplete state segment and affected library-extra segment were rerun; the latter used a fresh dedicated browser session and recorded zero intercepted writes. Product code was not changed for these harness issues. Final console evidence has five expected synthetic HTTP errors and no unexpected errors.

All 56 Web source digests stayed unchanged. Tests used fresh synthetic SQLite with zero projects, real Provider calls and author-database accesses. Browsers and isolated services were closed, ports 8057/3057 were clear, and screenshots/image views were zero.

Evidence: `logs/usability-qa/phase07-critic-prompt-scope-20261207T122637Z/report.md`, `results.json`, `results-initial.json`, `web-validation-result.json` and cleanup/source-freeze records. Backend semantics are covered by the separate 166-test quality regression.

## Novel and spend boundary

The manuscript remains at seven of twelve chapters, 20,183 WriterWordCounter units and 19,336 Han characters. Current quality reviews remain unassessed or stale. Chapters 8–12, whole-book continuity and literary review, the final revision and complete-book exports remain outstanding.

The existing additional-spend limit is CNY 20. The verified local checkpoint has CNY 19.423672 estimated spend, CNY 0.571594 held reservations and CNY 0.004734 available. A normal Writer request reserves at least CNY 0.262144 for output before input. This increment neither changes that limit nor releases unknown usage, and it makes zero paid model calls.
