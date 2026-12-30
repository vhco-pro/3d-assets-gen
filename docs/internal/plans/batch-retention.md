---
status: draft
status_description: "The owner selected seven days after explicit confirmation and requested implementation."
issue: null
goal: "Let an Asset Studio user download a generation batch and schedule cleanup only after confirming they have the files."
covers:
  - app/server/
  - app/web/
  - app/e2e/
---

# Batch downloads and retention

## Context

### Owner summary

Asset Studio already groups generations into batches in the Queue. The Library exports selected finished assets as a ZIP. A user who has saved a whole batch still has to delete its server copies job by job. Give the user a batch download and an explicit **I have the files** action, then show the deletion date seven days later and allow them to cancel it. Existing batches can use the same flow.

ComfyUI reconnects after outages and the tracker retries lost jobs and some submission errors. A failed generation can be retried from the Queue. This draft keeps those rules and makes failed jobs visible before the user confirms receipt.

Batch submission and queue grouping are in `app/server/batches.ts` (`createBatch`) and `app/web/App.tsx` (`BatchGroup`). ZIP limits and selection are in `app/server/export.ts`. Manual deletion and tracker cleanup are in `app/server/assets.ts` (`deleteJob`) and `app/server/tracker.ts` (`sweep`).

## Scope

- Add batch downloads and receipt confirmation to the existing Queue groups for prompt and image batches.
- Use the existing authenticated app session for batch actions. Changes to sign-in and who can access a batch are outside this feature.
- Keep unconfirmed batches downloadable indefinitely, including batches created before the upgrade.

## Design

- Show the completed, failed and cancelled job counts alongside **Download batch**. Offer confirmation when all jobs have settled and at least one asset is ready. For a partially successful batch, show which jobs failed or were cancelled and ask the user to confirm that they want to keep the successful results only. The existing per-job Retry stays available before confirmation.
- Export all successful assets in the batch using the existing ZIP format and manifest. If the batch exceeds the current ZIP limit, let the user download numbered ZIPs within that limit. If a single asset cannot fit, keep its existing individual download available and list it alongside the ZIPs.
- On **I have the files**, persist the confirmation and the exact expiry timestamp in SQLite. Bind confirmation to the batch revision shown to the user. Changes to job membership, state or attempt invalidate an earlier revision. If the user downloaded the batch from the Queue, use the revision of that download. Users who saved individual files can confirm receipt against the current revision. A repeated request returns the existing deadline. A download alone starts no timer. Show the deadline in local time and offer **Cancel scheduled deletion** until cleanup claims the batch. Cancellation invalidates earlier confirmations so a delayed replay cannot schedule deletion again. Require cancellation before retrying or manually deleting an item from a scheduled batch.
- At startup and during the periodic sweep, claim due batches even when ComfyUI is offline. Close new downloads for a claimed batch and let already-open downloads finish. Remove only files owned by that batch, including generated models, source images, previews, uploads and ComfyUI leftovers. Record enough state to resume cleanup after a crash or file error, and retain the retired batch ID so replaying the original submission cannot generate it again.
- Use seven days by default. Allow an operator to override the retention period in the server configuration. Changes apply when the next batch is confirmed. Existing deadlines keep their original timestamps.

| Label | Meaning |
| --- | --- |
| Download batch | Download every successful output in this generation batch. |
| I have the files | Confirm that the files are saved elsewhere and schedule deletion of the server copies. |
| Cancel scheduled deletion | Clear the deadline and keep the batch available. |

## Acceptance Criteria

- [ ] AC-01: An authenticated user can download all successful results from an existing or new batch, with counts for failed and cancelled jobs.
- [ ] AC-02: Only explicit confirmation schedules cleanup. Confirmation shows a stable deadline across reloads, handles partial success explicitly and lets the user cancel before cleanup starts.
- [ ] AC-03: Cleanup removes the expired batch's files and active job records even after a restart or transient file error. Unconfirmed, cancelled and unrelated batches remain available. A replay of the original request cannot recreate the expired batch.
- [ ] AC-04: The existing job retry and individual download actions remain usable for batches without scheduled deletion.

## Test Plan

| Criterion | Proof |
| --- | --- |
| AC-01 | Upgrade a copy of the previous release's representative database and files. Download a mixed-result batch from the Queue on mobile and desktop. Inspect ZIP manifests and file contents, and exercise an export that crosses the ZIP limit. |
| AC-02 | Exercise authenticated API requests and the browser confirmation and cancellation flow. Verify unauthenticated requests are refused, an unfinished job blocks confirmation, download leaves expiry empty, a retry completing after download invalidates receipt, the default deadline is exactly seven days after confirmation, and reload shows it. Replay a confirmation before and after cancelling the deadline. |
| AC-03 | Use a fake clock and reopen the same on-disk database. Sweep before and after the deadline with ComfyUI offline, inject a file deletion failure, verify the next sweep finishes, verify open ZIP and signed GLB downloads can finish and new requests for each are refused after the claim and check that other batches and their files remain available. Replay the original batch submission. |
| AC-04 | Run the existing tracker and export tests, and exercise a failed job's Retry and an individual download from the Queue and Library. |

After the focused tests, run `bun run verify` and rebuild the release Docker image using the same Dockerfile and build arguments as the image release job in `.github/workflows/ci.yml`. Exercise the upgrade using disposable data.

## Tasks

- [ ] T1 `app/server/export.test.ts` - Add failing cases for mixed-result batch export and export size limits (AC-01).
- [ ] T2 `app/server/export.ts` - Implement batch downloads and make the export cases pass (AC-01).
- [ ] T3 `app/server/store.test.ts`, `app/server/tracker.test.ts` and `app/server/api.test.ts` - Add failing cases for expiry persistence, cancel, replay and restart-safe cleanup (AC-02, AC-03, AC-04).
- [ ] T4 `app/server/` - Add persisted deadlines, authenticated batch actions and cleanup, then pass the server cases (AC-02, AC-03, AC-04).
- [ ] T5 `app/e2e/queue.spec.ts` - Write a failing Queue journey for download, receipt and cancellation (AC-01, AC-02, AC-04).
- [ ] T6 `app/web/App.tsx` and `app/web/api.ts` - Add the batch actions and verify the journey in the built app (AC-01, AC-02, AC-04).

## Open Questions

None. The owner selected seven days after explicit receipt confirmation.

## Review Log

| Date | Review | Kind | Commit | Model | Isolation | Outcome |
| --- | --- | --- | --- | --- | --- | --- |
