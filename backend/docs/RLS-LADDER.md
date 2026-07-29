# RLS rollout ladder

Turning on Row-Level Security is three changes, not one. Two of them are
one-way doors that black-hole reads if a policy is wrong, so they are
deliberately separated. This file is the brief for the slices that are not
yet done.

Mechanism and rationale live in `TENANCY.md`. This file is the work plan.

| Slice | What it does | Landed |
|---|---|---|
| 1 | Tenant context after the guard chain, transaction-local GUC, real migration, live proof, pipeline integrity | yes |
| 2 | Route service reads and writes through the tenant-scoped client | no |
| 3 | Flip the runtime database role to non-BYPASSRLS | no |
| — | Repair the duplicate-timestamp migration ledger | no |

## Why slice 1 alone does not protect production

Slice 1 makes correct tenant scoping *available* and *proven*. It does not
make it *load-bearing*, for two independent reasons:

1. The application connects as a role with BYPASSRLS (Supabase
   `service_role` / `postgres`). Policies do not apply to it at all.
2. Services still call `this.prisma.<model>` rather than
   `this.prisma.forCurrentTenant().<model>`, so the GUC is never set on the
   transactions that carry real traffic.

Either one alone is sufficient to make RLS inert. Both must be closed, and
closing them in one PR would mean flipping the enforcing layer on for ~30
services in a single review.

The HTTP guards and service-layer assertions are what protect production
today, exactly as they did before slice 1.

## Slice 2 — route services through the tenant-scoped client

**Goal:** every request-path database call carries the tenant GUC, so the
policies from slice 1 are actually exercised.

**Scope:** 33 files reference `this.prisma.<model>` directly. Convert them to
`this.prisma.forCurrentTenant()`, module by module, one PR per few modules —
not one PR for all of them.

**The interesting part is deciding which call sites should NOT be converted.**
Mechanical find-and-replace is wrong here. Several call sites are
intentionally cross-tenant and must move to `prisma.unscoped` with a comment
saying why:

- `src/auth/strategies/jwt.strategy.ts` — runs *before* a principal exists.
  It is what establishes identity; it cannot depend on identity. Must stay
  unscoped, and this is load-bearing: converting it deadlocks login.
- `src/auth/guards/owns-student.guard.ts`, `src/auth/scope.ts` — read the
  target row to decide whether the caller may touch it. Scoping these to the
  caller would make the check vacuous.
- `src/push/push-scheduler.service.ts` — fans out over every user from a
  cron with no request and no principal. Either wrap each user's work in
  `runWithTenant()` or use `unscoped`.
- `src/auth/coach-promotion-audit.scheduler.ts` — same shape, no request.
- `src/admin/federation/*` — service-token authenticated, no user JWT
  exists to scope by. Deliberately cross-tenant summaries.
- `src/admin/admin.service.ts` — OWNER fan-out across tenants by design.
- `src/community/community.service.ts` — `community_wins` and
  `community_posts` are intentionally cross-tenant reads and are excluded
  from RLS entirely.
- `src/ai/ai-response-cache.service.ts` — `ai_response_cache` is keyed by
  prompt hash, not user; also excluded from RLS.
- `src/health/health.controller.ts:63` — `$queryRaw\`SELECT 1\``. Bypasses
  the extension hook anyway and needs no tenant.

**Two call sites need `withTenantTransaction()` rather than
`forCurrentTenant()`:** `src/eod/eod.service.ts:92` uses an interactive
`$transaction(async (tx) => ...)`, which bypasses the `$allOperations` hook.
Any new interactive transaction has the same problem.

**Acceptance:**
- Existing per-module tests still pass unchanged. If a test needed editing to
  accommodate the conversion, that is a signal the conversion changed
  behaviour — investigate rather than edit the test.
- Every `prisma.unscoped` call site has a comment naming why it is
  cross-tenant. `grep -rn "prisma.unscoped" src/` is the audit surface.
- A grep for `this.prisma.<model>` in request-path services returns nothing
  that is not on the exclusion list above.

**Risk:** low per module, because RLS is still not enforcing. A missed
conversion is invisible until slice 3, which is the argument for finishing
slice 2 completely before starting slice 3.

## Slice 3 — flip the runtime role to non-BYPASSRLS

**Goal:** make the policies actually constrain the application.

This is the one-way door. Until this lands, RLS is documentation. After it
lands, a wrong policy returns zero rows rather than someone else's rows —
which is the correct failure direction, but is still an outage.

**Work:**
1. Create a dedicated application role with `NOBYPASSRLS NOSUPERUSER` and the
   same table grants the live `rls_probe` test role gets. This is an operator
   action against the database, **not** a migration statement. Changing role
   attributes requires superuser, which Supabase's `postgres` role does not
   have — a migration that tried would abort mid-deploy with
   `42501: must be superuser to change bypassrls attribute`. Slice 1
   originally carried an `ALTER ROLE service_role BYPASSRLS` for this reason
   and it was removed.
2. Point `DATABASE_URL` at it behind a flag so revert is a secret change and
   a restart, not a `DROP POLICY`.
3. Remove the fail-closed precondition from
   `prisma/migrations/20260729000000_rls_tenant_isolation/migration.sql`.
   That check exists to stop the migration being applied by a role it would
   lock out; once the deploying role legitimately does not bypass RLS, the
   check is the thing that is wrong. **It cannot be removed before this
   slice** — doing so early removes the guard that makes slice 1 honest.
4. Audit every `SUPABASE_SERVICE_ROLE_KEY` path. Supabase's service role
   bypasses RLS by definition, so anything going through the Supabase client
   rather than Prisma is unaffected by this flip and needs its own review.

**Acceptance:**
- `test/rls-live.spec.ts` passes with the *application* role, not just the
  purpose-built probe role.
- Full request-path smoke against a seeded two-tenant database: every read
  returns the caller's rows and only those.
- Documented revert: flip the flag, restart, confirm reads recover.

**Prerequisite:** slice 2 complete. Flipping the role while services still
use the unscoped client turns every unconverted read into an empty result.

## Ledger repair — duplicate migration timestamps

**Defect:** `20260423000000_baseline` and `20260423000000_init` share a
timestamp and both run
`CREATE TYPE "Role" AS ENUM ('coach', 'student')`. Prisma sorts
lexicographically, so on a **fresh** database `_baseline` applies and `_init`
then aborts:

```
Error: P3018 ... Database error code: 42710 ... type "Role" already exists
```

**Blast radius:** production is unaffected — both are already recorded in
`_prisma_migrations`, so neither is re-run. What is broken is rebuilding from
empty, which means:

- disaster recovery cannot restore schema from the ledger,
- a new environment cannot be stood up with `migrate deploy`,
- CI's `rls-live` job has to reach the production-equivalent state with
  `db push` plus `migrate resolve --applied` before it can run
  `migrate deploy` at all,
- and this is now more load-bearing than it was, because `release.sh` no
  longer papers over migration failures with `db push`.

CI does now apply the RLS migration through `prisma migrate deploy` rather
than `psql -f`, so the specific migration this ladder introduces is proven
deployable. What remains unproven is a build from empty.

**Why it is not fixed here:** the fix rewrites migrations that are already
applied. Prisma stores a checksum per migration, so editing either file makes
production's ledger report a mismatch on the next deploy. That is a
production-touching change and needs its own PR and its own rollback plan.

**Sketch of the fix** (to be validated against a production clone before
anyone runs it on production):
1. Reproduce on a clone: `pg_dump` production schema, restore, confirm
   `migrate deploy` is clean there (it should be — everything is applied).
2. Give `_init` a strictly later timestamp, or make its `CREATE TYPE`
   idempotent with a `pg_type` existence guard. The guard is smaller and does
   not renumber the ledger, which makes it the better first attempt.
3. Recompute checksums and reconcile production with
   `prisma migrate resolve --applied` for the edited entry.
4. Prove it: create an empty database, run `migrate deploy`, confirm the
   schema matches `schema.prisma` and that the RLS migration applies on top.
   That last step is the acceptance criterion — it is the thing that has
   never worked.

**Acceptance:** `migrate deploy` succeeds against an empty database, and
`migrate status` is clean against a production clone. Once true, CI's
`rls-live` job should drop its `db push` and `migrate resolve --applied`
scaffolding and run `migrate deploy` alone against an empty container.
