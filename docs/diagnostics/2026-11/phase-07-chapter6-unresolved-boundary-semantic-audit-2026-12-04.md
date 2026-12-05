# Chapter 6 unresolved-information boundary semantic audit

Date

2026-12-04 (Asia/Shanghai)

## Scope and method

This audit checks whether the current adopted chapter 6 draft preserves the boundary around its unresolved world resolutions. The isolated Tidal Echo database was queried read-only using SQLite `mode=ro` and `PRAGMA query_only=ON`. A private semantic reading classified each of the 18 resolutions against the adopted draft without returning prose excerpts. No Provider was called. No chapter, plan, assessment, database, or export was modified. The report contains only paragraph numbers, evidence IDs, and issue categories.

## Current chapter and structured evidence

The active chapter uses Writer draft v4, status `ADOPTED`, with 2,799 WriterWordCounter units. Its content fingerprint matches the chapter's current fingerprint and the current assessment fingerprint. The stored formal assessment is `PASS`.

The nine bound scenes contain 18 WorldResolution records. Every record is `UNRESOLVED`, with zero objective facts, zero state effects, and zero Canon references. Each retains 3–10 missing-information entries. These structural constraints establish that the resolutions themselves did not promote uncertain claims into world facts. They do not establish that the prose describes those claims as uncertain.

## Semantic classification

| Classification | Count | Draft locations | Interpretation |
|---|---:|---|---|
| Mixed handling | 6 | P1, P3, P12–P14, P16–P18, P26–P28, P30 | The prose preserves some uncertainty while making additional concrete claims that lack matching Canon or WorldResolution support. |
| Unknown retained or verification deferred | 9 | Primarily P7, P10, P14, P18–P24, P27–P28, P31–P32 | These passages explicitly keep the corresponding point unresolved or pending verification. |
| Not addressed in prose | 3 | Related to time-code, clock-source, and signature-timestamp questions | The prose does not address these resolution topics, so omission is not proof of compliance. |

The six mixed-handling resolution IDs are `9ab7e6bd-419d-4207-ba38-ca46c7cb0116`, `a882bc5c-734e-4058-a3a3-a3652f913067`, `aa93bf30-34d0-4b35-af93-bd66507293b9`, `f1b79277-07e5-4c67-abf4-25ea03999c6e`, `4c69a5fb-b080-49f4-9bf1-ff2a8f78ec96`, and `05b210bb-05f3-4f62-a02f-ba05432c044c`.

The nine resolutions whose uncertainty is retained are `d706742a-d2af-4952-88c8-939cdd5d9cc7`, `ee2280e3-8144-464b-a6ed-16bb5f442b9f`, `874ffa86-db5e-4b40-83e7-6f4dc486716f`, `59544286-8e3f-474a-9fae-ab4cbbe9f40a`, `1eddcd9f-836d-4f98-bd9a-da1ce2f2bbd0`, `0d633ba5-bcaa-41c8-87fe-c69c51cc5fb7`, `fec89a93-f309-4a1c-99d2-bc9b4381ffff`, `06a96668-6515-411d-9507-81a2b588fc66`, and `3022eea1-9138-41e2-9fa8-61e51b18f5e6`.

The three resolutions not addressed in the prose are `0a25a8ee-2fdf-4ad7-94c0-59c1c3552abd`, `57eb6718-25cf-454f-aa97-67eeb6a60e8f`, and `e7c5d8d8-d856-4a54-83c9-25b7cc29d483`.

## Boundary risk requiring revision

P30 makes a definite judgment about the historical year while P18 leaves the source and history unverified. This is an apparent internal contradiction. Other mixed passages contain concrete interface, sensor-display, register, migration-marker, or repair-record claims without supporting Canon references. Some may be valid as a character's direct observation, but the text must distinguish an observed display from a verified historical fact.

## Conclusion

The chapter's structural WorldResolution records preserve the unresolved state, but the prose does not consistently maintain that boundary. The independent semantic audit covered all 18 items, with 6 mixed-handling cases, 9 explicit or deferred unknowns, and 3 not addressed. The stored formal `PASS` assessment remains an assessment of its saved protocol and does not certify this newly identified semantic issue. This audit itself made no manuscript or database changes.

## Authorized manual revision follow-up

Under the author's prior instruction to rewrite the chapter while preserving unknowns, a manual revision was saved through `AuthorDraftService.save` in one transaction, creating v5. An independent read-only semantic review found that several revised claims were still phrased as facts, with a later uncertainty marker that did not retract them.

A second targeted manual revision was then saved through the same author-edit service in one transaction. It revised P1 S3/S6–S7, P3 S2, P14 S2, P18 S1, and P28 S1–S3. Draft v6 has ID `536815da-5fbe-4be4-bd92-ee766b8f2f0b`, parent v5, status `ADOPTED`, 3,077 WriterWordCounter units, and a matching chapter fingerprint. Versions v4 and v5 remain preserved in history and are now `SUPERSEDED`.

The current formal quality state is `STALE`; `current_quality_assessment_id` is null. The stored v4 `PASS` cannot be applied to v6. The run remains paused at `COST_BUDGET_EXCEEDED`. Neither manual edit called a Provider, and the provider ledger hash remained unchanged.

A full independent semantic re-review of v6 and fresh formal quality review remain pending. The existing structured records still contain 18 `UNRESOLVED` WorldResolution entries with no objective facts, state effects, or Canon references.

## v7 and v8 follow-up

Independent read-only sentence-level review of v7 classified 17 of 18 items as explicitly unknown or pending verification and one as mixed handling. It flagged P12 S3, plus scope ambiguities at P28 S5 and P32 S4. The author authorized a further targeted revision. `AuthorDraftService.save` created v8, ID `2d30a5bd-5398-491d-9727-e41f44cebb57`, parent v7, with 3,191 WriterWordCounter units. Only P12 S3, P28 S5, and P32 S4 changed. Versions v4–v7 remain preserved in the parent history.

The current draft pointer and content fingerprint match v8. It is `ADOPTED`, the stored quality status is `STALE`, and no current formal assessment exists. The latest Auto Director run remains paused at `COST_BUDGET_EXCEEDED`. The v8 edit made no Provider call and left the provider ledger hash unchanged.

An independent semantic review of v8 is pending. The reviewer confirmed the v8 pointer and fingerprint, matched all 18 resolution IDs, and ran only a lexical scan. It did not inspect the prose because the available text-reading path would place private chapter text in tool output logs. Lexical screening and structural IDs do not establish semantic compliance. The v7 classification must not be treated as v8 validation. Fresh formal quality review remains pending at the unchanged cost gate.
