# V4.5 Data Consolidation Release — Local Validation

## Scope and baseline

- Dedicated worktree: `release/v4-5-data-consolidation`.
- Base commit: `1293e88e2a38d71d7aeb561865a1769279ceedf1` (`fix(deploy): preserve verified NAS backup path`), selected from the V4.5 release line. This local baseline is isolated from `feature/garmin-data-consolidation` and V4.6; it contains migrations 0034–0038 only.
- No push, NAS deployment, production migration, real Garmin API call, or Cloud change was performed.
- Changes are restricted to missing/partial run-distance presentation, PostgreSQL writer TLS verification and CA distribution, plus their regression/integration harnesses.

## Changes

- Analytics now distinguish verified zero distance from unknown coverage and incomplete distance measurements. Incomplete period totals and comparisons are withheld; calendar days distinguish no verified run from unknown activity coverage.
- PostgreSQL writer, repair dry-run, and bootstrap use `sslmode=verify-full` with an explicit CA or the Requests trust bundle. Insecure libpq modes are rejected. The self-hosted test Compose publishes only the public PostgreSQL certificate through a dedicated read-only CA volume; the private server key is not mounted into writer/bootstrap.
- A real ephemeral stack harness exercises the production writer code against a synthetic Garmin HTTPS API, PostgreSQL, Auth, PostgREST 16.6, gateway, and frontend. TLS fixtures cover trusted, untrusted, expired and hostname-mismatched certificates.
- Added regression coverage for known/unknown/partial run distance and TLS connection configuration.

## Validation performed on this exact release worktree

- Analytics/data/planning tests: 63 passed.
- Training Load: 5 passed.
- TypeScript/Vite production build: passed.
- Python unittest suite: 64 passed; `py_compile` passed.
- PostgreSQL SQL contract/reliability tests on disposable PostgreSQL: 17 passed.
- Planning schema/RPC contract tests on disposable PostgreSQL: 14 passed.
- Browser suite desktop/mobile: 61 passed, 5 pre-existing skips.
- Ephemeral Compose data chain: passed; writer HTTPS stub inserted one activity and three synthetic metric days; repeat sync remained idempotent; Auth, PostgREST RPC, anonymous denial, HTTP dashboard and authenticated Playwright integration passed.
- TLS staging: valid CA/hostname accepted; untrusted CA, expired certificates and hostname mismatch rejected for PostgreSQL and Garmin HTTPS client paths.
- Disposable migration/backup-restore staging suite: 1 passed.
- Backup procedure tests in Linux Docker: 16 passed, 1 skipped.
- `sh -n` and `git diff --check`: passed.

All database writes above used disposable local containers and synthetic data. No Garmin personal key or personal activity data was used in the test chain.

## NAS compatibility gate — pending owner-run read-only inspection

The initial inventory script omitted `/etc/cron.d`, causing its empty schedule section. A subsequent unprivileged read-only SSH probe found two configured entries there: writer at 02:30 and backup at 05:30. This proves configuration only; it does not prove that the cron daemon is active or either job has succeeded. Job status/logs and Docker/TLS state are protected from the ordinary SSH account.

The corrected read-only script is now at `~/.gch-v43-deploy/nas-v45-readonly-inventory-rc2.sh`, mode 0600, byte-for-byte verified against the local file (SHA-256 `f3055c5b9f887e66450ae571b303c18efac2635d03dffc4fb25b68d497d6e9e0`), with remote `sh -n` passed. It includes all Compose profiles (including temporary writer configuration), scans `/etc/cron.d`, checks cron daemon PID evidence and emits only sanitized last writer/backup status. It reports Compose/container/image identity, writer TLS endpoint parameters (without username/password/DSN), server certificate metadata and SAN, key permissions, cron/lock, resources, protected service health, and read-only database inventory/ACL status. It starts no container and writes no production file/database state.

The required command is:

```powershell
ssh -t -o StrictHostKeyChecking=yes slave@192.168.0.27 'sudo sh "$HOME/.gch-v43-deploy/nas-v45-ops-evidence.sh"'
```

The operator script is installed mode 0600 with local/remote SHA-256 `15041607ef6fca4798161d247d2aee29afb40123710b7f788ab86d99462780a5`; remote POSIX syntax passed. It reads the protected last sync/backup status and already-sanitized job logs, database activity/metric dates and coverage in a read-only transaction, latest backup checksum/TOC, cron definition and daemon evidence. It performs one no-Garmin, SELECT-only connection probe through the temporary Compose `writer` service while holding the shared lock; the probe forces `verify-full`, confirms `pg_stat_ssl`, mounts only a public server certificate read-only when needed, and prints categorized errors without DSN/credentials. The public certificate is copied to the private operator staging directory under a hash-derived name; the key is never copied. The script’s overall exit is nonzero if the recorded latest sync/backup or a critical check fails, while retaining the sanitized evidence report.

Known NAS evidence before this probe: the last recorded sync was `2026-12-04T11:00:39Z`, failed with exit 1. Its cause and any later successes are **not established** until the protected log/status output is reviewed. Cron entries are present (02:30 writer, 05:30 backup), but scheduler execution and last successes remain unverified. Until the command output is reviewed, the actual writer TLS config, verify-full handshake, latest sync success, live backup status, and exact rollback image references remain **unverified**. Do not deploy or replace NAS certificates based solely on the local synthetic setup.

## Release decision

**Local V4.5 consolidation code: validated. NAS release: not yet ready for authorization.** The blocking evidence is the owner-run, sudo read-only NAS inventory above. No deploy command is prepared because the production runtime and TLS identity must first be reconciled with the candidate.
