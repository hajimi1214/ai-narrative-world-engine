# Phase 07 local spend-limit amendment — 2026-12-08

The author explicitly approved raising this experiment's local additional-spend ceiling from CNY 20 to CNY 30 on 2026-12-08. This amendment adds CNY 10 of local allowance. It does not authorize recharge, plan purchases or provider-account limit changes.

## Implementation and checks

`increase_additional_spend_limit` changes the existing private control under the shared ledger lock and compares the current limit with the caller's expected old value. It rejects reductions, limits above CNY 30, inconsistent authorization state, an unexpected continuation scope, provider-account changes and in-flight calls. Initial spend-control configuration remains capped at CNY 20.

The operation appends an amendment and preserves the original budget authorization, estimated spend, unknown-use reservations, status and call history. The continuation authorization's limit copy follows the approved ceiling, retaining its original authorization reference and timestamp.

- API connection-module regression: 74 passed, with five existing deprecation warnings.
- Cross-process CAS regression: exactly one of two concurrent CNY 20-to-30 amendments succeeds; the other receives a stale-value rejection; exactly one amendment is recorded.
- Independent code review and follow-up review: no blocking findings.
- `git diff --check`: passed.
- Isolated browser acceptance at 320, 390, 768, 1024, 1440 and 1920 CSS pixels: 248/248 assertions passed.
- Web tests: 22/22 passed; TypeScript and production build passed.

Browser evidence is retained locally at `logs/usability-qa/phase07-spend-amendment-20261208/`. It covers the library, wizard, chapter reader/editor, navigation and state/keyboard behavior with synthetic data. Chapter responses and save retry were intercepted synthetic responses; backend persistence and real-model behavior were not exercised. The wizard was not submitted. Native discard confirmation and an actual browser hidden-tab transition were not exercised; existing polling tests cover hidden-page logic. Product Web source hashes were unchanged.

## Applied private-ledger checkpoint

The amendment was applied only after tests and independent review, with the expected previous ceiling of CNY 20. No AutoDirector run was active. A private before-image and verification record were saved outside the repository.

| Field | Verified value |
| --- | --- |
| Local additional-spend ceiling | CNY 30.000000 |
| Estimated spend | CNY 19.423672 |
| Retained unknown-use reservation | CNY 0.571594 |
| Available for request reservations | CNY 10.004734 |
| Spend-control status | USAGE_UNKNOWN |
| In-flight requests | 0 |
| Amendments added | 1 |
| Provider account limit changed | false |
| Source database changed by amendment | false |

Source database SHA-256 remained `3b84a40d1cbcc8593248694c491c5b38546d52605a63086beee7fb76bbdd3e95`. Ledger SHA-256 changed from `4c570462526c166db1265a66c0a8174b996d56b05c395872e76ee4a8a1181ded` to `544371a2517e6a58379c70cd21bafcca7956625477c6ecef785184de15722cc6` for the audited amendment. These are checkpoint hashes, not claims about subsequent generation.

## Continuation boundary

At this checkpoint the manuscript still has seven of twelve chapters. Current formal chapter assessments, semantic summary review, complete-book continuity and literary review, and final complete-book exports remain open. The existing eighth-chapter run can now be resumed through its normal API path without increasing its token settings. Every subsequent real request must still pass the Recorder's exact reservation check. Unknown reservations remain held, and renewed cost or provider failures must pause work.

Private manuscripts, raw provider payloads, database backups and ledgers are excluded from Git.
