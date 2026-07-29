# Prisma Migrations

This directory holds the versioned SQL migrations for the Postgres schema. It is
tracked in git (was previously gitignored — fixed in the round-2 stability PR).

## Deploy flow

Every backend boot runs:

```
npx prisma migrate deploy
```

This applies any pending migrations in order and records them in the
`_prisma_migrations` table. Safe to run repeatedly.

Wire it up as a Fly.io `release_command` in `fly.toml`, or as a pre-start script
in the Dockerfile (`CMD ["sh", "-c", "npx prisma migrate deploy && node dist/main"]`).

## Baseline

`20260423000000_baseline/migration.sql` reflects the schema as it existed in
production immediately **before** this PR — all money fields were `Float`
(PostgreSQL `DOUBLE PRECISION`). Since production already has these tables,
on first deploy after this PR lands you must tell Prisma the baseline is
already applied:

```
npx prisma migrate resolve --applied 20260423000000_baseline
```

Run this once against prod before the first real `migrate deploy`. Any
fresh/dev environment can run `migrate deploy` directly — it will create the
tables from scratch.

## Money → Decimal

`20260423000001_money_fields_to_decimal/migration.sql` converts every
money-bearing column from `DOUBLE PRECISION` to `DECIMAL(14, 2)`. The cast is
safe because existing values fit comfortably. At the API layer a NestJS
interceptor converts `Decimal` instances back to `Number` in JSON responses so
the mobile client sees the same shape it always has.

## Creating a new migration

Point `DATABASE_URL` at a dev database and:

```
npx prisma migrate dev --name describe_change_here
```

Commit the generated SQL file.

## Migration ledger (current order)

Order is significant — `_prisma_migrations` records what's applied and Prisma
refuses to run them out of order. Filenames are sorted lexicographically.

1. `20260423000000_baseline` — production schema as of the round-2 stability cut.
2. `20260423000000_init` — first full snapshot for fresh dev environments.
3. `20260423000001_money_fields_to_decimal` — money columns to `DECIMAL(14,2)`.
4. `20260424000000_notification_prefs_new_toggles` — adds notification prefs +
   `timezone` + `expo_push_token`.
5. `20260424180000_push_logs` — adds `push_logs` table + index.
6. `20260425000000_add_user_preferences` — adds `user_preferences`.
7. `20260427000000_owner_role_coach_profile` — Phase 1B/1C OWNER role +
   `coach_profiles` table.
8. `20260501000000_community_contribution_loops` — community wins + reactions.
9. `20260729000000_rls_tenant_isolation` — enables and forces RLS on 20
   user-keyed tables, adds `app.current_user_id()`. Ships a `down.sql`
   alongside `migration.sql`; see the caveats below.

Whenever you add a migration, append it here in the same PR. Future you (and
the on-call human looking at a deploy failure) shouldn't have to reconstruct
order from `ls`.

## Smoke check after deploy

Once a release goes out, verify the ledger landed cleanly:

```
# 1. Process is up
curl -fsS https://<host>/health | jq

# 2. DB is reachable from the new VM (this is the one that catches a
#    successful release_command paired with a broken connection string)
curl -fsS https://<host>/health/deep | jq

# 3. The release that's actually running is the one you intended
curl -fsS https://<host>/system/release-info | jq
```

If `/health/deep` returns `status: "degraded"` with a database error, the
release-command migration step likely succeeded against a different DB than
the runtime is pointed at — check `DATABASE_URL` parity between the
`release_command` env and the runtime env in `fly.toml`/Fly secrets.

## The RLS migration

`20260729000000_rls_tenant_isolation` is the only migration here that is a
security control rather than a schema change, and it has two properties worth
knowing before you touch it.

**It refuses to apply as a role that does NOT bypass RLS.** Read that
direction carefully — an earlier version of this paragraph said the opposite.

`migrate deploy` runs from the Fly release_command with the same
`DATABASE_URL` the runtime uses, so `current_user` during the migration is the
role the app will connect as. Services do not yet route through
`PrismaService.forCurrentTenant()` (that is slice 2), so if that role were
subject to the policies, enabling them would make every read return zero rows
and every write fail. The migration checks `pg_roles` up front and raises
unless `current_user` has `rolsuper` or `rolbypassrls`.

Until slice 2 and slice 3 land, RLS here is defense-in-depth against direct
Studio / dashboard / anon-key access — not the control protecting app traffic.
The precondition is what keeps that honest: it makes it impossible to apply
the policies to a role they would immediately lock out. Slice 3 is the
reviewed step that removes the check and flips the runtime role, and it cannot
happen earlier without removing the guarantee. See `backend/docs/RLS-LADDER.md`.

**It alters no role attributes.** In particular there is no
`ALTER ROLE service_role BYPASSRLS`. Postgres restricts that attribute to
superusers and Supabase's `postgres` role is not one, so the statement would
abort the migration — and the whole deploy — against the real production
database. It was also pointless: Supabase provisions `service_role` with
BYPASSRLS already, and Prisma connects as `postgres`, not `service_role`.

**It is reversible.** `down.sql` in the same directory removes everything the
up-migration creates: 20 policies, RLS on 20 tables, the
`app.current_user_id()` function, and the `app` schema along with the USAGE
grants on it. The up-migration grants nothing outside schema `app` and changes
no role attributes, so nothing else needs undoing. Verified end to end against
Postgres: up -> 20 policies, down -> 0 policies, 0 `relrowsecurity`, no `app`
schema, then up again -> 20.

`DROP SCHEMA app` uses RESTRICT, so if something else has since been created
in `app` the rollback aborts rather than deleting it.

Prisma does not run `down.sql` itself — apply it with `psql` and then:

```
npx prisma migrate resolve --rolled-back 20260729000000_rls_tenant_isolation
```

## Known defect: duplicate migration timestamps

`20260423000000_baseline` and `20260423000000_init` share a timestamp and both
contain `CREATE TYPE "Role" AS ENUM ('coach', 'student')`. They sort
adjacently, so on a **fresh** database `migrate deploy` runs `_baseline` and
then aborts on `_init`:

```
Error: P3018 ... Database error code: 42710 ... type "Role" already exists
```

Production is unaffected: both are already recorded in `_prisma_migrations`,
so neither is re-run. But the ledger cannot rebuild from empty, which means
disaster recovery and any new environment need a workaround, and CI's
`rls-live` job uses `db push` plus explicit SQL rather than `migrate deploy`.

Fixing it requires rewriting migrations that are already applied, which
changes their checksums and would break the production ledger. It therefore
needs its own PR with a `migrate resolve` plan, sketched in
`backend/docs/RLS-LADDER.md`. Do not "just fix" the filenames.

## Recovering a diverged migration ledger

`backend/scripts/release.sh` **no longer falls back to `prisma db push`**. It
used to, on a loose grep that included a bare "already exists", and that was
wrong twice over:

- `db push --accept-data-loss` drops any column or table not present in
  `schema.prisma`, silently, on production.
- `db push` only reconciles the *schema*. It does not execute migration SQL,
  so it skips policies, functions, and grants — a release could come up with
  no RLS at all and still report success.

A failed migration now aborts the release. Recovering is a deliberate
operator action:

```
# 1. Find what is actually wrong. Do not skip this step.
npx prisma migrate status

# 2. If a migration failed partway, mark it rolled back after you have
#    confirmed the database does not contain its partial effects.
npx prisma migrate resolve --rolled-back <name>

# 3. If a migration's effects are already present (hand-applied, or an
#    older environment), mark it applied instead.
npx prisma migrate resolve --applied <name>

# 4. Re-run the forward path and verify.
npx prisma migrate deploy
npx prisma migrate status
```

If you are genuinely certain that forward-syncing the schema is correct and
that no column drop matters, `release.sh` has an explicit escape hatch:

```
ALLOW_DESTRUCTIVE_DB_PUSH=true
```

It defaults to `false`, prints loud warnings, and is not something to set on
a production app without a reason you would defend in a postmortem. After
using it, reconcile `_prisma_migrations` and re-apply any migration SQL that
`db push` skipped — including the RLS migration. Verify with:

```
psql "$DATABASE_URL" -c "SELECT count(*) FROM pg_policies WHERE schemaname = 'public'"
```

A count of zero after a release means RLS is not deployed.
