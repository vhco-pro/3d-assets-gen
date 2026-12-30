---
status: draft
status_description: "Phase 1 scope for review. Voice Batches is live. Structured requests and worker changes await scope acceptance."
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

Omitting structured fields keeps the legacy payload, dialogue, request hash, defaults and replay behavior. Structured submissions can use `text` or the current `lines` list, use up to four takes per line, and keep the current admission and GPU queue bounds. Validate structured fields before creating rows. Strip square-bracketed and parenthetical stage directions from structured spoken text, then reject an empty result. Pass an explicit supported language, defaulting to English. It must not be Auto.

Compile a deterministic identity and delivery brief from the supported fields. Use legacy `direction` when structured instructions are absent. Keep the spoken line and the instruction separate in the worker request. Validate sampling controls and sample rate. Retain the current worker defaults for omitted controls. Resolve `-1` or an omitted seed once for a new batch, store the actual unsigned 32-bit seed for each take, and give each take a distinct deterministic seed from its position. Identical accepted requests with the same batch ID replay the original rows. Reusing an ID for changed content conflicts.

Return the mode, compiled instruction, resolved seed and pinned checkpoint revision per job. Read the actual sample rate and duration from the completed WAV. Publish mono PCM at 24 kHz or, when requested, resample to 48 kHz. A retry uses the same generation settings. Record the model and generation inputs needed to repeat a take on the pinned runtime. CUDA and library differences can change the output across machines.

Advertise available speech modes and checkpoint revisions in public health. Enable structured requests only when the installed worker advertises support for the structured protocol. Unconfigured modes and character persistence return a clear API error. Worker requests use only existing server-generated job and attempt paths. Keep one isolated kill-on-close worker per take in Phase 1, release it before the next ComfyUI job and preserve model unload, cancellation and timeout behavior.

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
| AC-05 | Exercise missing and older worker capability responses, cancellation and existing-data upgrades against the fake. Rehearse the Windows worker update and check the existing private site after deployment. |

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

## Sources

- [Qwen3-TTS API documentation](https://github.com/QwenLM/Qwen3-TTS)
- [Pinned Qwen3 VoiceDesign checkpoint](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign/tree/5ecdb67327fd37bb2e042aab12ff7391903235d3)
- [Voice Batch release](https://github.com/vhco-pro/3d-assets-gen/releases/tag/v0.5.0-feat-voice-batch-wav.1)
