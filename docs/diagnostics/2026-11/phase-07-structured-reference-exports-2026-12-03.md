# Phase 07 structured reference exports

Date

2026-12-03 (Asia/Shanghai)

## Source and method

Exported structured records from the isolated Tidal Echo database with a SQLite `mode=ro` connection and `PRAGMA query_only=ON`. The exporter selects explicit fields from the current approved plan, world entities, Canon facts, characters, story threads, scenes, timeline events, and foreshadowing records. It does not query chapter prose, model prompts/responses, character memories, or API credentials. No database write or Provider call occurred.

## Artifacts

- `phase07-runs/tidal-echo/output/world_archive-from-database.json`
- `phase07-runs/tidal-echo/output/character-dossiers-from-database.json`
- `phase07-runs/tidal-echo/output/structured-timeline-from-database.json`
- `phase07-runs/tidal-echo/output/foreshadowing-status-from-database.json`
- `phase07-runs/tidal-echo/output/README-structured-reference-exports.md`

Repeat the export with `apps/api/scripts/export_tidal_echo_structured_reference_materials.py` after review. Existing files are not overwritten.

## Verified metadata coverage

- World archive: 8 world entities, 12 Canon facts, 4 story threads.
- Character dossiers: 7 characters. The character knowledge table is empty. Character memory records were not exported or treated as knowledge.
- Timeline: 65 active scenes and 67 active timeline events. All 65 scene `world_time` values and all 67 event `world_time` values are null. The export is a structural event list and does not invent dates or state-change values.
- Foreshadowing: formal ledger has zero entries. Approved v8 planning contains 10 creation declarations and 9 payoff declarations. They are separately labeled as plan declarations and are not presented as evidence that cues or payoffs exist in prose.
- The approved-plan export and the explicitly labeled planned chapter summaries are tied to v8. Character, world-archive, timeline, foreshadowing, version-metadata and progress files are snapshots of current database/workspace records. Their contents do not establish that the underlying foundation archives are bound to v8. Structural verification passed, and these exports exclude chapter prose, prompts, and responses.

## Format and index validation

The output directory now contains 12 files: 10 structured data/plan exports, the README index, and a provenance manifest. The 10 JSON data files parse successfully. The version metadata CSV contains 78 rows and 20 columns. The README names all 11 files other than itself. The progress snapshot lists all 12 files present in the output directory.

`tidal-echo-export-provenance-manifest-2026-12-04.json` records SHA-256 digests and sizes for the 11 pre-existing export/index files. It confirms the approved plan ID, version, status, and fingerprint against the isolated database. The chapter plan and world archive identify the plan by ID/version/fingerprint. Chapter summaries, character, timeline, foreshadowing, and boundary audit exports carry a plan-version field. Version metadata and progress files remain database/workspace snapshots. The manifest explicitly records the historical foundation package as `UNVERIFIED_AGAINST_CURRENT_APPROVED_PLAN` and does not claim its content is certified against v8. A verification pass found 0 hash mismatches and exact matches among the manifest file inventory, README index, output directory, and progress snapshot.

## Foundation-version binding correction

A read-only schema and metadata audit confirmed one active approved v8 plan with 12 chapter rows. A targeted comparison of `foundation-manifest.json` against the isolated database confirmed its project-local plan ID resolves to archived plan v5, not approved v8. The foundation documents therefore have an explicit but stale v5 binding and remain uncertified against v8. The provenance manifest separates artifacts that identify v8 by ID/version/fingerprint from those carrying only a version label or a current database snapshot. The database was opened with `mode=ro` and `PRAGMA query_only=ON`; no database or export record was changed.

## Completion boundary

These are database-derived structured reference materials, not a human-verified world bible or a complete literary timeline. The full novel, prose-based chapter summaries, completed continuity ledgers, full-book literary review, and final model/engineering reports remain outstanding. Chapters 8–12 have no completed prose, and the current spend gate remains `USAGE_UNKNOWN`.
