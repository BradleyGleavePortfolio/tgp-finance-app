import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable } from 'rxjs';
import { runWithTenant } from '../tenant-context';

type RequestWithUser = {
  user?: { id?: string | null; role?: string | null } | null;
};

/**
 * Binds the authenticated principal to an AsyncLocalStorage context that stays
 * active for the whole route handler.
 *
 * Why an interceptor and not middleware: Nest runs middleware BEFORE guards,
 * so `request.user` is not populated yet at middleware time. The previous
 * RlsContextMiddleware read `req.user?.id` from middleware and therefore
 * always saw `undefined` — it never set a tenant context at all. Interceptors
 * run after the guard chain, so JwtAuthGuard has already attached the user.
 *
 * Why the manual Observable: `next.handle()` is deferred. Calling it inside
 * `storage.run()` is not enough, because the route handler does not execute
 * until something subscribes, which happens after `intercept` has returned
 * and the ALS scope has closed. Subscribing *inside* the scope is what makes
 * the principal visible to the handler and everything it awaits.
 *
 * This only records the principal. The GUC that RLS policies read is set
 * transaction-locally by PrismaService.forTenant(), so the value is scoped to
 * a single transaction on a single pooled connection and cannot bleed into
 * the next request that borrows that connection.
 */
@Injectable()
export class TenantContextInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') {
      return next.handle();
    }

    const request = context.switchToHttp().getRequest<RequestWithUser>();
    const userId = request?.user?.id;

    if (!userId) {
      return next.handle();
    }

    const principal = { userId, role: request.user?.role ?? null };

    return new Observable((subscriber) =>
      runWithTenant(principal, () => next.handle().subscribe(subscriber)),
    );
  }
}
