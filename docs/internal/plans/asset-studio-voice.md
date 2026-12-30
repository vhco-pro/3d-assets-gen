---
status: draft
status_description: "Voice interface scope for review. The VoiceDesign audition passed on Fedora CPU. The Windows worker and mixed queue still need proof."
issue: null
goal: "The signed-in player can type dialogue and describe its delivery in Asset Studio, then compare and download several WAV takes."
covers:
  - app/server/
  - app/web/
  - app/fake-comfy/
  - app/e2e/
  - scripts/speech/
  - scripts/deploy/
  - README.md
---

# Asset Studio voice dialogue

## Context

### Owner summary

Add a Voice screen to the existing private Asset Studio. The player writes a line in **What should it say?** and describes the voice and delivery in **What should it sound like?** The app queues several takes. The player can listen to each and download the one they want for the game.

The approved local example used Qwen3-TTS 1.7B VoiceDesign, seed 314. Fedora produced a dry mono WAV at 24 kHz. A second seed yielded a different reading of the same words. Windows GPU timing and queue recovery still need a rehearsal. Repeatable character identity across different lines needs its own feature and listening test.

### Background

The existing tracker submits and reconciles ComfyUI prompts. Its graph and collector currently expect a GLB and thumbnail (`app/server/tracker.ts:275`, `app/server/tracker.ts:369`). The existing phone and desktop UI sign in through the same gate (`app/web/App.tsx:61`). A voice-only tool outside the studio would make the friend manage a second service and queue.

The source branch started at `fd0a639`. A read-only Docker inventory on the deployment host showed the running image tagged `0.3.0`. The rehearsal needs to cover that deployed baseline as well as schema 2 test data.

## Scope

- One line at a time with an English spoken line, a free-text description and one to four takes.
- Persist speech takes in the existing tracker. Play and download dry WAV files after sign-in.
- Use the exact VoiceDesign checkpoint from the audition in an isolated offline runtime. Send speech and 3D work through the same ComfyUI queue.
- Voice libraries, cloning, batch script import, automatic voice matching and video sync are deferred.

## Design

The Voice form uses the studio's existing controls and responsive layout. Label the spoken text and direction separately. Require both, preserve the submitted wording, and default to two takes. Show an unavailable message when the speech node or its configured runtime is absent. Existing navigation, creation and asset previews remain usable.

Use schema 3 with additive media and speech settings columns. Existing rows default to model and their batch hashes stay unchanged. Speech uses the existing submission, reconciliation, cancel, retry and collection lifecycle. Keep a separate speech admission limit. Existing model job lists, estimates, notifications and exports must filter out speech. Store exact directions, model revision and a separate seed for each take. Scope idempotency to the request payload and return the same jobs on replay.

The thin ComfyUI node accepts only server-generated job and attempt IDs. Use the existing asset folder and attempt naming. The node unloads ComfyUI's models before starting the isolated worker. Windows owns the worker and any children in a kill-on-close Job Object before allowing inference. Cancellation, timeout and server exit must release the worker before another queued job can use the GPU. Keep text, direction, seed and checkpoint revision in the private job file. Advertise the node and probe for the prepared runtime separately. The worker emits mono PCM WAV and generic errors. Model files, dialogue and access tokens stay outside Git and logs.

Save and collect the WAV through a staged folder, then move it into the final job folder before marking a take complete. Retry and startup reconciliation keep completed artifacts and remove leftover staging. Serve audio through the existing authentication gate with byte ranges for seeking. When deploying a signed preview, preserve the current private access and database backup. Before any schema rollback, capture a backup of the current schema so recently added jobs can be recovered.

## Acceptance Criteria

- [ ] AC-01: A signed-in user can enter dialogue and direction on desktop or phone, queue takes, and play and download the resulting WAV files.
- [ ] AC-02: Batch replay, cancellation, retry and restart produce the correct speech job state without duplicate results. Unsigned requests cannot fetch dialogue or audio.
- [ ] AC-03: Schema upgrade, existing model jobs and model API behavior pass against data from the currently deployed version. A missing speech runtime leaves the model workflow available.
- [ ] AC-04: The Windows GPU produces a reviewable take. A mixed queue and worker cancellation show that speech releases the GPU before the next 3D prompt.
- [ ] AC-05: The signed version is live on the existing private Asset Studio endpoint and passes an authenticated Voice journey.

## Test Plan

| Criterion | Check |
| --- | --- |
| AC-01 | Playwright in the desktop and phone layouts against fake ComfyUI. Fill both fields, play and download, verify a mono WAV. |
| AC-02 | Server and tracker tests for replay, cancellation, restart, retry, authentication and WAV byte ranges. |
| AC-03 | Schema and API regression tests, then upgrade and rollback using disposable data at the deployed version. Verify backup availability before rollback and run the existing 3D graph and browser checks. |
| AC-04 | Measure a real VoiceDesign take and a 3D job in the shared queue. Verify cancellation, failure, timeout and parent termination release the worker in the Windows rehearsal. |
| AC-05 | Deploy the signed preview through the repository deployment script. Check live health, the signed-in Voice form and one generated WAV through the private route. |

## Tasks

- [ ] T1 Prove the isolated worker, pinned model and Windows queue lifecycle with synthetic dialogue (AC-04).
- [ ] T2 Add storage, jobs, API and fake provider coverage (AC-02, AC-03).
- [ ] T3 Add the Voice form, player and download workflow (AC-01).
- [ ] T4 Verify the upgrade and deploy the signed preview on the existing private route (AC-03, AC-05).

## Open Questions

None. The owner approved this first version and the isolated Windows GPU rehearsal in session.

## Review Log

None.

## Sources

- [Pinned Qwen VoiceDesign checkpoint](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign/tree/5ecdb67327fd37bb2e042aab12ff7391903235d3) lists the 4.52 GB Apache-2.0 model used for the audition.
- [Qwen TTS 0.1.1](https://pypi.org/project/qwen-tts/0.1.1/) describes VoiceDesign's instruction control and Qwen Base's separate reference-voice path.
