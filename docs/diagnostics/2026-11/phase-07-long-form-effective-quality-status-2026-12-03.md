# Phase 07 long-form effective quality status correction

Date

2026-12-03 (Asia/Shanghai)

## Finding

The long-form chapter overview selected the latest active quality assessment and fell back to the stored chapter status. It did not verify that an assessment belongs to the current Writer draft or still passes freshness checks. A historical stored `PASS` could therefore count toward the current approval rate and expose an old score after its source became stale.

## Correction

- `LongFormEvaluationService` now selects an assessment for the chapter's current Writer draft ID and content fingerprint, then runs `QualityAssessmentFreshnessChecker` with `require_current=True`.
- A fresh assessment retains its saved status. A stale assessment projects as `STALE`. A current draft without a matching assessment projects as `NOT_ASSESSED`.
- Only fresh `PASS` assessments count as approved. Stale or unassessed existing chapters count as needing attention. Planned chapters without a chapter remain `NOT_STARTED` and do not count as blocked.
- Stale scores and review reason codes are omitted from the long-form projection. The chapter workspace now replaces stale assessment details with a re-review message. Persisted chapter workflow status remains a stored lifecycle field.
- The top-level `quality_status` is the effective status used by the chapter workspace. The nested chapter's existing `quality_status` retains its stored meaning, with `effective_quality_status` added alongside it for callers that need both values.
- The chapter header labels the retained database lifecycle status as `工作流记录` so a stored `QUALITY_APPROVED` value is visibly distinct from the current effective quality badge.
- The next-chapter cursor now resumes the highest-numbered active chapter until its effective quality status is fresh `PASS`. It then advances to the next planned chapter number. This fixes an existing empty chapter 8 being skipped in favor of chapter 9. Lower-numbered stale chapters remain visible in the evaluation summary instead of moving the writing cursor backwards.
- A fresh `PASS` chapter's stored assessment is freshness-checked before the cursor advances. An existing chapter without a current Writer draft is returned with `NOT_ASSESSED` and `CHAPTER_SOURCE_NOT_READY`.

## Writer-context diagnostic provenance

- New Writer, author-edit, restored/rebased drafts record namespaced hashes for the top-level semantic components that form the existing Writer-context fingerprint. The diagnostic uses the existing JSON source manifest, requires no schema migration, and is written after computing the unchanged aggregate fingerprint.
- Freshness checks compare those saved hashes with the current components. The quality endpoint returns only an allowlisted set of component names. It never returns component hashes or values, and prompt projections strip the diagnostic metadata.
- Quality-repair drafts inherit the source component snapshot. Legacy drafts without the metadata retain the existing generic `WRITER_SOURCE_CHANGED` behavior.
- The component snapshots cannot be reconstructed for chapters 1–3 because their original component values were never stored. The read-only snapshot audit narrowed later plan drift but did not establish one cause for all three. Those approvals remain stale until a new Writer context and assessment are created.

## Verification

- API regression tests passed: six targeted Writer, authoring, quality, backup, and long-form modules passed 304 tests. The full Provider-disabled API suite passed with 1,678 passed and 41 skipped after all current code changes. The eight long-form cursor/status tests are included in the full suite. Logs are in `logs/test-runs/phase07-context-component-targeted-regression-2026-12-03.log`, `logs/test-runs/phase07-long-form-next-resume-regression-2026-12-03.log`, and `logs/test-runs/phase07-full-provider-disabled-api-regression-2026-12-03-context-components.log`.
- Web tests passed (22), TypeScript checking passed, and the production build completed.
- Browser QA used a synthetic SQLite database and real local `/long-form/evaluation` and `/long-form/next` routes with providers and embeddings disabled. The page selected the existing empty chapter 8, reported `CHAPTER_SOURCE_NOT_READY`, and did not skip to chapter 9. It also displayed `STALE`, `NOT_ASSESSED`, a 0% approval rate, and an attention status, while hiding the stale score and showing a re-review message.
- The chapter workspace passed checks at 320, 390, 768, 1024, 1440, and 1920 CSS pixels. The mobile/tablet menu opened and closed through the toggle and backdrop at 320, 390, and 768 pixels. No page-level horizontal overflow was observed.
- Browser evidence: `logs/usability-qa/phase07-long-form-effective-status-2026-12-03.md`, `.json`, and `.cjs`. The synthetic fixture builder is `logs/usability-qa/phase07-long-form-effective-status-seed-2026-12-03.py`.
- The production build initially exhausted local memory while using Next.js defaults. Re-running it with a temporary one-worker configuration succeeded. That temporary setting was removed after the build. The browser run used the production build and passed the chapter-state and responsive assertions. It reported two background prefetch errors for an unrelated `/retcon` route with `ERR_INSUFFICIENT_RESOURCES`, then fell back to browser navigation, and zero warnings. No chapter page or long-form API errors occurred.
- No Provider was called. The browser used synthetic text and a disposable isolated database. No author database was accessed or changed.
- A separate read-only metadata audit of the Tidal Echo SQLite database used `mode=ro` and `PRAGMA query_only=ON`. Before/after table row counts were unchanged. It confirmed 8 chapters, 78 Writer drafts, 64 assessments, one run, and 129 run steps. Effective chapter status remained 1–4 `STALE`, 5 `FAILED`, 6–7 `PASS`, and 8 `NOT_ASSESSED` without a current draft. On that read-only database, the long-form cursor returned task 8 with `CHAPTER_SOURCE_NOT_READY`, not task 9. Auto Director remained paused at `COST_BUDGET_EXCEEDED`; the usage ledger remained `USAGE_UNKNOWN`. The audit did not query manuscript or prompt fields and did not call a Provider.
- A separate read-only API-path scan found no other high-confidence stale-PASS leak in approval, approved-only export, Auto Director adoption, or author-guided chapter evidence flows. Those paths perform current-assessment audit/freshness checks. Other status-only checks preserve existing chapters against overwrite and do not claim current quality approval.
- A metadata-only version export was created in the isolated experiment output directory: 78 Writer draft versions across chapters 1–7, with assessment history metadata. The export selects only enumerated metadata columns, marks `content_included` false, and a structural verification found no content/prose/prompt/response field. Chapter 8 has no Writer version. JSON and CSV are `phase07-runs/tidal-echo/output/tidal-echo-version-metadata.json` and `.csv`; exporter is `apps/api/scripts/export_tidal_echo_version_metadata.py`. This satisfies the version-record export item but not the complete manuscript export.
