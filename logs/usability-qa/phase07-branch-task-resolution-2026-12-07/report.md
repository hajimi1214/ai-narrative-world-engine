# Phase 07 branch-task resolution upgrade acceptance

2026-12-07, isolated synthetic workspace.

## Results

- The library, new-book wizard, chapter reader and chapter editor each fit widths of 320, 390, 768, 1024, 1440 and 1920 CSS pixels. There was no page-level horizontal overflow, the relevant action remained visible, and the 11,340-character synthetic Chinese editor value fit its field at every width.
- At 320px, chapter navigation opened and Escape closed it with focus restored. The editor loading state remained within the viewport, the injected error was announced, and retry reached the synthetic reader. Keyboard focus reached the cancel and enabled save actions with visible outlines.
- The Web test suite passed 22/22 tests. TypeScript checking and the production build both passed. Each command exited with code 0.
- Final verification passed 27 compact result checks. The branch-resolution source files matched the developer's frozen hashes.

## Verification scope

The browser used an empty SQLite database created for this run, with query-only access for final inspection. The model providers, keys and dotenv loading were disabled. Chapter API routes and their loading/error/retry data were synthetic browser fixtures. The new-book wizard was opened without submitting a project. No write request, real model request or screenshot occurred. The synthetic database contained zero projects after the run.

The backend behavior itself was checked separately by the implementation agent using targeted synthetic scenarios, with 10 passed and 104 deselected. This Web acceptance did not repeat those cases or exercise backend persistence.

The first shortened keyboard fixture left its save button correctly disabled, so the second Tab could not reach it. I updated the fixture to change the synthetic draft before testing the keyboard path and reran only that 320px state segment. The final result passed. During that rerun, a one-shot API health probe happened before the API listener was ready and received connection refused. The intercepted browser state and editor flow completed, and final cleanup confirmed the browser session closed and both service ports had no listener.

## Commands and evidence

`node --test`, `node node_modules/typescript/bin/tsc --noEmit --incremental false`, and `node node_modules/next/dist/bin/next build` ran once each. Their logs and exit codes are stored here. The browser scripts reuse the existing December 6 synthetic fixtures, adjust only API/Web ports, and retain loading/error handling plus one keyboard focus path.

- `web-tests.log`
- `web-types.log`
- `web-build.log`
- `web-validation-result.json`
- `library-wizard-result.json`
- `chapter-reader-editor-result.json`
- `states-320-result.json`
- `results.json`
- `cleanup.json`

## Limitations

The chapter UI used synthetic route responses, and the chapter save action was not exercised. Chapter selection from an active branch is covered by the implementation agent's separate API regression. Whole-book data and author databases were not accessed.
