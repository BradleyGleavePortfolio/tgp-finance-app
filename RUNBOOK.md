# Backend Runbook — `tgp-finance-api`

Daily-ops handbook for the finance-pillar backend (Fly.io app `tgp-finance-api`, region `sjc`). Read this first when something is on fire. For deeper deploy procedure see `backend/docs/DEPLOY.md` and the release script at `backend/scripts/release.sh`.

Last verified: 2026-05-09. Latest commit on `main`: `cdcacba feat(stage-3): coach practice type — finance side storage`.

---

## App identity

| Field | Value |
|---|---|
| Fly app | `tgp-finance-api` |
| Region | `sjc` (primary) |
| Database | Supabase Postgres (separate projects for staging vs production) |
| Release script | `bash ./scripts/release.sh` (invoked by Fly's `release_command`) |
| Federation surface | `/api/admin/federation/*` gated by `FEDERATION_SERVICE_TOKEN` |
| Companion app | `backend-spring-lake-3890` (fitness backend; same `FEDERATION_SERVICE_TOKEN`) |

---

## Deploy

```bash
flyctl deploy -a tgp-finance-api --build-arg RELEASE_VERSION="$(git rev-parse HEAD)"
```

`--build-arg RELEASE_VERSION` is mandatory on every path that builds an image.
The production stage sets `NODE_ENV=production`, and the boot validator refuses
to start an image that cannot name its own commit, so an image built without it
will not run. The Dockerfile fails the build rather than letting that surface
mid-rollout. The GitHub Actions workflow passes it automatically; a
hand-rolled `flyctl deploy` does not. See `backend/docs/DEPLOY.md` >
"Release provenance".

The release-VM runs `bash ./scripts/release.sh`, which runs `prisma migrate deploy`. **Any** migration failure aborts the release and no traffic is shifted. The script is invoked via `bash` (not `sh`) because Fly's release-VM `/bin/sh` is dash, which rejects the script's `set -euo pipefail`.

The script no longer falls back to `prisma db push --accept-data-loss` on baseline conflicts. Recovery is now a deliberate operator action — see [Recovering a diverged migration ledger](#recovering-a-diverged-migration-ledger).

To run migrations only (without redeploying the app):

```bash
flyctl ssh console -a tgp-finance-api -C "npx prisma migrate deploy"
```

To inspect a migration before applying:

```bash
flyctl ssh console -a tgp-finance-api -C "npx prisma migrate status"
```

### Known-degraded — `flyctl deploy --remote-only`

Remote builder deploys have intermittently failed with builder-OOM and intermittent network errors. Diagnostic steps when `--remote-only` errors:

1. Check the builder VM resource state at the top of the Fly logs. If the OOM signature appears (`Killed` or `out of memory` in the build phase), retry with `--local-only` to use Docker on your workstation.
2. Confirm the multi-stage `Dockerfile` is not pulling in dev dependencies that bloat the production image. The production stage should be `node:20-slim` plus the prebuilt `dist/` plus `node_modules` (production-only) plus the Prisma CLI bundled for the release-VM.
3. `flyctl secrets list -a tgp-finance-api` — confirm no secret was unset by the previous failed run; rerunning `flyctl secrets set` triggers a redeploy automatically.
4. If still failing, deploy from a workstation with Docker. Local builds bypass the remote builder entirely:

   ```bash
   flyctl deploy -a tgp-finance-api --local-only \
     --build-arg RELEASE_VERSION="$(git rev-parse HEAD)"
   ```

   The build arg is not optional here either. This path is reached during an
   incident, which is the worst time to discover the image will not boot.

The local-only path is reliable; the remote-only path is what is intermittently broken. Track in the issue tracker as a separate ticket.

### Stuck Fly `release_command` (machine never reaches `destroyed`)

Symptom in the deploy log:

```
> Machine <id> has state: started
> Waiting for <id> to have state: destroyed
... 5+ minutes later ...
error waiting for release_command machine <id> to finish running: timeout reached waiting for machine's state to change
```

Root cause is usually one of:

1. The release_command VM's Prisma step hung on a stale `pg_advisory_lock` held by a previous release_command machine that itself timed out without releasing the lock cleanly.
2. Fly's control-plane hiccuped on the started → destroyed transition even though the script exited zero. The default `--release-command-timeout` is 5min and is easy to brush against.

Remediation:

1. List the lingering release_command machines and destroy them so they can no longer hold connections:
   ```bash
   flyctl machine list -a tgp-finance-api | grep release_command
   flyctl machine destroy <machine-id> -a tgp-finance-api --force
   ```
2. If a Prisma advisory lock is suspected, connect to the database and clear it:
   ```sql
   SELECT pid, locktype, mode, granted FROM pg_locks WHERE locktype = 'advisory';
   SELECT pg_terminate_backend(<pid>);   -- only the lock-holder, not application backends
   ```
3. Re-run the GitHub Actions deploy workflow. The workflow now passes `--release-command-timeout 15m` and `release.sh` itself wraps each Prisma step in `timeout` so future hangs surface within minutes with a clear error rather than chewing the full Fly timeout.

### Recovering a diverged migration ledger

`release.sh` used to catch baseline conflicts and silently run `prisma db push --accept-data-loss`. That is gone. It was wrong for two independent reasons:

- `db push --accept-data-loss` drops any column or table not present in `schema.prisma`, without confirmation, against production.
- `db push` reconciles the **schema only**. It does not execute migration SQL, so it skips policies, functions, and grants. A release could come up with no RLS whatsoever and still report success.

When `migrate deploy` fails, the release aborts. Diagnose before acting:

```bash
flyctl ssh console -a tgp-finance-api -C "npx prisma migrate status"
```

Then pick the matching recovery:

| Situation | Action |
|---|---|
| Migration failed partway and left nothing behind | `npx prisma migrate resolve --rolled-back <name>`, then redeploy |
| Migration's effects already exist (hand-applied, or a pre-ledger environment) | `npx prisma migrate resolve --applied <name>`, then redeploy |
| Fresh/empty database hitting `42710 type "Role" already exists` | Known defect — duplicate timestamps on `20260423000000_baseline` and `20260423000000_init`. See `backend/prisma/migrations/README.md`. Production is unaffected |

Re-verify after any resolve:

```bash
flyctl ssh console -a tgp-finance-api -C "npx prisma migrate status"
```

#### The destructive escape hatch

If forward-syncing the schema really is correct and no column drop matters, `release.sh` honours:

```
ALLOW_DESTRUCTIVE_DB_PUSH=true
```

It defaults to `false` and prints loud warnings. Do not set this on production without a reason you would defend in a postmortem.

After using it, `db push` will have skipped every non-schema migration — reconcile `_prisma_migrations` and re-apply the RLS migration by hand. Confirm RLS actually exists before calling the incident closed:

```bash
psql "$DATABASE_URL" -c "SELECT count(*) FROM pg_policies WHERE schemaname = 'public'"
```

A count of zero means tenant isolation is not deployed.

---

## Roll back

There is no `fly releases rollback` shortcut for a botched release that already passed migrations. Safe pattern:

```bash
flyctl releases -a tgp-finance-api
flyctl deploy -a tgp-finance-api --image registry.fly.io/tgp-finance-api:<tag>
```

Pick the last-good image tag from the releases list. This path builds nothing,
so it needs no `RELEASE_VERSION` — the image already carries the one it was
built with, and `/system/release-info` will report that older commit. That
is correct: it is what is running. If the bad release introduced a forward-only schema change, roll the migration manually before re-deploying — migrations are forward-only in production. The down step lives in source for emergencies but is not auto-applied.

Never rebuild from a stale local checkout. Always deploy from `main` HEAD plus an explicit image tag.

---

## Logs

```bash
flyctl logs -a tgp-finance-api
flyctl logs -a tgp-finance-api -i <machine-id>   # filter by machine
```

Structured JSON; pipe through `jq` locally.

---

## Status and health

```bash
flyctl status -a tgp-finance-api
flyctl machine list -a tgp-finance-api
flyctl checks list -a tgp-finance-api
```

The app exposes the Trust Center capability flags at `/system/trust-meta` and a release-info endpoint at `/system/release-info`.

`release_sha` is the deployed **commit SHA** and is the field that answers "is this fix actually live?". It resolves `RELEASE_SHA` then `RELEASE_VERSION` (the Docker build arg CI sets to the commit). It no longer falls back to `FLY_RELEASE_VERSION`, which is Fly's monotonic release counter (`v42`) and cannot identify a commit; that value is now reported separately as `fly_release_version`.

A production boot with neither `RELEASE_SHA` nor `RELEASE_VERSION` set is **fatal** — `assertRequiredEnv` refuses to start rather than serve traffic that cannot be attributed to a commit. The deploy workflow asserts the live `release_sha` equals the SHA it built before it will report success.

---

## Database (Supabase)

`DATABASE_URL` points at Supabase Postgres. Production pool sizing: append `?connection_limit=10&pool_timeout=10` to the URL.

```bash
psql "$DATABASE_URL"
```

Common queries:

```sql
-- Promote the first owner (no bootstrap endpoint by design)
UPDATE users SET role = 'owner' WHERE email = '...';

-- Disable a coach (register / attach fail closed against an inactive code)
UPDATE coach_profiles SET is_active = false WHERE id = '...';

-- Find recent migrations
SELECT migration_name, finished_at, rolled_back_at
FROM _prisma_migrations
ORDER BY finished_at DESC
LIMIT 10;
```

---

## Secrets

```bash
flyctl secrets list -a tgp-finance-api
flyctl secrets set FOO=bar -a tgp-finance-api    # triggers a redeploy
flyctl secrets unset FOO -a tgp-finance-api
```

The boot validator rejects placeholder values for required vars and rejects `CORS_ORIGINS=*`. If a deploy fails on boot, the logs name the failing rule.

### Rotating `FEDERATION_SERVICE_TOKEN`

Coordinated with the fitness backend.

```bash
NEW=$(openssl rand -hex 32)
flyctl secrets set FEDERATION_SERVICE_TOKEN=$NEW -a tgp-finance-api
flyctl secrets set FEDERATION_SERVICE_TOKEN=$NEW -a backend-spring-lake-3890
```

Smoke check:

```bash
curl -sH "Authorization: Bearer $NEW" https://tgp-finance-api.fly.dev/api/admin/federation/health
# expects {"ok":true,"identityMapping":"email", ...}
```

Without the bearer, the same request must return `401 FEDERATION_UNAUTHENTICATED`. With the env var unset, every request must return `503 FEDERATION_DISABLED`.

### Rotating `COACH_ACCESS_CODE`

Coach role-selection code lives in `COACH_ACCESS_CODE`. Rotate before exposing the `.env.example` to anyone who does not own the production stack. The mobile app does not embed this value — it is server-side only.

---

## Sentry

`SENTRY_DSN` optional. When unset, errors are not forwarded — the boot logs the no-op state at info level. `RELEASE_SHA` is surfaced on `/system/release-info`; verify the value matches the running deploy when triaging an error.

---

## Common incidents

### Boot loop on deploy

Most often a missing or placeholder env var. The boot validator logs every failing rule. Set the missing secret with `flyctl secrets set` and Fly will redeploy automatically.

### `JWT verification failed: kid not in JWKS`

Mixed Supabase project keys. `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` must all come from the same Supabase project ref. Pick one project and pin all four values to it.

### Federation surface returning 503

`FEDERATION_SERVICE_TOKEN` not set on this app, or the fitness backend has a different value. Compare with `flyctl secrets list -a backend-spring-lake-3890`.

### "I'm a Coach" returns 403 in production

This is the audit-flagged stop-the-press bug. The current gate is `ENABLE_DEV_BACKDOOR=true && NODE_ENV !== 'production'`, which hard-blocks coach self-promotion in production. Sprint A is replacing with a deep-link token flow signed with `FEDERATION_SERVICE_TOKEN` (or a dedicated `COACH_SIGNUP_SECRET`). Until that lands, promote new coaches via the OWNER admin path: `POST /api/admin/promote` with body `{ email, role: 'coach' }`.

### Migration P3005 / P3009 / P3018 on deploy

The release script no longer auto-recovers from these — it aborts, deliberately. Follow [Recovering a diverged migration ledger](#recovering-a-diverged-migration-ledger) above, and `backend/prisma/migrations/README.md` for the known duplicate-timestamp defect that produces `42710 type "Role" already exists` on a fresh database.

### Perplexity sliding-window rate limit hits

20 requests / user / hour, DB-backed. If a user reports the AI coach is unresponsive, check the rate-limit table for their user id; the `Retry-After` header on the 429 response indicates the next allowed call.

---

## Companion docs

- `README.md` — operator-facing reference (env vars, what is in the app, operator actions)
- `backend/docs/DEPLOY.md` — full Fly deploy procedure
- `backend/docs/TENANCY.md` — tenant isolation layers and RLS wiring
- `backend/docs/RLS-LADDER.md` — remaining RLS slices and the migration-ledger defect
- `backend/prisma/migrations/README.md` — migration ledger and recovery
- `backend/src/admin/README.md` — federation surface module-level doc
- `mobile/DESIGN.md` — editorial register and brand doctrine
- `EAS-BUILD.md` — mobile production build commands
- `ONBOARDING.md` — new-engineer codebase tour

## Coach promotion audit retention (Sprint A audit fix coach #7)

Every coach-promote attempt — success or fail — writes a row to
`coach_promotion_audits`. The endpoint is rate-limited (5/min/IP) so
spam is bounded, but the table needs scheduled cleanup so an attacker
with persistence cannot grow it unbounded over time.

### Retention policy

| Outcome | Retention | Why |
|---|---|---|
| `success` | indefinite | Compliance / audit trail. Never pruned. |
| `already_coach` | 365 days | Idempotent re-promote noise. One-year window covers ops debugging. |
| `invalid_token`, `invalid_role`, `rate_limited`, anything else | 90 days | Failure-mode signal value decays fast; 90 days covers any incident replay window. |

### Job

`backend/src/auth/coach-promotion-audit.scheduler.ts` runs nightly at
03:15 UTC via NestJS Schedule. Reads the policy above and issues two
`deleteMany` calls (non-success and already_coach buckets). Idempotent
— pruning the same window twice is a no-op.

### Manual invocation

If a one-off cleanup is needed (eg. after an incident floods the
table), call `prune()` directly via a `nest run` script or attach a
debug `ts-node` shell. The job logs counts on every run; check Fly
logs for `coach_promotion_audits retention sweep` lines.

### Schema

The table lives in the same Postgres database as the rest of the
finance backend. No separate retention store. The `(outcome,
created_at desc)` index defined in `backend/prisma/schema.prisma`
serves the prune query directly.

## Federation token preflight (Sprint A audit fix coach #13)

On boot, `FederationTokenSelfCheck` (in `backend/src/system/`) logs
the configuration state of the cross-pillar federation. This was
added to surface the silent-degrade failure mode the audit flagged:
when `FEDERATION_SERVICE_TOKEN` is unset or wrong, federation calls
return 503 / auth_unconfigured but the coach UX shows a generic
error.

Look for these lines in Fly logs after a deploy:

- `federation token configured` — token is set and at least 32
  characters. This is the normal path.
- `FEDERATION_SERVICE_TOKEN is unset — federation will return 503` —
  the variable is not set on this app. Set with `fly secrets set
  FEDERATION_SERVICE_TOKEN=$(openssl rand -hex 32)` and deploy.
- `FEDERATION_SERVICE_TOKEN is too short` — fewer than 32
  characters. Rotate.

Both backends (fitness `growth-project-backend` and finance
`tgp-finance-app/backend`) must agree on the same secret value. The
fitness side reads it as `FINANCE_SERVICE_TOKEN`; this is the same
token, just a different env-var name on each side. Keep them in sync.
