# Offline chapter import recovery

The chapter editor accepts a complete `offline-note.v1` JSON backup or a UTF-8 TXT file up to 1 MiB. Whole-book backups use the separate book-restore entry.

File-read failures now have their own recovery message instead of being reported as invalid UTF-8. A finite set of typed error codes distinguishes type, declared or actual size, read failure, encoding, JSON syntax, JSON schema, empty TXT and unknown exceptions. The UI displays only fixed messages and never raw parser or filesystem errors. Valid imports retain the previous title/body and replacement-confirmation rules.

Starting an import cancels any pending debounced save before awaiting file I/O. If validation fails, existing page input and saved content remain available. A new valid file can be selected without reloading. The existing nullable local-storage parser contract is unchanged.

Targeted synthetic validation covers the error categories, both size checks, valid JSON/TXT recovery, failure redaction, pending autosave deadlines, stale project callbacks and valid retry. Web type checking and the isolated static production build pass. Actual packaged browser acceptance covers invalid UTF-8, JSON syntax/schema, retry, saved-content preservation after reload, and widths 320, 390, 768, 1024, 1440 and 1920 CSS px.

These are engineering checks. They do not establish authorship, author decisions, manuscript completeness, continuity or literary approval. The full book and final export remain unfinished, with literary status `NOT_ASSESSED / NOT_GRANTED`.
