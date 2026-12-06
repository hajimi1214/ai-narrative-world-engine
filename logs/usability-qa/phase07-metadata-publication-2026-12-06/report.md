# Metadata publication: offline UI acceptance

- Checked at: 2026-12-06 11:41 +08:00.
- Product change: only the offline version-metadata exporter; no UI or API implementation changes.
- Runtime: API `127.0.0.1:8023`, Web `127.0.0.1:3023`.
- Database: a newly created synthetic SQLite file in this QA directory, separate from all author and Tidal Echo databases.
- Provider and embedding provider disabled, API keys empty, `Settings.model_config["env_file"] = None`. No private configuration, manuscript, or ledger was read.

## Measured coverage

At 320, 390, 768, 1024, 1440 and 1920 CSS pixels:

| Surface | Result |
| --- | --- |
| Empty library using the isolated API | Document/body width equals viewport; no visible controls outside the viewport |
| New-book wizard, opened without submission | Fits viewport; primary action remains visible |
| Chapter reader, synthetic route responses | 11,340 characters of repeated Chinese fixture text; no page overflow; edit action visible after scrolling |
| Chapter editor, synthetic route responses | Textarea fits its width; no page overflow; save action visible after scrolling |

At 320 px, the project navigation drawer opened, closed with Escape, and returned focus to its trigger. Geometry and visibility results are asserted by a Python check and saved in `results.json`; no screenshots were taken or viewed.

## Engineering checks

- `pnpm test`: 22 passed, 0 failed.
- `pnpm exec tsc --noEmit`: exit 0.
- `pnpm build`: exit 0.
- Combined output: `logs/test-runs/phase07-metadata-publication-web-2026-12-06.log`.

## Limits and cleanup

- Reader/editor data was intercepted synthetic browser fixture data, not evidence of backend persistence. The wizard was not submitted and the save workflow was not accepted as verified.
- An additional legacy loading/error/save-retry harness timed out waiting for an error alert. It is inconclusive; this run does not claim those states passed. Full keyboard traversal, every dialog, touch target sizes, animation/reduced-motion behavior, and hidden-tab polling were not browser-verified. Existing Web unit tests for serial polling and hidden-tab cancellation passed.
- The API observed one project-metadata PATCH attempt for the synthetic fixture ID, rejected with HTTP 403. It did not reach a database mutation. No author or experiment database was used.
- The named browser was closed. All six processes belonging to the launched API/Web process trees were stopped; ports 8023 and 3023 had zero listeners afterward (`cleanup.json`).
- Retain only this report, `results.json`, `cleanup.json`, and the combined Web test/build log as compact local-commit evidence. Do not stage the synthetic database, raw browser/service logs, or temporary helper scripts.
