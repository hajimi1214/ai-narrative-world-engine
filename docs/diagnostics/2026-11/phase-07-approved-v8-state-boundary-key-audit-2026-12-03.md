# Phase 07 approved v8 state-boundary key audit

Date

2026-12-03 (Asia/Shanghai)

## Method

Read-only inspection of the approved plan v8 state dictionaries in the isolated Tidal Echo database. SQLite used `mode=ro` and `PRAGMA query_only=ON`. The report includes state-key names only. It does not include any state values, prose, prompts, or model responses. No database was changed and no Provider was called.

## Summary

- 12 ordered chapter tasks produced 11 adjacent state boundaries.
- Only boundary 8→9 has a shared key, `official_report`, and its stored values differ.
- The other ten boundaries have no shared state keys.
- Across all boundaries, 32 prior-chapter end keys are not named in the next chapter's start state, and 23 next-chapter start keys are not named in the preceding end state.

## Boundaries

| Boundary | Shared keys | Mismatched keys | Prior end-only keys | Next start-only keys |
|---|---|---|---|---|
| 1→2 | — | — | alerts, legacy_timestamp, public_order, source_versions | missing_window, three_alerts |
| 2→3 | — | — | cause, merge_window_minutes, model_versions | identity, old_record |
| 3→4 | — | — | name_register, physical_record, timestamp | beacon_map, old_signal |
| 4→5 | — | — | legacy_network, sender, warning_source | current_alerts, hotfix |
| 5→6 | — | — | effect, hotfix, signature | warning_record_status |
| 6→7 | — | — | cause, delay_minutes, evidence_review, route | clock_delay, hotfix, model_versions |
| 7→8 | — | — | root_cause, route_decision | blank_register, mother_testimony |
| 8→9 | official_report | official_report | redaction, signal_content | father_identity |
| 9→10 | — | — | father, public_names, report | north_route, outer_gate |
| 10→11 | — | — | north_route, withdrawal_condition | evacuation, seven_beacon, storm |
| 11→12 | — | — | communications, energy_gate, north_route | archive, damage, storm |

## Interpretation

This audit reports exact key matches and mismatches only. It does not establish that differently named keys lack semantic continuity, that end-only keys are intentionally discarded, or that start-only keys are unsupported. The `official_report` mismatch at chapter 9 is a concrete consistency-review target. The other boundaries need author/continuity review before any state fields are changed. The approved plan remains untouched.
