# Backend deploy runbook

Production target: `tgp-finance-api.fly.dev` (Fly.io app `tgp-finance-api`,
primary region `sjc`).

## Two paths

There are two supported ways to deploy. They run the same `release_command`
on the Fly side (`bash ./scripts/release.sh` → `prisma migrate deploy`; any
migration failure aborts the release, with no `db push` fallback — see
"Recovering a diverged migration ledger" in `RUNBOOK.md`). The script is
bash-only (`set -euo pipefail`),
so `fly.toml` invokes it with `bash` explicitly — invoking via plain `sh`
fails on Fly's release VM where `/bin/sh` is dash (`set: Illegal option -`).

### Windows contributors / line endings

The release script must reach the Fly VM with **LF** line endings. If a
Windows client commits `scripts/release.sh` with CRLF, bash reads
`set -euo pipefail\r` and aborts with `set: invalid option name…pipefail`,
killing the deploy before any migration runs.

The repo enforces this in `.gitattributes` at the root (`*.sh text eol=lf`,
plus `Dockerfile`, `*.toml`, `*.yml`/`*.yaml`, `.dockerignore`, and the
`docker-entrypoint*` family — anything interpreted on a Linux runner). New
clones honor it automatically; pre-existing Windows checkouts may already
hold CRLF copies. To recover a checkout:

```sh
# From the repo root, on the deploying Windows machine:
git config core.autocrlf false   # do not let git rewrite endings on checkout
git rm --cached -r .             # drop the index
git reset --hard                 # rewrite the working tree from the LF blobs
```

Or, surgically, just for the release script:

```sh
git checkout-index --force -- backend/scripts/release.sh
file backend/scripts/release.sh   # should NOT report "CRLF line terminators"
```

If you edit `scripts/release.sh` on Windows, make sure your editor is set to
LF (VS Code: bottom-right status bar; JetBrains: File → File Properties →
Line Separators). The CI deploy job runs on Linux, so PRs that introduce
CRLF will be caught before they reach Fly only if you locally diff against
`origin/main` — `.gitattributes` prevents new CRLF from being committed but
cannot retroactively fix a working tree that was checked out before this
file landed.

### 1. GitHub Actions (preferred)

The workflow at `.github/workflows/deploy-backend.yml` runs:

1. `npm ci` against the chosen ref (defaults to `main`)
2. `tsc --noEmit`
3. `nest build`
4. `jest --ci`
5. Required-env gate (mirrors `src/main.ts` so a missing secret can never reach Fly)
6. `flyctl deploy --remote-only --strategy rolling`, with
   `--build-arg RELEASE_VERSION` set to the SHA the job resolved from the
   checked-out ref (`git rev-parse HEAD`, not `github.sha` — those differ
   under `workflow_dispatch`)
7. Smoke checks against `/health`, `/system/release-info`, and `/health/deep`.
   All three **fail the job**; the last two used to end in `|| true`, which
   meant a rolling deploy that left the old image in place still reported
   green.

Triggers:

- **Manual** (`workflow_dispatch`) — preferred for production releases. Choose
  the ref to deploy and supply a `reason` for the audit trail.
- **Push to `main`** that touches `backend/**`, the workflow file, or
  `fly.toml`. CI then redeploys `main`. If you don't want this, gate it behind
  a separate "release" branch and remove the `push` trigger.

Required GitHub secrets:

| Secret | Purpose |
|---|---|
| `FLY_API_TOKEN` | Fly.io deploy token (`flyctl auth token`). |
| `DATABASE_URL` | Used by the env gate only. The Fly app reads its own copy from `flyctl secrets`. |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY` | Env gate. |
| `JWT_SECRET` | Env gate. |
| `PERPLEXITY_API_KEY` | Env gate. |

The repo's GitHub Environment `production` is the gate point — add required
reviewers there to enforce a manual approval before any deploy proceeds.

### 2. Local `flyctl` (operator override)

```sh
cd backend
fly deploy --remote-only --config fly.toml --strategy rolling \
  --build-arg RELEASE_VERSION="$(git rev-parse HEAD)"
```

`--build-arg RELEASE_VERSION` is not optional. The runtime stage sets
`NODE_ENV=production`, and `src/common/env.ts` refuses to boot a production
image that cannot name its own commit — an image built without it is an image
that will not start. The Dockerfile fails the build outright rather than
letting you find that out partway through a rolling deploy. See
[Release provenance](#release-provenance).

Use this when:

- Fly is having an incident and the GitHub side is delayed.
- You're rolling back to a known-good image (`fly releases list` then
  `fly deploy --image <hash>`).
- You're testing the `release.sh` migration recovery path against a one-off
  branch.

A local deploy still triggers the same `release_command`, so migrations and
the `_prisma_migrations` recovery flow are identical to the CI path.

## Pre-deploy checklist

- [ ] PR is merged into `main` and CI is green.
- [ ] `prisma/migrations/` has any new migration committed and reviewed.
- [ ] `npx prisma migrate diff --from-schema-datamodel prisma/schema.prisma --to-migrations prisma/migrations` is empty (schema and migrations agree).
- [ ] `flyctl secrets list -a tgp-finance-api` includes every key from the env table above.
- [ ] If introducing a new required env var: add it to `src/main.ts:assertRequiredEnv`,
      the env gate in `deploy-backend.yml`, and the env table in `backend/README.md`
      **before** the deploy that needs it.
- [ ] If the deploy enables the federation surface for the unified admin
      console: `FEDERATION_SERVICE_TOKEN` is set on **both** this backend
      and the fitness backend, and is identical on both. Without the env
      var, every `/api/admin/federation/*` request returns
      `503 FEDERATION_DISABLED` — the fail-closed default.
- [ ] If the deploy ships sale-readiness changes: confirm
      `SUPPORT_CONTACT_EMAIL` is set to a routed alias and that
      `dataExportSupported` / `accountDeletionSupported` on
      `/system/trust-meta` are still `false` (they remain concierge
      until the export pipeline is built).

## Release provenance

Every image must be able to name the commit it was built from. `RELEASE_VERSION`
is the Docker build arg that carries it; `src/system/release-info.ts` reads it
(with `RELEASE_SHA` as an explicit override) and serves it as `release_sha`.

It is enforced in three places, deliberately overlapping:

| Where | What it does |
|---|---|
| `Dockerfile`, production stage | Fails the build when the arg is empty. Catches every deploy path, including ones nobody documented. |
| `src/common/env.ts` | Refuses to boot when `NODE_ENV=production` and neither `RELEASE_SHA` nor `RELEASE_VERSION` is set. |
| `deploy-backend.yml` smoke check | Fails the job when the live `release_sha` is not the SHA the job built. |

`FLY_RELEASE_VERSION` is **not** a substitute. It is Fly's monotonic release
counter (`v42`) and cannot identify a commit; it is reported separately as
`fly_release_version`.

The rollback path (`fly deploy --image ...`) does not build, so it needs no
build arg — it redeploys an image that already carries its own.

## Post-deploy checks

The CI workflow runs these and **fails** on them; the release-info and
database checks are no longer best-effort. If you deploy manually, do the same
by hand.

Responses go through `TransformInterceptor`, so the payload is under `.data`:

```sh
curl -fsS https://tgp-finance-api.fly.dev/health | jq

# release_sha must equal the commit you deployed
curl -fsS https://tgp-finance-api.fly.dev/system/release-info | jq -r '.data.release_sha'
git rev-parse HEAD

curl -fsS https://tgp-finance-api.fly.dev/health/deep | jq '.data.checks.database'
```

The workflow reads the same fields through `scripts/smoke-extract.js`, which is
covered by `test/smoke-extract.spec.ts` — use it rather than hand-rolling a
`jq` path if you are scripting this.

If `/health/deep` reports `status: degraded` but `checks.database.ok` is
`true`, the AI circuit breaker is open — an upstream condition, not a bad
release. A false `checks.database.ok` is what should stop a rollout;
investigate Supabase before rolling forward.

If the federation surface is enabled, also smoke-check it once after
the deploy:

```sh
# Without the bearer → 401 FEDERATION_UNAUTHENTICATED
curl -fsS https://tgp-finance-api.fly.dev/api/admin/federation/health

# With the bearer → 200 + identityMapping: 'email'
curl -fsS -H "Authorization: Bearer $FEDERATION_SERVICE_TOKEN" \
  https://tgp-finance-api.fly.dev/api/admin/federation/health | jq
```

A 503 with the bearer set means the env var is missing on the Fly app
(check `flyctl secrets list -a tgp-finance-api`).

## Rollback

Fastest path:

```sh
fly releases list -a tgp-finance-api
fly deploy --remote-only --image registry.fly.io/tgp-finance-api:deployment-<hash>
```

If a migration is the cause: `prisma migrate resolve --rolled-back <name>`
inside a one-off Fly machine, then redeploy. `release.sh` no longer marks
anything rolled back on your behalf and no longer falls back to
`db push --accept-data-loss` — a migration failure aborts the release and no
traffic is shifted. Diagnose with `prisma migrate status` first and pick the
matching recovery from RUNBOOK.md > "Recovering a diverged migration ledger".

Neither path undoes a *successful* migration. For those use a forward-fix
migration, not a manual `DROP`.

## Concurrency

The workflow defines a `concurrency: deploy-backend` group with
`cancel-in-progress: false`, so two deploys queue rather than overlap.
Two deploys can never push image digests to Fly at the same time.
