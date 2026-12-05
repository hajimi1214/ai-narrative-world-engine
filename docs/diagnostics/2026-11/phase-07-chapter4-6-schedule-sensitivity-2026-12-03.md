# Phase 07 chapters 4–6 schedule sensitivity audit

Date

2026-12-03 (Asia/Shanghai)

## Source state

- The active plan is approved v8. Its chapter windows are 10:00–11:30 for chapter 4, 11:30–12:30 for chapter 5, and 12:30–14:30 for chapter 6.
- Chapter 4 v3 has an explicit 11:12 timestamp, followed by an on-site exchange recorded in the earlier semantic audit.
- Chapter 5 v18 has explicit times 11:31, 11:40, and 11:47. A paragraph-structure scan found 11:31 in paragraph 2, 11:40 in paragraph 11, and 11:47 in paragraph 15. That paragraph with 11:31 does not itself mention the dispatch center, arrival, departure, or travel.
- The chapter 5 draft has two duration references, 2 minutes and 22 minutes. Their text does not establish that they belong to one continuous interval. The earlier 29-minute sequence total cannot be reproduced from the current v18 duration references alone.
- Chapters 4–6 contain 27 staged scenes and 29 active timeline events. All 27 scene `world_time` fields and all 29 event `world_time` fields are null.

## Conditional travel constraint

The established archive-to-dispatch travel estimate is about 40 minutes. If the chapter 4 event after 11:12 is followed by departure from the archive, dispatch-center arrival is later than about 11:52. Under the earlier 29-minute sequence assumption, fitting the sequence inside chapter 5's approved window requires a start between approximately 11:52 and 12:01, which corresponds to an archive departure between approximately 11:12 and 11:21.

This is a feasible interval, not an observed schedule. It depends on when the chapter 4 exchange ends, when departure occurs, and whether the 29-minute total applies to current v18. If departure is later than approximately 11:21, that assumed sequence would need compression or a later chapter window.

## Disposition

The current evidence does not identify the 11:31 timestamp's scene-level referent or establish the chapter 5 departure time. The older 11:30-departure calculation describes a conservative case. It does not prove that the approved v8 windows are impossible, and the conditional interval does not prove that the existing prose is consistent. No timestamp, plan window, or chapter text was changed. Preserve the unresolved departure time and do not promote plan v9.

## Evidence method

Metadata and time-token checks used SQLite read-only mode. Only chapter/draft versions, time tokens, paragraph numbers, duration values, event counts, and `world_time` null counts were emitted. No chapter text, prompt, or model response was recorded. No Provider call was made.
