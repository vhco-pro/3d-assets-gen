---
status: draft
status_description: "The owner selected seven days after automatic verification of the files saved on the recipient’s device."
issue: null
goal: "Let an Asset Studio user save a generation batch and schedule cleanup only after the app verifies all the saved files against server checksums."
covers:
  - app/server/
  - app/web/
  - app/e2e/
  - package.json
  - bun.lock
---

# Batch downloads and retention

## Context

### Owner summary

Asset Studio already groups generations into batches in the Queue. The Library exports selected finished assets as a ZIP. Add a verified save that reads the files back from a user-selected folder and checks their SHA-256 checksums. When every file matches, start a seven-day timer automatically. The Queue shows the deletion date and lets the user cancel cleanup. Existing batches can use the same flow.

ComfyUI reconnects after outages and the tracker retries lost jobs and some submission errors. A failed generation can be retried from the Queue. This draft keeps those rules and makes failed jobs visible before the user saves the batch.

Batch submission and queue grouping are in `app/server/batches.ts` (`createBatch`) and `app/web/App.tsx` (`BatchGroup`). ZIP limits and selection are in `app/server/export.ts`. Manual deletion and tracker cleanup are in `app/server/assets.ts` (`deleteJob`) and `app/server/tracker.ts` (`sweep`).

## Scope

- Add batch downloads and automatic receipt verification to the existing Queue groups for prompt and image batches.
- Use the existing authenticated app session for batch actions. Changes to sign-in and who can access a batch are outside this feature.
- Keep unverified batches downloadable indefinitely, including batches created before the upgrade.

## Design

- Show completed, failed and cancelled counts in the Queue. A settled batch with at least one successful output can be saved. Any failed or cancelled jobs are listed so the user can retry them before saving.
- **Save batch and verify** opens the browser's folder picker. In a new subfolder, the browser saves every successful model and source image from the batch. It closes each file, reopens it from disk, streams it through SHA-256 and automatically reports the resulting checksums. The server validates the authenticated receipt against its manifest for that exact batch revision. The browser performs the readback from the recipient’s filesystem. A stale revision, incomplete report, checksum mismatch, interrupted save or a cancelled picker leaves the batch unscheduled. Download links alone leave the batch unscheduled.
- Offer a standard ZIP download alongside verified save. Browsers without folder access offer the ZIP download alone. Split exports at the existing ZIP limits and offer individual files when one asset exceeds the limit. Ordinary downloads do not claim verification.
- Persist the verification time and deletion deadline in SQLite. An identical receipt replay within ten minutes returns the same deadline. A later replay leaves the deadline in place. Cancelling invalidates old receipts and allows a new verified save to schedule cleanup again. Require cancellation before retrying or manually deleting an item from a scheduled batch.
- At startup and during the periodic sweep, claim due batches even when ComfyUI is offline. Close new downloads for a claimed batch and let ongoing streams finish. Remove batch-owned models, images, uploads and ComfyUI leftovers. Keep enough state to resume cleanup after an error, and retain the retired batch ID so replaying a submission cannot regenerate it.
- Use seven days from verification by default. Allow an operator to override the period in server configuration for future verifications. Keep existing deadlines when configuration changes.

| Label | Meaning |
| --- | --- |
| Save batch and verify | Choose a destination, save the successful files, and verify them automatically. |
| Download batch | Download the batch with the browser's normal download flow. |
| Cancel scheduled deletion | Clear the deadline and keep the batch available. |

## Acceptance Criteria

- [ ] AC-01: An authenticated user can save the successful files from an existing or new batch and see how many jobs failed or were cancelled.
- [ ] AC-02: Only a complete, matching report from a verified save schedules cleanup. The browser checks the files after saving them, and no separate confirmation is required. The deadline is stable across reloads and the user can cancel it.
- [ ] AC-03: Cleanup removes an expired batch's files and active job records even after a restart or transient file error. Unverified, cancelled and unrelated batches remain available. A replay of the original request cannot recreate the expired batch.
- [ ] AC-04: The existing job retry and individual download actions remain usable for batches without scheduled deletion.

## Test Plan

| Criterion | Proof |
| --- | --- |
| AC-01 | Upgrade an on-disk database with existing outputs. Save a mixed-result batch and verify its generated model and source files. Download ZIPs using the fallback and cross the ZIP size limit. |
| AC-02 | Exercise the browser save flow with a filesystem handle fixture and the real app API. Save once through the real Chromium folder picker into a temporary directory. In the fixture make the readback return corrupted data and verify no deadline. Verify that an ordinary ZIP download also leaves the deadline empty. Use the API to test missing files, bad checksums, outdated results, sign-in requirements and replay after cancellation. Verify the default deadline is exactly seven days after verification and reload shows it. |
| AC-03 | Use a fake clock and reopen SQLite. Sweep before and after the deadline with ComfyUI offline, inject a file deletion failure and verify the next sweep finishes. Verify open ZIP and signed GLB downloads can finish and new requests for each are refused after the claim. Check other batches and replay the original submission. |
| AC-04 | Run the existing tracker and export tests, and exercise a failed job's Retry and an individual download from the Queue and Library. |

After the focused tests, run `bun run verify` and rebuild the release Docker image using the Dockerfile and build arguments from the image release job in `.github/workflows/ci.yml`. Exercise the upgrade using disposable data.

## Tasks

- [ ] T1 `app/server/export.test.ts` - Add failing cases for verified receipt and batch exports (AC-01, AC-02).
- [ ] T2 `app/server/` - Implement batch manifests, ZIP fallback and SHA-256 receipt validation (AC-01, AC-02).
- [ ] T3 `app/server/store.test.ts` and `app/server/tracker.test.ts` - Add failing cleanup, retry and restart cases (AC-03, AC-04).
- [ ] T4 `app/server/` - Add persisted deadlines and restart-safe cleanup, then pass the server cases (AC-02, AC-03, AC-04).
- [ ] T5 `app/e2e/batch-delivery.spec.ts` - Exercise verified save, corrupted readback and normal download (AC-01, AC-02).
- [ ] T6 `app/web/` - Add the batch download and verified save actions and verify the journey in the built app (AC-01, AC-02, AC-04).

## Open Questions

None. The owner selected seven days after automatic checksum verification.

## Review Log

| Date | Review | Kind | Commit | Model | Isolation | Outcome |
| --- | --- | --- | --- | --- | --- | --- |

## Sources

- [Chrome File System Access API](https://developer.chrome.com/docs/capabilities/web-apis/file-system-access/) documents saving to a user-selected folder and the required user gesture.
- [MDN FileSystemFileHandle.getFile](https://developer.mozilla.org/en-US/docs/Web/API/FileSystemFileHandle/getFile) documents reading the saved file back from disk.
