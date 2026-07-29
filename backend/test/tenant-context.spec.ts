import { CallHandler, ExecutionContext } from '@nestjs/common';
import { defer, firstValueFrom, of } from 'rxjs';
import { TenantContextInterceptor } from '../src/common/interceptors/tenant-context.interceptor';
import { getTenantPrincipal, requireTenantPrincipal, runWithTenant } from '../src/common/tenant-context';

type MaybeUser = { id?: string | null; role?: string | null } | null | undefined;

function httpContext(user: MaybeUser): ExecutionContext {
  return {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as unknown as ExecutionContext;
}

/**
 * `defer` reproduces how Nest actually invokes a route handler: the factory
 * does not run until something subscribes, which happens after `intercept`
 * has already returned. An interceptor that merely calls `storage.run()`
 * around `next.handle()` loses the context here.
 */
function deferredHandler(record: (principal: ReturnType<typeof getTenantPrincipal>) => void): CallHandler {
  return {
    handle: () =>
      defer(async () => {
        await new Promise((resolve) => setImmediate(resolve));
        record(getTenantPrincipal());
        return 'ok';
      }),
  };
}

describe('tenant context', () => {
  describe('requireTenantPrincipal', () => {
    it('throws when no principal is bound', () => {
      expect(() => requireTenantPrincipal()).toThrow(/No tenant principal bound/);
    });

    it('returns the principal inside runWithTenant', () => {
      const principal = { userId: 'user-1', role: 'student' };
      expect(runWithTenant(principal, () => requireTenantPrincipal())).toEqual(principal);
    });
  });

  describe('TenantContextInterceptor', () => {
    const interceptor = new TenantContextInterceptor();

    it('exposes the principal while the deferred handler runs', async () => {
      let seen: ReturnType<typeof getTenantPrincipal>;
      const handler = deferredHandler((p) => {
        seen = p;
      });

      await firstValueFrom(interceptor.intercept(httpContext({ id: 'user-1', role: 'coach' }), handler));

      expect(seen).toEqual({ userId: 'user-1', role: 'coach' });
    });

    it('leaves no principal bound after the request completes', async () => {
      await firstValueFrom(
        interceptor.intercept(httpContext({ id: 'user-1', role: 'student' }), deferredHandler(() => undefined)),
      );
      expect(getTenantPrincipal()).toBeUndefined();
    });

    it('keeps concurrent requests isolated', async () => {
      const seen: Record<string, string | undefined> = {};
      const run = (id: string) =>
        firstValueFrom(
          interceptor.intercept(
            httpContext({ id, role: 'student' }),
            deferredHandler((p) => {
              seen[id] = p?.userId;
            }),
          ),
        );

      await Promise.all([run('user-a'), run('user-b'), run('user-c')]);

      expect(seen).toEqual({ 'user-a': 'user-a', 'user-b': 'user-b', 'user-c': 'user-c' });
    });

    it('binds nothing for an unauthenticated request', async () => {
      let seen: ReturnType<typeof getTenantPrincipal> = { userId: 'stale', role: null };
      const handler = deferredHandler((p) => {
        seen = p;
      });

      await firstValueFrom(interceptor.intercept(httpContext(undefined), handler));

      expect(seen).toBeUndefined();
    });

    it('defaults a missing role to null rather than dropping the principal', async () => {
      let seen: ReturnType<typeof getTenantPrincipal>;
      const handler = deferredHandler((p) => {
        seen = p;
      });

      await firstValueFrom(interceptor.intercept(httpContext({ id: 'user-1' }), handler));

      expect(seen).toEqual({ userId: 'user-1', role: null });
    });

    it('passes through non-http execution contexts', async () => {
      const context = { getType: () => 'rpc' } as unknown as ExecutionContext;
      const handler: CallHandler = { handle: () => of('rpc-result') };

      await expect(firstValueFrom(interceptor.intercept(context, handler))).resolves.toBe('rpc-result');
    });
  });
});
