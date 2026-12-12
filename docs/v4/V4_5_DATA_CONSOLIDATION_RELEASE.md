# V4.5 Data Consolidation Release — Local Validation

## Scope and baseline

- Dedicated worktree: `release/v4-5-data-consolidation`.
- Base commit: `1293e88e2a38d71d7aeb561865a1769279ceedf1` (`fix(deploy): preserve verified NAS backup path`), selected from the V4.5 release line. This local baseline is isolated from `feature/garmin-data-consolidation` and V4.6; it contains migrations 0034–0038 only.
- No push, NAS deployment, production migration, real Garmin API call, or Cloud change was performed.
- Changes include the approved missing/partial data presentation fixes, writer TLS/CA handling, safer Compose startup diagnostics, and one gated frontend/writer release procedure with regression coverage. No schema or migration change is included.

## Changes

- Analytics now distinguish verified zero distance from unknown coverage and incomplete distance measurements. Incomplete period totals and comparisons are withheld; calendar days distinguish no verified run from unknown activity coverage.
- PostgreSQL writer, repair dry-run, and bootstrap use `sslmode=verify-full` with an explicit CA or the Requests trust bundle. Insecure libpq modes are rejected. The self-hosted test Compose publishes only the public PostgreSQL certificate through a dedicated read-only CA volume; the private server key is not mounted into writer/bootstrap.
- A real ephemeral stack harness exercises the production writer code against a synthetic Garmin HTTPS API, PostgreSQL, Auth, PostgREST 16.6, gateway, and frontend. TLS fixtures cover trusted, untrusted, expired and hostname-mismatched certificates.
- Added regression coverage for known/unknown/partial run distance and TLS connection configuration.

## Validation performed on this exact release worktree

- Analytics/data/planning tests: 63 passed.
- Training Load: 5 passed.
- TypeScript/Vite production build: passed.
- Python unittest suite: 70 passed; `py_compile` passed.
- PostgreSQL SQL contract/reliability tests on disposable PostgreSQL: 17 passed.
- Planning schema/RPC contract tests on disposable PostgreSQL: 14 passed.
- Browser suite desktop/mobile: 61 passed, 5 pre-existing skips.
- Ephemeral Compose data chain: passed; writer HTTPS stub inserted one activity and three synthetic metric days; repeat sync remained idempotent; Auth, PostgREST RPC, anonymous denial, HTTP dashboard and authenticated Playwright integration passed.
- TLS staging: valid CA/hostname accepted; untrusted CA, expired certificates and hostname mismatch rejected for PostgreSQL and Garmin HTTPS client paths.
- Disposable migration/backup-restore staging suite: 1 passed.
- Backup procedure tests in Linux Docker: 16 passed, 1 skipped.
- Release runner/admin/evidence scripts: POSIX `sh -n` passed in Alpine Linux; fake-Docker writer image/exit-code tests passed. The admin Compose parser was run against a locally prepared Compose render and verified the expected `jobs` service, image refs, CA-only mount, TLS mode, PostgREST 16.6 and LAN port. The production-only ACL query was executed against ephemeral PostgreSQL and returned anon denied / authenticated, postgres and service_role allowed. The final regression suite also asserts that a failed/partial frontend Compose promotion remains rollback-eligible. `git diff --check`: passed.

All database writes above used disposable local containers and synthetic data. No Garmin personal key or personal activity data was used in the test chain.

## NAS release readiness — gated, not executed

The NAS still has the last recorded writer result `2026-12-04T11:00:39Z failed exit=1`. The reason for that real run is not recoverable from the evidence currently available. The later diagnostic result `exit=16 category=compose_startup` was a Compose startup result, not a PostgreSQL TLS verdict. The earlier probe hid Compose stderr and used `--pull never`, so it could not distinguish unsupported CLI options, a missing local writer image, or another startup condition. No particular one of those causes is claimed as proven.

The local runner now resolves the `jobs` profile image, verifies it is already present before starting, keeps rendered Compose configuration in mode-0600 temporary files, emits only a sanitized category on config errors, and preserves the writer's exit code. This prevents a missing image/config failure from being reported as Garmin or TLS authentication. The release script loads the pinned writer image before probing, checks the actual compose image target, and keeps Compose/Docker stderr private; a subsequent error is categorized without printing credentials.

The public server certificate is the already-observed self-anchor for DNS `db`; only the public certificate is mounted read-only at `/etc/gch-ca/server.crt`. The writer image has no credential environment baked into it and no private key mount. `connect_verified` forces libpq `verify-full` and uses that mounted CA when a DSN does not specify another root certificate. In the complete ephemeral Compose chain, the writer connected to PostgreSQL using host `db`, `pg_stat_ssl` confirmed TLS, the HTTPS Garmin stub returned one synthetic activity plus three metric days, and the repeated sync inserted no duplicate activity. Auth, PostgREST 16.6, anonymous RPC denial, dashboard HTTP, and authenticated Playwright integration all passed.

The release package contains only the frontend and writer images plus the runner/helper files. The frontend build config was read from the currently served public dashboard bundle and checked to contain the NAS LAN origin and an `anon` JWT role; no Garmin, database, service-role, or private-key credential was included. The package SHA-256 is `487fbb0caf07afca9e6fd5a5c8de68edde336cbf6ec7745c2eff9f1ad36b20ea` (inner image archive `61f20094b7637f0312b07ec2afc484f64d7680a66da6f232ad15bdf1ceadf4f3`). Image IDs: web `sha256:2ce1cf56e191aee1ff1945bc7b6092c37253276c54d7c5465a7b7fc63c686769`; writer `sha256:cb117230ec9e1e90bd0d5deb88428795a174394a96ae6640f1355442ef55a208`. The pinned administrative script SHA-256 is `6be9c182de29c43f1d8ab6c94fac644d65076c6552037acdb49af1d0c1543dd9`. The package and script were staged under the NAS operator's private SSH home at `~/.gch-v43-deploy/v45-data-consolidation-5994b/`; remote SHA-256 verification and POSIX syntax checks of the admin and bundled runner/helper passed. This was file staging only: no privileged operation, migration, database, volume, cron, writer invocation, Cloud service, or NAS container was changed. The admin script will verify the active Compose image identities, port binding, PostgREST 16.6, certificate mount, cron entries and Europe/Rome winter/summer offset rules, lock, memory, swap, OOM counters, other services, and a fresh SHA/TOC-verified backup before it can load images or run the real writer. It then performs one real Garmin sync, validates coverage and duplicate-free inventory, and promotes only `web`; it automatically restores prior web/writer image references and runner files on a post-change failure without restoring the database.

**NAS runtime remains unverified.** The current local session cannot run the required privileged operation, so the protected Docker/DB preflight and the real writer/TLS handshake remain for the owner-authorized command. The script is staged but has not been executed. It fails closed if any precondition (including the current NAS Compose/TLS/image identity, backup, memory, lock, timezone, or service health) differs. Until that invocation succeeds, the writer's real Garmin authentication, real NAS TLS handshake, current cron daemon/success state, post-sync coverage, and the release are not claimed as restored.

## Release decision

**Local consolidation package: prepared, transferred to private NAS staging, and hash/syntax verified. NAS release: awaiting explicit authorization and its gated administrative run.** The NAS application runtime has not been modified. Do not interpret the passed synthetic TLS/integration chain as a real NAS writer success.

## Blocked-marker recovery revision

The operator report `v45-consolidation-20261211T191717Z-19361.txt` records only `STOP stage=initialization reason=existing_blocked_marker`; that attempt did not start Compose, the writer, a backup, or deployment. The owner and origin of the pre-existing marker cannot be read with the ordinary SSH account, so this report does not establish that the marker itself is stale.

The administrative script now holds the shared `job.lock` before recovery. It checks active writer containers and job processes, marker age and format, matching release reports and rollback snapshots in both the prior and recovery staging directories, and the currently running frontend image against the known V4.5 image reference. It archives the exact marker, matching report and rollback metadata in a mode-0700 recovery directory before replacing or removing anything. An incomplete release with a validated rollback snapshot is restored to the prior application images and runner files only; PostgreSQL and Garmin history are untouched. A rollback failure or uncertain state leaves the marker in place and stops. A marker is treated as stale only with the verified V4.5 runtime baseline; if a prior release report proves completion and the candidate runtime matches, the procedure verifies it without replaying Garmin sync. If the authorized release later aborts, the original marker is atomically restored. Concurrent invocation fails on the lock.

Regression coverage: seven marker-state tests cover stale, active/recent, partial release, rollback failure, already-completed release and uncertainty; a POSIX `flock` test confirms a second invocation cannot enter while the first owns the lock. The admin script, runner and helpers pass POSIX/Python syntax checks. The recovery package is staged separately at `~/.gch-v43-deploy/v45-data-consolidation-5994b-recovery/`, leaving the prior package directory intact. Remote SHA-256 and syntax checks passed. Package SHA-256 `0963d65bcac1e27a0fe76321e414ab3705f34a5634edffe49f19f569ff99c9b9`; admin script SHA-256 `a07dec95c29f9bd688e2db8553270770559105618264a36513644d3ee97d150e`; Compose helper SHA-256 `351f6b66343bf0cc11ab6e9c66b9d57cddd7dbc8e0e635a87424a24dda23475b`.

This revision has been staged in the operator's private NAS directory and hash/syntax verified, but not run. It remains a gated full release procedure: after owner authorization it verifies the recovery state, backup and TLS, performs at most one Garmin sync, and promotes only the frontend. The actual NAS marker provenance/state and the release outcome remain unverified until that command runs.

## Compose contract exit-7 correction

Source analysis confirms `compose_contract_failed_exit_7` is emitted by the release script's own Python validator, not Docker Compose: the validator returns 7 when `len(ca) != 1 or len(volumes) != 1`. Here `ca` counts read-only mounts whose rendered Compose source is exactly `db-ca` and target exactly `/etc/gch-ca`. The prior report does not include rendered Compose JSON or this validator's stderr, and the operator account cannot read the protected NAS Compose directory; therefore the failing subcondition (extra volume versus mismatched CA source/target/read-only field) is not asserted as fact.

The release now delegates this contract to the packaged `compose-job.py` helper. It preserves exit 7 and all existing security requirements, while emitting sanitized mount count, CA-match count, type, target (sensitive-looking targets suppressed), read-only flag, and a boolean source match. Host source paths, DSN, and environment values are never printed. This makes the next authorized release invocation identify the exact violating field before the backup, image load, writer, or promotion stages. The gate remains fail-closed; no mount is accepted or ignored automatically. Regression tests reproduce both extra-volume and CA-mount-mismatch cases, verify the safe detail output, and confirm valid jobs-profile writer configuration passes while private-key mounts remain rejected.

The revised recovery package is staged privately and verified by SHA-256 and POSIX/Python syntax. These checks do not read or change the protected production Compose, marker, database, or containers. The actual NAS subcondition and release remain unverified pending the single authorized command.

## Writer CA mount sequencing fix

The 2026-12-12 report established `volume_count=0` and `db_ca_readonly_mount_count=0`. The release manager rendered the installed V4.5 Compose and ran the new release-candidate contract against that same file. That target was wrong: the currently running baseline is expected not to have the release's CA mount. The Docker Compose rendering itself was not the failure.

The release now validates the installed Compose first as a production identity baseline, without relaxing the release checks. It separately renders the candidate by merging the unchanged base with `compose-v45-writer-ca.yaml`, then applies the strict candidate contract: exactly one `db-ca:/etc/gch-ca:ro` mount, external volume identity pinned to `garmin-v43_db-ca-v45-consolidation`, PostgreSQL host `db`, `sslmode=verify-full`, and `/etc/gch-ca/server.crt`. The package-side mount check rejects missing, duplicate, writable, or incorrectly targeted mounts. The cron writer runner selects the persisted overlay after promotion; before promotion it continues to support the old base configuration.

During an explicitly authorized release run, after the verified database backup, the script obtains only the active PostgreSQL public certificate, verifies its `db` hostname, and populates/verifies the dedicated external CA volume by SHA-256 and file mode. The volume is checked to contain no private key or other files. The writer mounts the volume read-only. The Compose base, database, and migration files are not changed. The certificate/volume preparation and writer TLS probe have not been run on the NAS in this session.

Regression evidence: 15 release/Compose unit tests pass, including the actual reported old-baseline zero-mount case, candidate success, negative mount variants, and TLS mode/path rejection. A real local Docker Compose render of a synthetic V4.5 base plus the packaged overlay passed baseline and candidate validation. The full Python suite passes (87 tests); POSIX syntax and the writer-runner shell regression pass in an ephemeral Python Alpine container; ShellCheck passes at warning severity; `git diff --check` passes. No NAS deployment, production volume/database change, or Garmin request was performed.
