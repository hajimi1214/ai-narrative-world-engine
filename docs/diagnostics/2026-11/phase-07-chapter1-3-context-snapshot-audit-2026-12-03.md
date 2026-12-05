# Phase 07 chapters 1–3 Writer context snapshot audit

Date

2026-12-03 (Asia/Shanghai)

## Method

Opened archived Tidal Echo SQLite snapshots with SQLite `mode=ro` and `PRAGMA query_only=ON`. Rebuilt chapter-source and Writer-context fingerprints using the current code. Output contains only chapter numbers, draft versions, equality flags, reason codes, and metadata field names. It contains no prose, prompt, response, API key, scene values, or plan text. No Provider was called and no database was modified.

## Findings

- The earliest inspected snapshot, `tidal-echo.pre-baseline-repair-20261126-021746.sqlite`, contains chapter 1 draft v34 and a stored `PASS` assessment. Its saved planning task says version 5, and its plan ID, plan fingerprint, and chapter-task ID match the approved v5 plan in that snapshot. The current freshness checker nevertheless returns `WRITER_SOURCE_CHANGED`; the chapter-source fingerprint matches, and omitting the current chapter title does not reproduce the stored Writer-context fingerprint.
- By `tidal-echo.pre-quality-target-recovery-20261126-081859.sqlite`, chapters 1–3 have drafts v34, v2, and v15. Their chapter-source fingerprints match current source, and the current checker returns `WRITER_SOURCE_CHANGED` for all three. For chapters 1 and 2, saved and current plan versions, plan IDs, and task IDs match, while `plan_fingerprint` differs. For chapter 3, those planning-task identity fields also match, yet the Writer-context fingerprint still differs.
- Between those two snapshots, the approved plan remained version 5 with the same plan and task IDs. Plan-level `generation_report` and `source_fingerprint` changed, and chapter 3's `foreshadow_payoff` field changed. Those later metadata differences may contribute to staleness for chapters 1–2, but they cannot explain why chapter 1 already fails the current checker in the earlier snapshot, or why chapter 3 fails when its saved plan fingerprint matches.
- Rebuilding top-level component hashes with current code across the four available checkpoints showed `planning_task` as the only component whose hash changed between the 2026-11-26 baseline and later snapshots for chapters 1–3. The aggregate fingerprint already failed to match in the earliest available snapshot for every chapter present there. This confirms later plan-task drift, but leaves at least one pre-baseline context difference unresolved.
- Additional reconstruction candidates were tested using the saved source manifest, saved planning task, titleless-adoption compatibility, and combinations of those values. No candidate reproduced the historical aggregate fingerprint for chapter 1 v34, chapter 2 v2, or chapter 3 v15. Candidate component differences were limited to `source_manifest`, `planning_task`, and `chapter` metadata. No candidate values or hashes were emitted.
- The saved draft does not contain the complete historical Writer-context object or per-component hashes. The available source manifest exposes only the keys `literary_experiment` and `planning_task` as differences from the current rebuilt manifest. It does not preserve old values for every hashed component, including POV subjective context, entity labels, character voice profiles, writing rules, and renderable reference projection.

## Conclusion

The saved aggregate fingerprint and current semantic data are insufficient to identify one historical field as the cause for all three chapters. Plan fingerprint changes are a confirmed later difference for chapters 1–2, but not a complete explanation for chapters 1–3. Do not manually rebind the old assessments. A fresh Writer context and assessment, or original per-component snapshots from generation time, is required to resolve the remaining uncertainty.
