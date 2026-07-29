import { Injectable, OnModuleInit, OnModuleDestroy, Logger } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { getTenantPrincipal, requireTenantPrincipal } from '../common/tenant-context';

/**
 * The GUC read by the `app.current_user_id()` SQL function that every RLS
 * policy compares against. Changing this string is a breaking change that
 * must land together with a migration that updates the function body.
 */
export const TENANT_GUC = 'app.current_user_id';

export type TenantScopedClient = ReturnType<PrismaService['forTenant']>;

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);

  constructor() {
    super({
      log: process.env.NODE_ENV === 'development' ? ['query', 'error', 'warn'] : ['error'],
    });
  }

  async onModuleInit() {
    await this.$connect();
    this.logger.log('Database connected');
  }

  async onModuleDestroy() {
    await this.$disconnect();
    this.logger.log('Database disconnected');
  }

  /**
   * Returns a Prisma client whose every model operation runs inside a
   * transaction that first sets the tenant GUC **transaction-locally**.
   *
   * The third argument to `set_config` is `true` ("is_local"), which scopes
   * the setting to the surrounding transaction. Postgres discards it on
   * COMMIT or ROLLBACK, so a pooled connection can never hand the previous
   * request's tenant identity to the next borrower. A session-scoped
   * `set_config(..., false)` — what the removed RlsContextMiddleware used —
   * survives on the connection and leaks exactly that way; the behaviour is
   * pinned by test/rls-live.spec.ts.
   *
   * Batching `set_config` and the query into one `$transaction([...])` call
   * is what guarantees they land on the same connection. Issuing the two as
   * separate statements would let the pool route them to different
   * connections, which is the other half of the bug this replaces.
   *
   * Not covered: `$queryRaw`/`$executeRaw` issued directly on this client and
   * interactive `$transaction(async (tx) => ...)` callbacks. Those bypass the
   * `$allOperations` hook. Use `withTenantTransaction()` for raw or
   * multi-statement work.
   */
  forTenant(userId: string) {
    const runScoped = async (operation: Prisma.PrismaPromise<unknown>): Promise<unknown> => {
      const [, result] = await this.$transaction([
        this.$executeRaw`SELECT set_config(${TENANT_GUC}, ${userId}, true)`,
        operation,
      ]);
      return result;
    };

    return this.$extends({
      query: {
        $allModels: {
          $allOperations: ({ args, query }) =>
            runScoped(query(args) as unknown as Prisma.PrismaPromise<unknown>),
        },
      },
    });
  }

  /**
   * Tenant-scoped client for the principal bound to the current request.
   * Throws outside an authenticated async context so a missing principal
   * surfaces as a 500 rather than a silently empty result set under RLS.
   */
  forCurrentTenant(): TenantScopedClient {
    return this.forTenant(requireTenantPrincipal().userId);
  }

  /**
   * Runs `fn` inside a single interactive transaction with the tenant GUC set
   * transaction-locally. Use for raw SQL or multi-statement work that must
   * share one tenant-scoped transaction.
   */
  async withTenantTransaction<T>(
    userId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config(${TENANT_GUC}, ${userId}, true)`;
      return fn(tx);
    });
  }

  /**
   * Escape hatch for genuinely cross-tenant work (schedulers, admin fan-out,
   * federation summaries). Named so that an audit can grep for every call
   * site that intentionally runs without a tenant GUC.
   */
  get unscoped(): PrismaClient {
    return this;
  }

  /** True when an authenticated principal is bound to the current context. */
  hasTenantContext(): boolean {
    return getTenantPrincipal() !== undefined;
  }
}
