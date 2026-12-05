# Phase 07 current state and export freshness audit

Date

2026-12-05 (Asia/Shanghai)

## Method

The isolated Tidal Echo database was opened with SQLite `mode=ro` and `PRAGMA query_only=ON`. The progress snapshot builder was evaluated in memory at 2026-12-05 15:03 Asia/Shanghai. No snapshot or export was written. The checks selected chapter status, current draft and assessment metadata, continuity counts, run status, spend-control counters, and output-file timestamps. No chapter prose, prompt, response, secret, or credential was selected. No Provider was called.

## Current chapter state

| Chapter | Effective quality state | Current draft | WriterWordCounter units |
|---:|---|---:|---:|
| 1 | `STALE` | v34 | 2,973 |
| 2 | `STALE` | v2 | 2,803 |
| 3 | `STALE` | v15 | 2,948 |
| 4 | `STALE` | v3 | 2,550 |
| 5 | `FAILED` | v18 | 2,900 |
| 6 | `NOT_ASSESSED` | v8 `AUTHOR_EDIT` | 3,191 |
| 7 | `PASS` | v2 | 2,800 |
| 8 | `NOT_ASSESSED` | No current draft | — |

Chapters 1–7 have adopted current drafts, totaling 20,165 WriterWordCounter units. Chapter 8 has no current Writer draft. Chapters 9–12 have no completed prose. Chapter 6 v8's content fingerprint matches the chapter pointer. Its current quality assessment is empty because v8 followed the earlier v4–v7 edits.

The only Auto Director run is `PAUSED` at `COST_BUDGET_EXCEEDED`. The local spend ledger remains `USAGE_UNKNOWN`, with ¥19.417538 estimated and ¥0.564982 reserved against the existing ¥20 local limit. The estimated remaining amount is ¥0.017480, there are zero in-flight calls, and supplier-total reconciliation remains false. No account setting or local limit was changed.

## Export freshness

| Artifact | Captured state | Freshness finding |
|---|---|---|
| `tidal-echo-version-metadata.json` and CSV | 2026-12-03; 78 Writer drafts | Predates the chapter 6 v5–v8 manual revisions. Current database has 82 Writer drafts. |
| `phase07-progress-snapshot.json` | 2026-12-04 20:27 | Predates the chapter 6 v5–v8 edits. It still records the earlier chapter 6 state. |
| `tidal-echo-export-provenance-manifest-2026-12-04.json` | 2026-12-04 20:27 | All 11 digests still match the exact captured files. The manifest establishes byte integrity for those old files, not their freshness against the current database. |

The output README and manifest still agree with the recorded output inventory. They do not represent the current chapter 6 version or assessment state. Refresh these metadata exports and rebuild the integrity manifest during final book export after the manuscript and assessments stabilize. This audit intentionally left the existing no-overwrite artifacts unchanged.

## Conclusion

The current database supports seven adopted chapter drafts, one pending chapter 8, and open assessment/continuity work. Chapter 6's current v8 draft follows four manual revision versions, all preserved in the parent chain. The latest full Provider-disabled API regression passed 1,704 tests with 41 skips on 2026-12-04. The real-model run remains paused at the unchanged local cost gate. Current per-chapter and ledger status are available from this read-only audit; the checked-in progress snapshot and export manifest are older metadata.
