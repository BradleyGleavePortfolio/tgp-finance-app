# Common

Shared building blocks used by every feature module: decorators,
filters, interceptors, validators, and the money-conversion helper.

## Layout

```
common/
  decorators/
    current-user.decorator.ts   @CurrentUser() — pulls the request user
    public.decorator.ts         @Public() — opts a route out of JWT auth
    roles.decorator.ts          @Roles('coach', 'owner', ...)
  filters/
    http-exception.filter.ts    Structured error envelope, no stack traces in prod
  interceptors/
    tenant-context.interceptor.ts
                                Binds the authenticated principal to an ALS
                                context for the life of the request
    transform.interceptor.ts    Wraps responses in { data, success, timestamp }
    decimal-to-number.interceptor.ts
                                Converts Prisma.Decimal → Number on outbound
  tenant-context.ts             AsyncLocalStorage store for the request principal
  validators/
    schemas.ts                  Zod schemas shared between mobile and backend
  money.ts                      toN() / toNullableN() — Decimal → Number coercion
```

## Decorators

- **`@Public()`** writes the `isPublic` metadata. The global
  `JwtAuthGuard`, `TenantGuard`, and `ClientCoachLinkedGuard` all
  honor it. Use sparingly — a missing `@Public` is a failure of
  intention, not auth (auth is the default).
- **`@CurrentUser()`** is a parameter decorator that returns the
  hydrated `request.user` (shape defined in `current-user.decorator
  .ts`). Always prefer this over `req.user` casts inside handlers.
- **`@Roles(...)`** writes the `roles` metadata that `RoleGuard`
  reads. OWNER short-circuits to `true` regardless of the listed
  roles, so you don't need to add `'owner'` to every list — it's
  there implicitly.

## Filters / interceptors

- **`HttpExceptionFilter`** — every error response goes through here.
  Serializes to `{ error, code, statusCode }` (no stack trace in
  production). Custom errors thrown anywhere in the codebase that
  follow the `{ error, code }` shape are passed through verbatim.
- **`DecimalToNumberInterceptor`** — runs **before**
  `TransformInterceptor` so the envelope wrap sees plain numbers.
  Walks the response payload and replaces every `Prisma.Decimal`
  with its `.toNumber()` value. Money columns are
  `DECIMAL(14, 2)` ≈ $99T max, well inside JS Number precision
  (2^53 ≈ 9 quadrillion). Lossless. Specifically does not touch
  `Date`, `Buffer`, or any object whose prototype isn't
  `Object.prototype` — those would be mangled by a recursive walk.
- **`TransformInterceptor`** — wraps successful responses in
  `{ data: <body>, success: true, timestamp: <ISO> }`. The mobile
  API client unwraps in its single response interceptor, so
  consumers see the original body.

  It is registered globally with no route exclusions, which means
  `/health`, `/health/deep` and `/system/release-info` are wrapped too.
  Anything reading those endpoints as an operator tool must go through
  `.data`. The deploy workflow's smoke checks got this wrong once —
  reading `release_sha` off the top level, where it is always
  `undefined` — so field extraction now lives in
  `backend/scripts/smoke-extract.js` with `test/smoke-extract.spec.ts`
  pinning both the expressions and the fact that the workflow calls
  them. The fixtures in that suite are built by piping the real
  handlers through this interceptor, so changing the envelope keys
  fails the suite rather than the next deploy.
- **`TenantContextInterceptor`** — registered **first** in
  `app.module.ts`, which makes it the outermost interceptor, so its
  AsyncLocalStorage scope is still open while the route handler runs.
  Reads `request.user` and binds `{ userId, role }` for
  `PrismaService.forCurrentTenant()` to pick up.

  Two things about it are deliberate and easy to break:

  It is an **interceptor, not middleware**. Nest runs middleware before
  guards, so `request.user` is undefined at middleware time. The
  `RlsContextMiddleware` this replaced read it there and was a no-op for
  its whole lifetime.

  It subscribes to `next.handle()` **inside** the ALS scope. Nest defers
  the handler until subscription, which happens after `intercept()`
  returns. The obvious `runWithTenant(p, () => next.handle())` closes the
  scope before the handler ever runs; `test/tenant-context.spec.ts` fails
  if you simplify it back to that.

## Validators

`validators/schemas.ts` exports the Zod schemas shared by the mobile
client (typed off the same imports) and the backend controllers. Add
new schemas here when both ends need the same shape; one-off
backend-only validation can live inline (see `admin.controller.ts`'s
`PromoteSchema`).

## Money helpers

`money.ts` exports two small functions:

```ts
toN(value)         // Prisma.Decimal | number | string | null/undefined → number
toNullableN(value) // same, but returns null for null/undefined
```

Use `toN` whenever you mix Prisma `Decimal` outputs into arithmetic.
The naive code path (`a.balance + 100`) coerces to string and
silently corrupts the result. The reason `toN` exists is to make the
Decimal → Number coercion deliberate and greppable.

## Tenant context

`tenant-context.ts` holds the request principal in an `AsyncLocalStorage`:

- `runWithTenant(principal, fn)` — opens a scope.
- `getTenantPrincipal()` — returns the principal or `undefined`.
- `requireTenantPrincipal()` — throws when there is none, so an unscoped
  database call surfaces as a 500 rather than a silently empty result set
  under RLS.

Background jobs and schedulers have no request, so they have no principal.
They either wrap their work in an explicit `runWithTenant()` block or use
`prisma.unscoped` when the work is genuinely cross-tenant.

See `docs/TENANCY.md` for how this reaches Postgres and what RLS does with it.

## Security & tenancy

The decorators and guards in this folder + `auth/guards/` are the
entire access-control surface. If you find yourself reaching for a
new guard, either extend `OwnsStudentGuard` (for "coach owns target")
or wrap an existing one — don't bypass the global chain.

## Release provenance

`env.ts` treats a production boot with neither `RELEASE_SHA` nor
`RELEASE_VERSION` as fatal. An image that cannot name its own commit cannot
answer "is this security fix actually live?", which makes
`/system/release-info`, Sentry releases, and the deploy smoke check useless
at the moment you most need them. CI supplies it as the `RELEASE_VERSION`
Docker build arg.

## Environment variables

The interceptors read no config. `env.ts` is the exception: it owns
`REQUIRED_ENV_VARS` and the boot-time gate for every other module's config,
including the release-provenance rule above.

## Failure modes

- **`HttpExceptionFilter` swallowing an unexpected error shape** — if
  a service throws a plain `Error` instead of an `HttpException`,
  the filter returns 500 with a generic message. Always throw the
  Nest `HttpException` subclasses (`BadRequestException`,
  `ForbiddenException`, etc.) with the `{ error, code }` payload.
- **`TransformInterceptor` envelope leaking on raw responses** —
  endpoints that need to return a non-JSON response (e.g. file
  download) should return a `StreamableFile` and the interceptor
  passes them through.

## Tests

- `backend/test/transform.interceptor.spec.ts` — envelope shape +
  passthrough for `StreamableFile`.
- `backend/test/decimal-to-number.interceptor.spec.ts` — recursive
  walk + Date / Buffer skip + array handling.
- `backend/test/scope.spec.ts` — `scopeToCoach` (lives in `auth/`
  but is the shared list-query filter).

## Operations

- A change to the response envelope is a contract break with the
  mobile client. `mobile/src/services/api.ts` does the unwrap; both
  sides have to ship together if you ever change the envelope keys.
- Adding a new error code: prefer reusing existing ones
  (`VALIDATION_ERROR`, `FORBIDDEN`, `NOT_FOUND`,
  `RATE_LIMITED`, ...). New codes should be added to the mobile
  `services/api.ts` error map so the UI surfaces friendly copy.
