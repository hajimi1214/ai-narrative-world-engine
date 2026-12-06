# Phase 07 responsive acceptance

Date: 2026-12-06, Asia/Shanghai.

## Results

- 205 of 205 browser assertions passed.
- Web unit tests passed 22 of 22. TypeScript checking and the production build exited successfully.
- Viewports covered 320, 390, 768, 1024, 1440, and 1920 CSS pixels.
- The synthetic browser checks covered the library, new-book wizard, chapter reading and editing, mobile navigation, loading and error states, retry, keyboard focus, cancellation, and intercepted save outcomes.
- The source snapshot contained 202 API and Web application, test, and configuration files. Start and end SHA-256 maps matched.
- The sensitive-pattern scan checked 31 QA and console files. API-key, Bearer-token, and assignment-style key patterns had zero matches.

## Isolation and limitations

The API and embedding Provider were disabled. The browser used a new synthetic SQLite database with zero persisted projects. No model calls, author database access, or screenshots occurred. The new-book wizard was not submitted. Chapter save results were intercepted synthetic 503 and 200 responses.

The console audit recorded 17 errors, all for synthetic project URLs. Three were deliberately injected 503 responses, and 14 were missing-resource 404 responses after fixture routes were released. Both services and the browser were closed. Ports 8036 and 3036 had no remaining listeners.

The production build also printed three existing CSS Autoprefixer compatibility warnings about flex alignment values. The build exited successfully.

## Evidence

- `results.json` contains the 205 assertions and the run scope.
- `source-start.json` and `source-end.json` contain the source hashes.
- `cleanup-result.json` records browser and service shutdown.
- `console-summary.json` records the synthetic console-error classification.
- `logs/test-runs/phase07-adopted-unresolved-lineage-web-tests-2026-12-06.log` contains the Web test result.
- `logs/test-runs/phase07-adopted-unresolved-lineage-typecheck-2026-12-06.log` contains the type-check result.
- `logs/test-runs/phase07-adopted-unresolved-lineage-build-2026-12-06.log` contains the production build result.
