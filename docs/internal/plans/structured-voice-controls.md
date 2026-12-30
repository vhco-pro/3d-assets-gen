---
status: in-progress
branch: feat/structured-voice-controls
status_description: "The owner accepted Phase 1. Implementation starts from the deployed 0.6.0 release."
issue: null
goal: "An authenticated agent can request repeatable, directed VoiceDesign takes in Asset Studio and retrieve verified game-ready WAV files."
covers:
  - app/server/
  - app/pipeline/speech.ts
  - app/fake-comfy/
  - scripts/speech/
  - scripts/download-batch.py
  - README.md
---

# Structured VoiceDesign controls

## Context

### Owner summary

Keep Voice Batches as the game developer sees it today. Add an API option for agents to supply voice identity, delivery, language, sampling controls and output sample rate as structured fields. Save the settings and actual audio metadata for each take. Ship this with the existing VoiceDesign checkpoint first. A follow-up will turn a chosen take into a reusable character voice.

### Background

The current release accepts one legacy line or up to ten script lines, gives each take its own seed and collects WAVs through the shared tracker. The isolated Windows worker currently uses English, a 384-token generation limit and 24 kHz mono PCM. The browser can download the chosen WAVs in one ZIP. The checksum transfer and receipt endpoints currently serve models only.

## Scope

- Add structured VoiceDesign to the authenticated batch API, including compilation, validation, pinned capability discovery and reproducible request and output metadata.
- Extend checksum transfers and receipts to speech assets. Keep the existing browser selection and ZIP path.
- Keep the existing checkpoint and isolated worker lifecycle in Phase 1. Character references, the voice bank, clone and preset inference, and checkpoint reuse across jobs follow in Phase 2.

## Design

A request without any new fields keeps legacy text, hashing, defaults and replay. A structured request supplies at least one of `mode`, `language`, `voice_identity`, `delivery_and_intonation`, `generation_tuning`, `output` or `persist_as_character`. It must have either `text` or `lines` and uses the existing per-line length, script length, take count and queue bounds. Reject unknown structured fields and unsupported values before inserting rows.

| Field | Phase 1 contract |
| --- | --- |
| `mode` | Defaults to `design`. Explicit `design` is accepted. `clone` and `preset` return 422 while unconfigured. |
| `language` | English by default. Accept Chinese, English, Japanese, Korean, German, French, Russian, Portuguese, Spanish and Italian, case-insensitively. Return the canonical spelling. Reject Auto. |
| `voice_identity` | `age_group` is young adult, middle-aged or elderly. `gender` is male, female or neutral. `timbre` and `accent` accept up to 100 characters each. `speaker` and `voice_id` return 422 in design mode. |
| `delivery_and_intonation` | `emotion` and `pitch_contour` accept up to 100 characters each. `intensity` is subtle, moderate or intense. `pace` is very slow, slow, conversational, brisk or rapid. `volume_projection` is whispered, soft, normal, projected or shouting. |
| `generation_tuning` | `seed` is -1 or an unsigned 32-bit integer. `temperature` is 0.1 to 2, `top_p` is greater than 0 and at most 1, `top_k` is an integer from 0 to 200, `repetition_penalty` is 0.5 to 2, and `max_new_tokens` is an integer from 1 to 2048. Omitted sampling controls keep the pinned model defaults. Omitted `max_new_tokens` keeps the worker default of 384. |
| `output.sample_rate` | 24000 or 48000, defaulting to 24000. |
| `persist_as_character` | An omitted object or `enabled: false` leaves the take as an ordinary asset. Optional `name` and `emotion_tag` are validated when supplied and have no effect when disabled. Names are up to 100 characters. Emotion tags are neutral, angry, sad or urgent. `enabled: true` returns 422 until the voice bank is available. |

Strip square-bracketed and parenthetical stage directions from structured spoken text, then reject an empty result. Always pass the explicit language. Compile the supplied identity and delivery in fixed field order into a short instruction, with a separate sentence for each populated group. Use legacy `direction` when neither group contains a value, including when both objects are empty. Reject a request with neither a nonempty structured brief nor a nonempty direction. Keep the spoken line and the instruction separate in the worker request.

Resolve an omitted seed or `-1` once for a new batch. Use the resolved batch seed plus the zero-based job position, wrapping modulo 2³². Persist the actual seed for each job. Identical accepted requests with the same batch ID replay the original rows. Reusing an ID for changed content conflicts.

Return `mode`, `compiled_instruct`, `language`, `seed`, `checkpoint_revision`, `sample_rate`, `duration_sec` and `generation_tuning` on structured jobs. Rate and duration are null until collection, then describe the actual WAV. Publish mono PCM at 24 kHz or, when requested, resample to 48 kHz. A retry uses the same generation settings. Record the model and generation inputs needed to repeat a take on the pinned runtime. CUDA and library differences can change the output across machines.

Keep schema 4. Store structured batch settings in the existing batch metadata and measured audio metadata beside the collected WAV, committed together before marking the take done. Rehearse switching back to the current signed release while preserving completed rows and files produced by the candidate. Keep the previous worker available for rollback and drain structured work before reversing the app or worker.

Advertise available speech modes and checkpoint revisions in public health. Enable structured admission and GPU submission only while the worker advertises the structured protocol. A structured job queued before capability loss, including a retry, waits pending until support returns. The new worker accepts legacy queue requests from the deployed app. The new app continues to submit legacy requests to the old worker. A structured worker request uses a versioned envelope without the legacy top-level `direction` field, so the old worker fails before generating if capability changes between the tracker check and execution.

Worker requests use only existing server-generated job and attempt paths. Keep one isolated kill-on-close worker per take in Phase 1, release it before the next ComfyUI job and preserve model unload, cancellation and timeout behavior.

The transfer endpoint lists authenticated WAV links with unique line and take filenames. Its matching receipt verifies the saved checksums and rejects stale or incomplete transfers. Voice receipts keep WAVs available for audition, export and later character references. The existing 3D receipt continues to start its cleanup period. Keep dialogue, instructions and credentials out of operational logs.

## Acceptance Criteria

- [ ] AC-01: Structured requests compile the specified identity and delivery deterministically, remove stage directions from spoken text, and send an explicit supported language. Legacy requests keep their existing text, replay and response behavior.
- [ ] AC-02: A fixed structured request and seed produce the same per-take seeds across batches. Replay and retry preserve the generation settings. Unknown or invalid controls and unavailable modes are refused before queueing.
- [ ] AC-03: Job metadata identifies the compiled settings and checkpoint and reports the measured WAV sample rate and duration after completion. The pinned Windows worker generates playable 24 kHz and 48 kHz mono PCM WAVs.
- [ ] AC-04: Authenticated agents can verify a WAV batch using the transfer and receipt endpoints. WAVs remain available afterward. Authentication, selected WAV ZIPs and verified 3D delivery continue to work.
- [ ] AC-05: Health reports only configured and ready speech modes and checkpoint revisions. Losing the speech worker, cancelling a take or rolling back the app does not prevent 3D submission or lose completed assets.

## Test Plan

| Criterion | Evidence |
| --- | --- |
| AC-01, AC-02 | Pure compiler tests and API integration tests for exact legacy replay, defaults, invalid structured controls, deterministic seeds and retry. |
| AC-03 | Worker protocol tests and an authorized Windows GPU run. Decode a real WAV at each supported rate and compare its header and duration with the job metadata. |
| AC-04 | Exercise the authenticated endpoints and the client script against an isolated stack. Verify a correct receipt, rejection of a stale or wrong receipt, and the unchanged voice ZIP and 3D delivery journeys. |
| AC-05 | Exercise both legacy/structured app and worker pairings, capability loss between enqueue, retry and submission, explicit refusal of the new envelope on the legacy worker, cancellation, and existing-data upgrades against the fake. Rehearse upgrade and rollback with the currently deployed image, candidate image and retained candidate WAVs on disposable data. Verify the isolated Windows worker update and check the private site after deployment. |

## Tasks

- [ ] T1 Implement structured request validation, deterministic compilation, batch replay and capability discovery (AC-01, AC-02, AC-05).
- [ ] T2 Extend the isolated worker and persist generation and WAV metadata (AC-02, AC-03, AC-05).
- [ ] T3 Extend verified batch delivery to voice and document the authenticated API (AC-04).
- [ ] T4 Verify the upgrade and real GPU rehearsal, then ship the signed app image and matching worker (AC-03, AC-04, AC-05).

## Open Questions

None for Phase 1. The Windows worker update, any needed idle ComfyUI restart and live GPU submissions require separate approval.

## Review Log

| Date | Review | Kind | Commit | Model | Isolation | Outcome |
| --- | --- | --- | --- | --- | --- | --- |
| 2026-12-30 | R-1 | spec | `75d3311` | inherited | procedural | 3 blocking findings |
| 2026-12-30 | R-2 | spec | `0bb1b93` | inherited | procedural | clean |
| 2026-12-30 | R-3 | spec | `0bb1b93` | n/a | n/a | accepted by owner |

### R-1

Three blocking findings in `75d3311`:

1. **AC-01 and AC-02 lack an exact API contract.** Define the attachment’s request and response keys, accepted languages and tuning ranges, seed overflow, direction precedence, and which Phase 2 fields Phase 1 rejects. The attachment shows `max_new_tokens: 2048`, while the existing worker hard-codes `384`. Set the intended limit and test it explicitly.
2. **AC-02 and AC-05 need scheduler-side protocol gating.** Admission checks alone leave structured jobs queued before a worker downgrade or restart vulnerable to silent fallback. The old worker hard-codes English and 24 kHz. Require queued and retried structured jobs to wait or fail visibly on a legacy worker, and test that legacy jobs still run across both deployment pairings.
3. **AC-05 promises rollback without loss but tests only upgrade and post-deploy health.** Specify the metadata storage and schema strategy, then test rollback using the deployed baseline and a WAV created after the upgrade. The existing schema rollback restores a pre-upgrade database, so a newer WAV can survive on disk while its job row disappears.

### R-2

NO FINDINGS

## Sources

- [Qwen3-TTS API documentation](https://github.com/QwenLM/Qwen3-TTS)
- [Pinned Qwen3 VoiceDesign checkpoint](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign/tree/5ecdb67327fd37bb2e042aab12ff7391903235d3)
- [Voice Batch release](https://github.com/vhco-pro/3d-assets-gen/releases/tag/v0.5.0-feat-voice-batch-wav.1)
