# Asset Studio

A small web app that queues batches of 3D asset jobs on a GPU PC running ComfyUI and hands back
game-ready GLB files. Type prompts (one per line), upload images or take photos, pick a Quality (Fast,
Standard, High or Ultra), watch the queue, preview each model in the browser or in your room, and download
or share one GLB, or download a zip of a selection with a `manifest.json`. On a phone it installs as an
app with bottom tabs and "asset ready" notifications.

Each job is one ComfyUI prompt: Z-Image Turbo makes the source image, then TRELLIS.2 makes the textured
mesh: Fast is 5k triangles with 1024 textures, Standard 10k with 2048, High 20k with 2048, and Ultra 30k
triangles with 4096 textures, more sampler steps and a finer remesh, about 10 minutes a job. The graphs mirror the image and TRELLIS.2 builders in
`scripts/generate_3d.py`, which stays in the repository as the reference.

The feature documents are [docs/internal/plans/asset-studio.md](docs/internal/plans/asset-studio.md) and,
for the phone app, [docs/internal/plans/asset-studio-mobile.md](docs/internal/plans/asset-studio-mobile.md).

## Install on Windows

### Option 1: Windows Installer (recommended)

1. Download `AssetStudio-<version>-Setup.exe` from the [GitHub Releases](https://github.com/vhco-pro/3d-assets-gen/releases) page and run it. No administrator rights, Docker, or Bun installation are needed.
2. Optionally keep **Start Asset Studio automatically when signing in** checked to register the self-healing background service (current user, 5-minute watchdog, no admin required).
3. Launch **Asset Studio** from the Start Menu or Desktop shortcut. On first run it creates `%LOCALAPPDATA%\AssetStudio\config.yaml` with a random access token, auto-detects ComfyUI Desktop's input/output folders if installed, and opens your browser already signed in.
4. Install and open [ComfyUI Desktop](https://www.comfy.org/download) (default `http://127.0.0.1:8188`). If ComfyUI is not running yet, Asset Studio still opens and shows a setup guide until ComfyUI responds.

To build the Windows installer locally on Windows (requires Bun and Inno Setup 6, e.g. `winget install -e --id JRSoftware.InnoSetup`):

```powershell
bun run build:windows
```

This writes `dist/asset-studio.exe`, `dist/AssetStudio-dev-Setup.exe`, and `dist/SHA256SUMS-windows.txt`.

### Option 2: Self-healing background service (`service.ps1`)

The bundled `scripts/windows/service.ps1` manages Asset Studio as a per-user Windows Scheduled Task (at sign-in + 5-minute watchdog, no admin needed) and can optionally keep `tailscale serve` and `cloudflared` running via `%LOCALAPPDATA%\AssetStudio\service.env` (see `.env.example`):

```powershell
.\scripts\windows\service.ps1 install   # register scheduled task + start now
.\scripts\windows\service.ps1 status    # show API health, ComfyUI state, tailnet/tunnel, task, logs
.\scripts\windows\service.ps1 restart   # stop and restart cleanly
.\scripts\windows\service.ps1 uninstall # remove scheduled task and stop background processes
```

### Option 3: Docker Compose

If you prefer running Asset Studio in Docker Desktop (loopback-only on `http://127.0.0.1:8790`, reaching host ComfyUI via `host.docker.internal:8188`):

```powershell
Copy-Item .env.example .env
Copy-Item config.example.yaml config.yaml
# Put a 43+ char random base64url token in config.yaml, and optionally set ASSET_STUDIO_IMAGE in .env
docker compose up -d --build
```

To expose Asset Studio through a Cloudflare Tunnel sidecar, set `CLOUDFLARE_TUNNEL_TOKEN` in `.env` and start with `docker compose --profile tunnel up -d`.

## On a phone

Open `https://win-main.tail6948f.ts.net` on a phone in the tailnet. Below 1024 pixels the page shows Create,
Queue and Library tabs, and an asset opens on its own page with View in your room (Scene Viewer on Android,
Quick Look on iPhone), Share GLB, Download, Remix and Delete.

- Android: in Chrome, open the menu and choose Install app (or Add to Home screen).
- iPhone: in Safari, tap Share, then Add to Home Screen. The installed app keeps its own sign-in, so sign
  in once inside it.

Turn on `Notify me when assets are ready` on the Queue screen (on a desktop, above the Library) to get a
notification when a job finishes, also with the app closed; every device that turned it on hears about
every finished job. On iPhone it works only in the installed app. The service worker caches nothing, so a
deploy shows on the next load.

## Develop

Needs Bun 1.4, Docker and python3 (python3 only for the golden check).

| Command | What it does |
| --- | --- |
| `bun run bootstrap` | Installs dependencies from `bun.lock` and the Playwright browsers |
| `bun run dev` | Starts the fake ComfyUI on port 8189 and the server on http://127.0.0.1:8790 with `dev/config.yaml`; ready when it prints `✓ Passed: ready at ...` (it waits for `/api/health` to report ComfyUI reachable) |
| `bun run seed` | Loads the fixture jobs (every state the page shows) into the dev data; `--profile empty` loads none, `--reset` removes only fixture jobs. Only runs against the fake ComfyUI |
| `bun run verify` | Type check, lint, shellcheck, unit, workflow and shell tests, golden check, page build, bundle budgets, image build and start check, memory check, dev readiness, docs check and the Playwright journeys |
| `bun run clean` | Deletes `.dev-data/` and the `.artifacts/` test output, nothing else |

Sign in to the dev stack with the token in `dev/config.yaml`. The server refuses that token unless
ComfyUI answers the fake's marker endpoint, so it can never serve a real ComfyUI.

`E2E_SKIP_WEBKIT=1 bun run verify` leaves the WebKit journeys out on a host without WebKit's libraries; the
report says so, and such a run is no WebKit evidence. CI never sets it.

The token-based Android emulator journey is run by hand (never by CI), on a host with KVM:

| Command | What it does |
| --- | --- |
| `scripts/phone/setup-emulator.sh` | Installs the Android SDK, the API 35 Play Store image and the `asset-studio` AVD under `~/.local/share/android-sdk`, Google Play Services for AR (checksum checked) and Chrome's command-line flag; idempotent; `--keep-running` leaves the emulator up |
| `bun scripts/phone/android-journey.ts --run 1` | With `PHONE_BASE_URL=http://localhost:8790` and `PHONE_TOKEN`, runs the whole journey against `bun run dev` through `adb reverse` |
| `bun scripts/phone/android-journey.ts --run 2` | With `PHONE_BASE_URL` set to the deployed app, runs the journey without submitting any job; steps that would submit one refuse to run unless the host is `localhost`. Step "ar load" also needs `PHONE_LOG_COMMAND`, a shell command that prints the app's log (for win-main, `ssh win-main docker logs --since 30m asset-studio-app-1`) |

Each run writes a transcript and screenshots to `.artifacts/phone/run-<n>/`. For a WorkOS deployment,
use a phone connected to Tailscale and sign in through the browser or installed app.

## Download and verify a batch from an agent

Set `ASSET_STUDIO_TOKEN` to an access token (or, on a WorkOS deployment, a dedicated API token configured via
`ASSET_STUDIO_API_TOKENS` or `api_tokens` in `config.yaml`) and give the client an existing destination
directory. Python 3.8 or newer is sufficient. Unauthenticated API calls return `401` with
`WWW-Authenticate: Bearer realm="Asset Studio"`.

```bash
python3 scripts/download-batch.py "$ASSET_STUDIO_URL" "$BATCH_ID" ./downloads
```

The client saves the completed GLB and source files in a new subdirectory, closes and rereads each file,
and sends their SHA-256 checksums. On success it prints JSON with the batch ID, directory, file count
and `deleteAt` timestamp. Keep the saved files when retrying a failed transfer.

Agents with their own download client can use the same authenticated API. Send
`Authorization: Bearer <token>` on every request and use JSON for the POST bodies.

| Request | Purpose |
| --- | --- |
| `POST /api/batches` | Submit prompts or images with a new UUID in `X-Batch-Id`. |
| `GET /api/jobs?batch=<id>` | Read progress. Start verification when no job is `pending` or `submitted` and at least one is `done`. The current deadline appears as `batchDeleteAt`. |
| `POST /api/batches/<id>/transfer` | Send `{}` to get the transfer `id` and the `files` array of `{name, url}` for successful outputs. |
| `GET <url>` | Save each file from the manifest and compute SHA-256 over the bytes reread from its final destination. |
| `POST /api/batches/<id>/receipt` | Send `{"id":"<transfer-id>","files":[{"name":"<filename>","sha256":"<hex>"}]}` with an entry for every downloaded file. A matching receipt returns `deleteAt`. An incomplete, mismatched or stale receipt returns `409` and creates no deadline. |
| `DELETE /api/batches/<id>/receipt` | Cancel scheduled cleanup before it starts. |

The default is seven days from a matching receipt. Starting a transfer or downloading files alone
leaves the deadline empty.

## Voice batches

In **Voice**, paste up to ten dialogue lines, one per row. Describe the delivery and generate one to four
takes per line. In **Voice** or **Batches** (**Queue** on phones), play the finished takes, choose one
for each line and select **Download WAV ZIP**. The ZIP contains numbered WAVs in script order and a
manifest with the selected takes. You can still download any finished WAV on its own.

| Endpoint | Use |
| --- | --- |
| `POST /api/batches` | Send `{"kind":"speech","lines":["First line","Second line"],"direction":"A quiet warning","takes":2}` with a new UUID in `X-Batch-Id`. |
| `GET /api/jobs?media=speech&batch=<id>` | Read progress and the one-based `speechLine` and `speechTake` for each job. |
| `POST /api/batches/<id>/voice-export` | Send `{"jobs":["<job-id>","<job-id>"]}` with one finished take per line to download the ZIP. |

Voice and model jobs share ComfyUI. See [the voice runtime setup](scripts/speech/README.md) to enable the node.

### Structured VoiceDesign API

On token-based deployments, send `Authorization: Bearer <token>` and the same `X-Batch-Id` used for
legacy batch replay. `GET /api/health` lists ready `speechModes` and verified pinned
`speechCheckpoints`. A true `structuredSpeech` indicates that the worker accepts the structured
protocol. The existing `text` or `lines` with `direction` still works.

```json
{
  "kind": "speech",
  "mode": "design",
  "lines": ["The lantern is lit.", "We can head back now."],
  "takes": 2,
  "language": "English",
  "voice_identity": {"timbre": "warm baritone"},
  "delivery_and_intonation": {"emotion": "relieved", "pace": "conversational"},
  "generation_tuning": {"seed": 314, "temperature": 0.9, "top_p": 1, "top_k": 50},
  "output": {"sample_rate": 48000}
}
```

Structured requests remove bracketed and parenthetical stage directions from the spoken line. Use
`direction` as a fallback if the identity and delivery groups are empty. Language defaults to English.
Use seed `-1` for a new random seed or pass an unsigned 32-bit seed to repeat the sequence of takes.
The sample rate is 24000 by default. Request 48000 for a 48 kHz mono PCM WAV.

Job responses include `mode`, `compiled_instruct`, `language`, `generation_tuning`, the resolved
`seed`, and `checkpoint_revision`. After collection, `sample_rate` and `duration_sec` describe the
saved file. If the structured worker is unavailable, the server refuses new structured requests
and holds queued structured jobs for that worker.

Agents can run the same `scripts/download-batch.py` command for voice batches. The transfer lists
finished takes under unique line and take filenames. A matching receipt returns
`{"verified":true,"deleteAt":null}` and keeps the WAVs available in Asset Studio.

## Deploy

The app runs as a container under Docker Desktop on `win-main`, next to ComfyUI, and is reached through
`tailscale serve` HTTPS. Releases come from CI: every push to `main` (or to a branch whose PR has the
`release:preview` label) that passes the checks gets a version, a signed and attested image in
`ghcr.io/vhco-pro/3d-assets-gen`, and a GitHub Release holding the image digest.

| Command | What it does |
| --- | --- |
| `scripts/deploy/deploy.sh <version>` | Verifies the release's signature and attestations, loads the image on `win-main`, refuses it before changing anything when it knows an older schema than the database there (use `rollback.sh` to go back), and brings the app up; `--rotate-token` makes a new access token |
| `scripts/deploy/rollback.sh` | Returns to the previous version, restoring the matching database backup when the schema changed |
| `scripts/deploy/check-image.sh <version>` | Checks a published image: anonymous pull, signature, attestations and a read-only start |
| `scripts/deploy/check-repo.sh` | Checks the repository's security settings, workflows and Renovate |
| `scripts/deploy/check-upgrade.sh <first> <second>` | Runs the upgrade, rollback and logon-recovery check on `win-main` with two released versions, keeping what it saw in `.artifacts/check-upgrade.log`; it leaves `<second>` deployed |

All scripts print `✓ Passed`, `✗ Failed`, `∅ Skipped` and `›` status lines, use no colour when
`NO_COLOR` is set or output is not a terminal, and accept `--ascii`.

The app keeps running while the owner is signed in on `win-main`; a scheduled task brings it back at each
logon. The access token lives only in `%LOCALAPPDATA%\AssetStudio\config.yaml` on `win-main`; read it
with `ssh win-main type AppData\Local\AssetStudio\config.yaml` and pass it on yourself.

### Sign in with WorkOS

Register the app's exact HTTPS callback in the WorkOS Dashboard. On Win-main it is
`https://win-main.tail6948f.ts.net/api/auth/workos/callback`. AuthKit uses the public-client PKCE
flow. The browser returns to the existing Tailscale Serve route after sign-in. Keep the port
bound to loopback and give each authorized user access to the app through Tailscale.

On Win-main, store these settings in `%LOCALAPPDATA%\AssetStudio\workos.env` under the owner's
account. Use the actual WorkOS client ID, a randomly generated 32-byte base64url secret distinct
from the legacy access token, and the comma-separated list of allowed email addresses.

```dotenv
WORKOS_CLIENT_ID=client_example
WORKOS_REDIRECT_URI=https://win-main.tail6948f.ts.net/api/auth/workos/callback
WORKOS_SESSION_SECRET=REPLACE_WITH_RANDOM_BASE64URL_SECRET
WORKOS_ALLOWED_EMAILS=owner@example.com,friend@example.com
```

Deploy a WorkOS-capable release. Compose passes the file to the server and the app shows
**Sign in with WorkOS**. The server requires a verified email on the allowlist. It rejects access
tokens and sessions issued through token sign-in. The legacy token still seeds existing push
notification keys and supports rollback to a token-only release. Keep both secrets in the
owner's local deployment files. Changing the WorkOS allowlist invalidates current app sessions.

## Security analysis

What each language in the repository is checked with:

| Language | Analysis |
| --- | --- |
| JavaScript and TypeScript | CodeQL (`codeql.yml`, category `/language:js-ts`) |
| Python | CodeQL, in the same `/language:js-ts` analysis (`scripts/generate_3d.py`, the golden dump helper) |
| GitHub Actions | CodeQL (`/language:actions`) and actionlint in `bun run verify` |
| Bash | shellcheck in `bun run verify`; a linter, not a security analyzer |
| PowerShell | None yet; adopting PSScriptAnalyzer through `vhco-pro/pwsh-ci-action` is tracked in [#3](https://github.com/vhco-pro/3d-assets-gen/issues/3) |

## Owner checklist

These steps happen outside the repository and complete access for the friend:

- [ ] Share the `win-main` node with the friend's tailnet (Tailscale admin console, Machines, Share).
- [ ] Limit `autogroup:shared` to port 443 on `win-main` in the tailnet ACL, so the share reaches only
      the app.
- [ ] Add `3d-assets-gen` to the `vhco-renovate` GitHub App installation (organisation settings, GitHub
      Apps, Configure), so dependency updates start.
- [ ] Send the friend the HTTPS URL once their verified email is on the WorkOS allowlist.
