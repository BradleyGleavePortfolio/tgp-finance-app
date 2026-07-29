import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The authenticated principal for the in-flight request, as established by
 * JwtAuthGuard and captured by TenantContextInterceptor.
 *
 * `userId` is `users.id` (the app-side UUID), not the Supabase subject claim.
 * RLS policies compare against this value via `app.current_user_id()`.
 */
export type TenantPrincipal = {
  userId: string;
  role: string | null;
};

const storage = new AsyncLocalStorage<TenantPrincipal>();

export function runWithTenant<T>(principal: TenantPrincipal, fn: () => T): T {
  return storage.run(principal, fn);
}

export function getTenantPrincipal(): TenantPrincipal | undefined {
  return storage.getStore();
}

/**
 * Throws when no principal is bound. Call sites that require tenant scoping
 * should fail loudly rather than silently running with a NULL GUC, which
 * under RLS would return an empty result set and look like missing data.
 */
export function requireTenantPrincipal(): TenantPrincipal {
  const principal = storage.getStore();
  if (!principal) {
    throw new Error(
      'No tenant principal bound to this async context. Tenant-scoped database ' +
        'access is only valid inside an authenticated request, or inside an ' +
        'explicit runWithTenant() block for background jobs.',
    );
  }
  return principal;
}
