# Maintenance: compare post-rollback job digest against pre-rollback state

## Definition

Outcome: Fix [vhco-pro/3d-assets-gen#9](https://github.com/vhco-pro/3d-assets-gen/issues/9) so `scripts/deploy/check-upgrade.sh` verifies rollback job preservation against the state captured immediately before rollback (`s3`) rather than the state after the first deploy (`s1`), and cover the regression in `scripts/deploy/tests/check-upgrade.bats`.
Preserved contract: The upgrade, rerun, rollback and logon-recovery verification script checks that each step preserves job rows and configuration without changing deployment or rollback policy.
Task base: `270adda178b25cd6cf706dbd7fe5f5d5777a7337`
Affected paths: `scripts/deploy/check-upgrade.sh`, `scripts/deploy/tests/check-upgrade.bats`
Verification inputs: `scripts/deploy/check-upgrade.sh`, `scripts/deploy/tests/check-upgrade.bats`, `scripts/deploy/lib/report.sh`, `scripts/deploy/lib/tools.sh`, `scripts/deploy/lib/common.sh`, `package.json`
Proposed change: Compare `$(field "$s4" jobs)` with `$(field "$s3" jobs)` on line 65 of `scripts/deploy/check-upgrade.sh`, and add bats tests covering jobs added between the first deploy and rollback as well as rollback data loss.
Required checks: `bunx bats scripts/deploy/tests/check-upgrade.bats` (all tests pass) and `shellcheck -x scripts/deploy/check-upgrade.sh` (exit 0).

## Evidence

- Failing regression before the fix (base `270adda178b25cd6cf706dbd7fe5f5d5777a7337` + new tests in `scripts/deploy/tests/check-upgrade.bats`):
  - `bunx bats scripts/deploy/tests/check-upgrade.bats`: 7 tests, 1 failure (`jobs submitted before the rollback still pass the rollback check`, exit 1 because `s4` jobs were compared with `s1` jobs).
- Passing checks after the fix in `scripts/deploy/check-upgrade.sh`:
  - `bunx bats scripts/deploy/tests/check-upgrade.bats`: 7/7 passed (exit 0).
  - `shellcheck -x scripts/deploy/check-upgrade.sh`: passed (exit 0).
  - Full `bunx bats scripts/deploy/tests`: 39/40 passed; the single failure is unrelated (`verify.bats` fails on this host because `/Users/michielvh/.cache/asset-studio/tools/actionlint-v1.7.12/actionlint` cannot be executed).

## Reviews

### R-1

Target: `b846d53dff07e40969f9a214d4364a175e644bac`
Model: unknown
Isolation: procedural

```text
NO FINDINGS
```

## State

locally complete: required checks (`bunx bats scripts/deploy/tests/check-upgrade.bats` and `shellcheck -x scripts/deploy/check-upgrade.sh`) passed and independent maintenance review R-1 returned no findings for `b846d53dff07e40969f9a214d4364a175e644bac`. Stopped at the publication boundary (no push or PR without explicit publication request).
