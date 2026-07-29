# Multi-tenant isolation: how it is enforced

## Where the trust boundaries are

The backend is a single Postgres database serving three roles:

- **owner** — admin / founder; reads anything, writes anything.
- **coach** — reads their own roster's student data, writes coach-keyed
  resources (notes, templates, alerts).
- **student** — reads and writes their own user-keyed data.

There are five enforcement layers, in order:

1. **JwtAuthGuard** (global) — verifies the Supabase JWT, hydrates
   `request.user = { id, role, coach_id }`. Any route without `@Public()`
   that doesn't get a valid JWT is rejected with `UNAUTHENTICATED`.
2. **TenantGuard** (global) — students whose route param `:userId` doesn't
   match `request.user.id` are rejected with `TENANT_VIOLATION`. Owners /
   coaches pass through; coach-row scoping happens at layer 3.
3. **OwnsStudentGuard** (route-level, applied to coach routes that take a
   student id) — coach can only act on a student where
   `student.coach_id === user.id`. Owner bypass.
4. **Service-layer guardrails** (`src/common/tenancy.ts`,
   `src/auth/scope.ts`) — `assertOwnsRecord`, `assertCoachOwnsRecord`,
   `scopeToSelf`, `scopeToCoach`. Any service method that loads a row by
   primary key and then mutates it should call the matching assertion
   between the read and the write. This is belt-and-suspenders; the route
   guards already cover the common case.
5. **Postgres RLS** — policies on 20 user-keyed tables compare `user_id`
   against the transaction-local `app.current_user_id` GUC. See
   "Database layer: Postgres RLS" below for what is and is not live yet.

## Why service-layer guardrails matter even with route guards

A route guard sees the URL. It does not see the body. If a controller takes
a body field like `account_id` and the service trusts it, the route guard
won't catch a request that has a valid `:userId` route param but an
`account_id` belonging to someone else.

The fix isn't a new guard — it's: the service does
`prisma.financialAccount.findUnique({ where: { id } })`, then
`assertOwnsRecord(user, account)`, then mutates. That pattern already lives
in `accounts.service.ts`, `accountability.service.ts`,
`coach.service.ts`, etc.; the new helpers in `src/common/tenancy.ts`
formalize it so future services don't have to reinvent it.

Tests live in `test/tenancy.spec.ts` and pin down:

- owner bypass works for both user- and coach-keyed records,
- a student cannot touch another student's row,
- a coach cannot touch a student's record through the user-keyed path
  (they must go through the coach service, which uses `coach_id` scoping),
- a null record yields a generic Forbidden instead of leaking existence.

## Database layer: Postgres RLS

RLS is enabled and forced on 20 user-keyed tables by
`prisma/migrations/20260729000000_rls_tenant_isolation/migration.sql`. It
pushes the same enforcement *into* the database, so a service bug (a
forgotten `where: { user_id }`) cannot leak another tenant's rows.

### How the principal reaches Postgres

Policies compare `user_id` against `app.current_user_id()`, a `STABLE`
function that reads the `app.current_user_id` GUC:

```sql
CREATE OR REPLACE FUNCTION app.current_user_id() RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT NULLIF(current_setting('app.current_user_id', true), '')
$$;
```

Two pieces populate that GUC:

1. **`TenantContextInterceptor`** (`src/common/interceptors/`) binds
   `{ userId, role }` to an `AsyncLocalStorage` for the life of the request.
2. **`PrismaService.forTenant(userId)`** returns a client whose every model
   operation is wrapped in `$transaction([set_config(...), query])`.

Both details are load-bearing and neither is obvious:

- **It is an interceptor, not middleware.** Nest runs middleware *before*
  guards, so `request.user` is still undefined at middleware time. The
  previous `RlsContextMiddleware` read `req.user?.id` there and therefore
  never set a context at all — it was a no-op for its entire lifetime.
  Interceptors run after the guard chain, so `JwtAuthGuard` has already
  attached the principal.
- **The interceptor subscribes inside the ALS scope.** `next.handle()` is
  deferred: the route handler does not run until something subscribes, which
  happens after `intercept()` has returned and the scope has closed. Hence
  the explicit `new Observable(subscriber => runWithTenant(...))` wrapper
  rather than the obvious `runWithTenant(p, () => next.handle())`.
- **`set_config`'s third argument is `true`.** That scopes the setting to the
  surrounding transaction, so Postgres discards it on COMMIT or ROLLBACK. The
  session-scoped form (`false`, what the old middleware used) survives on the
  connection and hands the previous request's identity to whichever request
  borrows it next.
- **The `set_config` and the query are batched into one `$transaction([...])`.**
  That is what guarantees they land on the same pooled connection. Issued as
  two statements the pool is free to route them to different backends, which
  was the other half of the old bug.

### What is not covered

`$queryRaw` / `$executeRaw` called directly on the client, and interactive
`$transaction(async (tx) => ...)` callbacks, both bypass the `$allOperations`
hook. Use `withTenantTransaction()` for raw or multi-statement work.

Genuinely cross-tenant work (schedulers, admin fan-out, federation
summaries) goes through `prisma.unscoped`, named so an audit can grep every
call site that intentionally runs without a tenant GUC.

### The migration is fail-closed

The precondition aborts the migration when `current_user` does **not** bypass
RLS. The direction is counter-intuitive, so the reasoning matters.

`migrate deploy` runs from the Fly release_command against the same
`DATABASE_URL` the runtime uses, so `current_user` during the migration is the
role the app will connect as. Slice 2 has not landed: most services still call
`prisma.<model>` directly, so no tenant GUC is set on the transactions
carrying real traffic. If the connecting role were subject to these policies
today, `app.current_user_id()` would be NULL on every one of those queries and
every read would return zero rows.

So the check is not "prove RLS constrains you". It is "refuse to hand a loaded
gun to a process that is standing in front of it". Applying policies as a role
they would immediately lock out is never what an operator meant.

The corollary is the honest one: today these policies protect against direct
Studio / dashboard / anon-key access, not against a service-layer bug. Slice 3
in `RLS-LADDER.md` is where the runtime role flips to non-BYPASSRLS and this
precondition is removed, in that order, in its own PR.

The migration alters no role attributes. An earlier draft ran
`ALTER ROLE service_role BYPASSRLS`; Postgres restricts that attribute to
superusers and Supabase's `postgres` role is not one, so it would have aborted
the migration against the real production database. It was also redundant —
Supabase provisions `service_role` with BYPASSRLS, and Prisma connects as
`postgres`.

Grants to the Supabase roles (`service_role`, `anon`, `authenticated`) cover
only the `app` schema this migration creates, and are wrapped in `pg_roles`
existence guards so the migration also applies to a vanilla Postgres in CI,
where those roles do not exist.

### The migration is exercised by `migrate deploy`, not just `psql`

CI's `rls-live` job brings a throwaway container to the state production is
already in — schema materialised with `db push`, every prior migration marked
with `migrate resolve --applied` — and then applies this migration with
`prisma migrate deploy`, the same command the release_command runs. It asserts
the `_prisma_migrations` row is present and unrolled-back, and that a second
`migrate deploy` is a clean no-op.

The `db push` and `resolve` scaffolding is there because `migrate deploy`
still cannot build this schema from empty; see the duplicate-timestamp defect
in the ladder. What it removes is the gap where the one migration this PR adds
had never been applied by the command that will apply it in production.

### Excluded tables

`community_wins`, `community_posts`, and `ai_response_cache` are deliberately
not covered. The first two are intentionally cross-tenant reads; the third is
keyed by prompt hash, not by user.

### Tests

`test/rls-live.spec.ts` runs against a real Postgres and skips when
`RLS_TEST_DATABASE_URL` is unset, so the default `npm test` stays hermetic.
CI wires it up in the `rls-live` job.

Mocks cannot verify a policy, and neither can the application role — it
bypasses RLS by definition. The suite therefore creates a dedicated
`rls_probe` role with `NOBYPASSRLS NOSUPERUSER` and connects as that, with
`connection_limit=1` so every query provably reuses one backend and the
pool-leak assertions are deterministic.

It covers cross-tenant `findUnique` / `findMany` / `create` / `updateMany` /
`deleteMany` denial, derived ownership through `account_balance_logs`, the
no-context case, GUC clearing after each operation, interleaved concurrent
tenants, and a regression pin that demonstrates the session-scoped
`set_config` leak the old middleware shipped.

## Follow-on ladder

Full briefs, including the per-call-site exclusion list for slice 2, are in
`RLS-LADDER.md`. Summary:

This is slice 1. It lands the mechanism, the real migration path, and the
live proof. It does **not** yet make RLS the enforcing layer in production,
because two remaining steps are one-way doors that each deserve their own
review.

**Slice 2 — route services through the tenant-scoped client.**
Roughly 30 services still call `prisma.<model>` directly rather than
`prisma.forCurrentTenant().<model>`. Until they are converted, the policies
are correct but the runtime does not exercise them. Convert per module,
leaning on the existing per-module tests, and use `prisma.unscoped`
explicitly wherever cross-tenant access is genuinely intended.

**Slice 3 — flip the runtime role to non-BYPASSRLS.**
The application currently connects as a role that bypasses RLS, so the
policies do not constrain it. Flipping that is the step that actually turns
the control on, and it is the step that can black-hole every read if a
policy is wrong. It should land alone, behind a flag, after slice 2 has
soaked. The migration's fail-closed precondition is also removed here, since
by then the deploying role legitimately no longer bypasses RLS.

**Ledger repair — duplicate migration timestamps.**
`20260423000000_baseline` and `20260423000000_init` share a timestamp and
both run `CREATE TYPE "Role"`. They sort adjacently, so `prisma migrate
deploy` aborts with `42710 type "Role" already exists` on any *fresh*
database. Production is unaffected (both are already recorded as applied),
but the ledger cannot rebuild from empty, which blocks disaster recovery and
forces CI to use `db push` plus explicit SQL. Repairing it means rewriting
already-applied migrations, so it needs its own PR with a
`migrate resolve` plan — see RUNBOOK.md.

## Status today

- HTTP layer: JwtAuthGuard + TenantGuard + OwnsStudentGuard + ClientCoachLinkedGuard.
- Service layer: `assertOwnsRecord` / `assertCoachOwnsRecord` / `scopeToSelf` / `scopeToCoach`.
- DB layer (RLS): policies applied and proven by live tests; **not yet
  enforcing in production** because the runtime role still bypasses RLS
  (slice 3) and most services still use the unscoped client (slice 2).

The combination of HTTP + service layer is what protects production today.

## Cross-app federation surface (`/api/admin/federation/*`)

The unified TGP admin console is hosted in the **fitness** backend; this
finance backend exposes a read-only federation surface that the console
fans into. The trust boundary for that surface is **not** the per-user
JWT — the fitness backend never has a finance-side user JWT to forward.
Instead:

- A new `ServiceTokenGuard` checks
  `Authorization: Bearer <FEDERATION_SERVICE_TOKEN>` with a
  constant-time comparison and a 32-char minimum on the env value.
- Routes are `@Public()` so the global `JwtAuthGuard` does not also
  attempt to verify a Supabase JWT.
- If `FEDERATION_SERVICE_TOKEN` is unset on the deployment, every
  federation request returns `503 FEDERATION_DISABLED`. An
  unconfigured deploy fails closed.
- The federation surface is read-only summaries (no per-account
  balances, no individual EOD text, no AI insight text). Any mutation
  goes through the user-JWT path on `/api/admin/*` (OWNER-gated).

Identity mapping between finance and fitness is **email-only**
(case-insensitive) today. Limitations and the planned migration to a
shared `shared_identity_id` are documented in
`backend/src/admin/README.md`.

Fitness-side admin routes still require an OWNER user JWT on the
fitness backend. The federation surface here is just the data
provider; access control on the console UI is enforced by the fitness
side.
