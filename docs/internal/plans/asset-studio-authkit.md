---
status: in-progress
status_description: "WorkOS sign-in is implemented locally. The Win-main cutover requires a registered callback, a signed image and live verification."
issue: null
branch: feat/asset-studio-authkit-live
goal: "The two approved accounts sign in to Asset Studio on Win-main through WorkOS and Tailscale."
covers:
  - README.md
  - app/server/config.ts
  - app/server/http.ts
  - app/server/main.ts
  - app/server/workos.ts
  - app/web/App.tsx
  - app/web/api.ts
  - scripts/deploy/compose.yaml
  - scripts/deploy/deploy.sh
  - .github/workflows/ci.yml
---

# Asset Studio WorkOS sign-in

## Context

### Owner summary

Asset Studio on Win-main currently requires an access token. The owner asked for two email
accounts to sign in through WorkOS while keeping the existing private Tailscale HTTPS route.
The accounts and WorkOS settings belong to Win-main's local deployment configuration.
The compatible preview uses the live voice-and-batch release as its base so it can read schema 4.

## Scope

Add WorkOS AuthKit as an exclusive login method when configured. Keep token sign-in available
for existing development and token-only deployments. Preserve access to jobs and assets
through the existing app session and keep the Scene Viewer signed links time-limited.

## Design

`app/server/workos.ts` starts the AuthKit authorization code flow with PKCE and browser-bound state.
The server issues an app session only when WorkOS returns a verified email on the configured
allowlist. `app/server/http.ts` disables the token form and bearer authentication in WorkOS mode.
Its session key is distinct from the legacy token, so old sessions expire at cutover. The
session key depends on the allowlist, so an allowlist edit invalidates existing sessions.

`scripts/deploy/compose.yaml` reads the optional Win-main environment file and publishes the
container on Windows loopback. The existing Tailscale Serve route terminates HTTPS. The browser
returns to that route at the callback registered with WorkOS. The normal CI workflow builds,
scans, signs and attests the image for the Win-main deployment script.

## Acceptance Criteria

- [ ] AC-01: Each permitted verified email can open the studio through WorkOS, and other identities cannot get a studio session.
- [x] AC-02: WorkOS mode rejects the legacy access token and old sessions, and token-only installations continue to work.
      Evidence: `bun test app/server/workos.test.ts app/server/auth.test.ts app/server/config.test.ts app/server/arlink.test.ts`
      at `fbff7ea` passed 16 tests, including rejection of a model signature made with the legacy token.
- [ ] AC-03: Win-main runs the signed WorkOS-capable image and serves Asset Studio over Tailscale HTTPS only.

## Test Plan

| Criterion | Proof |
| --- | --- |
| AC-01 | `bun test app/server/workos.test.ts` exercises both allowlisted fixture accounts, an unverified address, another address and invalid state. Check the real callback with each available approved account on Win-main. |
| AC-02 | `bun test app/server/workos.test.ts app/server/auth.test.ts app/server/config.test.ts` covers the session and token routes and refuses partial WorkOS configuration. |
| AC-03 | Verify the deployed release commit at `/api/health`, check the Win-main Serve and Funnel status and Docker port binding, and confirm the sign-in page and callback from the tailnet. |

## Tasks

- [x] T1 `app/server/workos.test.ts` - exercise the allowlist, rejected identities and legacy credential behavior (AC-01, AC-02)
      Evidence: The HTTP test first failed because the server did not advertise WorkOS mode. It passed at `fbff7ea`.
- [x] T2 `app/server/workos.ts` - implement the AuthKit flow and connect it to the app session and sign-in screen (AC-01, AC-02)
      Evidence: Chromium and Firefox completed the local cross-site callback and returned to the library with a valid
      session at `6c65b13`. Both showed the error state for an unapproved fixture account. The provider was simulated.
- [ ] T3 `scripts/deploy/compose.yaml` - load Win-main's private WorkOS settings and verify the signed image and tailnet route (AC-03)

## Open Questions

None.

## Review Log

No implementation review recorded.

## Sources

[AuthKit authorization URL](https://workos.com/docs/reference/authkit/authentication/get-authorization-url) documents
the registered callback and PKCE parameters. [AuthKit code exchange](https://workos.com/docs/reference/authkit/authentication/code)
documents the server-side exchange.
