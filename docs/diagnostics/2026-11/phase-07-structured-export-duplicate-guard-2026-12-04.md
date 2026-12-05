# Structured reference export preflight filename

Date

2026-12-04 (Asia/Shanghai)

## Finding

The structured export's early preflight checked `world-archive-from-database.json`, while the export map and existing artifact use `world_archive-from-database.json`. The later write-collision check used the canonical export map and still prevented overwriting an existing canonical file. The defect therefore delayed refusal until after database queries and export assembly rather than protecting against a duplicate write in the standard path.

## Correction and verification

The preflight filename now matches the canonical export filename. The regression test creates a synthetic workspace with the canonical world archive already present and an empty placeholder SQLite file. The exporter raises `TIDAL_ECHO_STRUCTURED_EXPORT_EXISTS` before database queries, leaves the existing file unchanged, and does not create the hyphenated alias or other exports.

Targeted verification passed with `1 passed` in `logs/test-runs/phase07-structured-export-duplicate-guard-2026-12-04.log`. The test uses a temporary directory and synthetic metadata. It did not access the Tidal Echo database, manuscript content, providers, prompts, responses, or credentials.

## Provenance-manifest integrity hardening

The manifest generator now captures each source file as one byte snapshot and validates, hashes, and sizes that same byte string. It publishes the completed manifest with a same-directory hard link, which atomically fails if the destination already exists, including when another writer creates it during publication. A test simulates that competing-writer race and verifies the existing target remains unchanged. The manifest tests also verify the workspace database digest is unchanged after a read-only export.

The targeted provenance/export tests passed with `4 passed` in `logs/test-runs/phase07-export-provenance-manifest-2026-12-04.log`. Tests use synthetic SQLite and filesystem fixtures, with no Provider calls or manuscript data.
