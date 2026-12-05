# Phase 07 foundation v8 provenance and coverage audit

Date

2026-12-04 11:49 Asia/Shanghai

## Scope and method

This audit checks provenance metadata, file digests, and record-ID coverage only. The isolated Tidal Echo SQLite database was opened with URI `mode=ro` and `PRAGMA query_only=ON`. Queries selected plan IDs, versions, statuses, fingerprints, row IDs, and counts. Foundation file digests were compared in memory without emitting file contents. No setting prose, Canon propositions, character or entity names, chapter prose, prompts, or responses were read into output. No database or export was modified and no Provider was called.

## Plan provenance

The foundation manifest was created on 2026-11-25 and references plan ID `1463a837-8726-4aca-b96d-6f21d21f301b`, which resolves to archived plan v5. The manifest has no `plan_version` field. The only current approved plan is v8, ID `57153e99-9913-470b-9d25-77add008c1f6`, with source fingerprint `sha256:39060e046a036440ff20adb0aa167e937a81d48a6dd7415e23a0aa906383187b`.

The exported `chapter-plan-v8-approved.json` is marked version 8 and `APPROVED`. The structured world archive records approved version 8 and the same fingerprint. Character dossiers, structured timeline, and foreshadowing-status exports each identify approved plan version 8. These exports establish their database snapshot provenance. They do not validate the older foundation prose against v8.

## Manifest file digest checks

| Manifest file | Current file digest matches manifest |
|---|---|
| `chapter-plan.json` | Yes |
| `foreshadowing-register.md` | Yes |
| `timeline.md` | Yes |
| `story-bible.md` | No |
| `setting-conflict-audit.md` | No |

The mismatching files have modification times after the manifest creation date. Their current contents cannot be certified by the manifest digest.

## ID coverage counts

The manifest ID sets were compared with records belonging to the same project. Every manifest ID still resolves, while one current record in each set is absent from the manifest.

| Record set | Manifest IDs | Current project records | Missing from manifest | Stale manifest IDs |
|---|---:|---:|---:|---:|
| Active world entities | 7 | 8 | 1 | 0 |
| Active characters | 6 | 7 | 1 | 0 |
| Canon facts | 11 | 12 | 1 | 0 |
| Story threads | 3 | 4 | 1 | 0 |

## Conclusion

The approved v8 plan and v8-tagged structured exports have valid matching provenance metadata. The foundation manifest remains bound to archived v5, two of its five file digests no longer match, and its ID sets do not cover every current record. The existing foundation package therefore remains unverified against v8. Rebinding its manifest or replacing its exports would claim validation that this metadata audit did not perform. A separate content-level comparison with v8 is required before those foundation materials can be certified.
