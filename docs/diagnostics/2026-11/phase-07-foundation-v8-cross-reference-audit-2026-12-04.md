# Phase 07 foundation and approved v8 cross-reference audit

Date

2026-12-04 (Asia/Shanghai)

## Scope and method

This audit compares version bindings and record coverage in the original foundation package with the approved v8 plan exports. It covers world entities, characters, Canon facts, story threads, chapter-level foreshadowing declarations, and timeline identifiers. The isolated database was queried read-only with `mode=ro` and `PRAGMA query_only=ON`. The checks used identifiers, versions, counts, hashes, and field-presence metadata. No Provider was called. Chapter prose, prompts, and responses were not opened or emitted.

## Plan and foundation binding

`foundation-manifest.json` points to plan v5, which is `ARCHIVED`. It has no `plan_version` field. The current approved plan export is v8. Both plans have one volume, three arcs, and twelve chapter tasks. Matching counts do not establish matching chapter content.

The foundation ID sets retain all IDs they contain, but omit one current v8 record in each audited category.

| Record category | Foundation IDs | Current v8 records | Missing v8 record ID |
|---|---:|---:|---|
| World entities | 7 | 8 | `088c4d68-7419-4717-b860-7df4169fcc55` |
| Characters | 6 | 7 | `628957c3-57b3-481c-bfbf-8df0a8d9433d` |
| Canon facts | 11 | 12 | `41f787ea-8e28-4534-a4b2-2035ca9ce76a` |
| Story threads | 3 | 4 | `009e05a7-2970-4f5d-8b58-9ed295a794a9` |

`story-bible.md` and `setting-conflict-audit.md` do not match the digests in the foundation manifest. `chapter-plan.json`, `timeline.md`, and `foreshadowing-register.md` do match. `character-relationship-matrix.md` is not listed in the manifest. It contains all six distinct current character-name values, while the v8 dossiers contain twenty relationship fields across seven active records. The two representations were not shown to be semantically equivalent.

Literal-name coverage is partial evidence only. `story-bible.md` contains names for 7/8 current entities and all six distinct character-name values. `setting-conflict-audit.md` contains names for 0/8 entities and 1/6 distinct character-name values. These counts do not prove whether world rules, Canon facts, or relationships agree. No substantive contradiction was confirmed by this metadata and coverage audit.

## Active character identity ambiguity

The v8 dossier export contains seven active character records but only six unique non-empty name values. Two different active record IDs share one name and have different non-name dossier fields. The legacy relationship matrix contains names without record IDs, so it cannot disambiguate the two records.

| Record ID | In foundation ID set | v8 chapter cast references | v8 structured timeline references | Relationship fields | Scene-execution bindings | Other existing references |
|---|---:|---:|---:|---:|---:|---|
| `9163c8b5-41b7-4a18-a1e6-d69b32af1620` | Yes | 12, across all 12 chapters | 67 | 5 | 63 | Referenced by the current approved plan and timeline export |
| `628957c3-57b3-481c-bfbf-8df0a8d9433d` | No | 0 | 0 | 0 | 0 | 4 character-decision rows and 4 scene-performance-turn rows |

Both records are active. The second record has the stored database timestamp `2026-11-25 06:50:02` in a timezone-naive column. Its four decisions are all `REJECTED` or `SUPERSEDED`. Its four LLM performances are all `INVALIDATED`, with zero scene-execution bindings. Two associated world resolutions are `UNRESOLVED`. Its performance IDs do not appear in chapter-world-branch performance lists.

This history is consistent with an unplanned record left by invalidated trial runs. It does not prove that interpretation, because the dossier fields differ and the four decisions/resolutions remain part of the experiment history. The record was not merged, deactivated, or deleted. Identity and provenance remain unresolved.

The persisted Auto Director run was created before v8 and still has the older record in `foundation.character_ids`, even though its current approved plan is v8 and every v8 chapter task references the other record. Its chapter 8 autonomous-run configuration contains the current v8 chapter task reference. The Writer handoff previously preferred the run's foundation ID and could override that chapter-specific POV reference. The code now defers to `WriterPOVResolver` when the chapter plan supplies a POV reference, preserving explicit author-selected character IDs and using the foundation default only when the plan has no POV reference. The isolated Auto Director/Writer and C_ENGINE suites passed 204 tests after this correction. Results are recorded in `logs/test-runs/phase07-writer-pov-plan-reference-2026-12-04.log`. No chapter data or plan was rewritten.

## Foreshadowing and timeline cross-reference

The legacy foreshadowing register lists F01–F10. The v8 plan contains creation declarations for all ten IDs and payoff declarations for nine. F02 appears as a chapter 3 payoff in the legacy plan and is absent from the v8 payoff declarations. The current v8 foreshadowing ledger has zero realized entries. This records a plan difference and an evidence gap. It does not establish whether the payoff was intentionally retired or whether the plan still needs a payoff.

The legacy `timeline.md` has twelve non-empty lines and no identifiers matching the UUIDs used by the structured v8 scene and event exports. The v8 exports contain 65 scene IDs and 67 event IDs, with no direct ID match from the legacy timeline. Every exported scene and event currently has `world_time` unset. The two timeline representations therefore cannot be reconciled by identifier or verified as a complete chronology.

## Conclusion

The approved v8 structured exports are version-tagged database snapshots. The legacy foundation package remains bound to archived v5, has incomplete v8 ID coverage, contains two files with changed digests, and has no reliable timeline-ID crosswalk. The checks found specific coverage, foreshadowing, and character-identity differences, but they do not certify semantic consistency or establish a substantive contradiction. Keep the legacy package unverified against v8 until its contents are explicitly reconciled. No manifest, plan, database record, or export was changed during this audit. A Writer POV handoff defect found during the cross-reference was fixed in the current code and validated with offline tests; the isolated database was not modified.
