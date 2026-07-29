/**
 * Live RLS tests. These run against a real PostgreSQL database with the
 * migrations applied — the policies cannot be verified with mocks.
 *
 * Enable by exporting RLS_TEST_DATABASE_URL pointing at a throwaway database
 * whose role is a superuser (needed to create the non-bypass probe role):
 *
 *   RLS_TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/tgp_rls_test
 *
 * CI wires this up in .github/workflows/ci.yml (job: rls-live). Without the
 * variable the suite skips, so the default `npm test` stays hermetic.
 *
 * Why a dedicated probe role: the application connects with a role that
 * bypasses RLS (Supabase service_role / postgres). Policies are invisible to
 * that role by definition, so asserting denial requires connecting as a role
 * with neither SUPERUSER nor BYPASSRLS.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';

const ADMIN_URL = process.env.RLS_TEST_DATABASE_URL;
const PROBE_ROLE = 'rls_probe';
const PROBE_PASSWORD = 'rls_probe_pw';

const describeLive = ADMIN_URL ? describe : describe.skip;

function buildProbeUrl(adminUrl: string): string {
  const url = new URL(adminUrl);
  url.username = PROBE_ROLE;
  url.password = PROBE_PASSWORD;
  // One connection means every query in this suite provably reuses the same
  // backend, which is what makes the pool-leak assertions deterministic.
  url.searchParams.set('connection_limit', '1');
  url.searchParams.set('pool_timeout', '10');
  return url.toString();
}

async function readGuc(client: PrismaClient): Promise<string | null> {
  const rows = await client.$queryRaw<{ value: string | null }[]>`
    SELECT current_setting('app.current_user_id', true) AS value
  `;
  const value = rows[0]?.value;
  return value === undefined || value === '' ? null : value;
}

describeLive('RLS tenant isolation (live database)', () => {
  let admin: PrismaClient;
  let probe: PrismaService;

  const suffix = Math.random().toString(36).slice(2, 10);
  const tenantA = { id: `rls-a-${suffix}`, accountId: `rls-acct-a-${suffix}`, logId: `rls-log-a-${suffix}` };
  const tenantB = { id: `rls-b-${suffix}`, accountId: `rls-acct-b-${suffix}`, logId: `rls-log-b-${suffix}` };

  beforeAll(async () => {
    admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });

    const databaseName = new URL(ADMIN_URL as string).pathname.replace(/^\//, '');

    // Probe role: LOGIN, explicitly NOBYPASSRLS, not the table owner.
    await admin.$executeRawUnsafe(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${PROBE_ROLE}') THEN
          CREATE ROLE ${PROBE_ROLE} LOGIN PASSWORD '${PROBE_PASSWORD}';
        END IF;
      END $$;
    `);
    await admin.$executeRawUnsafe(`ALTER ROLE ${PROBE_ROLE} NOBYPASSRLS NOSUPERUSER`);
    await admin.$executeRawUnsafe(`GRANT CONNECT ON DATABASE "${databaseName}" TO ${PROBE_ROLE}`);
    await admin.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO ${PROBE_ROLE}`);
    await admin.$executeRawUnsafe(`GRANT USAGE ON SCHEMA app TO ${PROBE_ROLE}`);
    await admin.$executeRawUnsafe(`GRANT EXECUTE ON FUNCTION app.current_user_id() TO ${PROBE_ROLE}`);
    await admin.$executeRawUnsafe(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${PROBE_ROLE}`,
    );

    for (const tenant of [tenantA, tenantB]) {
      await admin.user.create({
        data: {
          id: tenant.id,
          supabase_id: `supabase-${tenant.id}`,
          email: `${tenant.id}@rls.test`,
          name: `RLS ${tenant.id}`,
        },
      });
      await admin.financialAccount.create({
        data: {
          id: tenant.accountId,
          user_id: tenant.id,
          name: `Account ${tenant.id}`,
          account_type: 'checking',
          balance: 100,
        },
      });
      await admin.accountBalanceLog.create({
        data: { id: tenant.logId, account_id: tenant.accountId, balance: 100, date: new Date('2026-07-01') },
      });
    }

    // PrismaService reads DATABASE_URL at construction, so point it at the
    // probe credentials for the lifetime of this suite. This exercises the
    // real production forTenant() code path rather than a reimplementation.
    const originalUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = buildProbeUrl(ADMIN_URL as string);
    probe = new PrismaService();
    await probe.$connect();
    process.env.DATABASE_URL = originalUrl;
  });

  afterAll(async () => {
    if (probe) await probe.$disconnect();
    if (admin) {
      await admin.user.deleteMany({ where: { id: { in: [tenantA.id, tenantB.id] } } });
      await admin.$disconnect();
    }
  });

  it('confirms the probe role cannot bypass RLS', async () => {
    const rows = await probe.$queryRaw<{ bypasses: boolean }[]>`
      SELECT (rolsuper OR rolbypassrls) AS bypasses FROM pg_roles WHERE rolname = current_user
    `;
    expect(rows[0].bypasses).toBe(false);
  });

  describe('cross-tenant denial', () => {
    it('hides another tenant account from a scoped read', async () => {
      const row = await probe
        .forTenant(tenantA.id)
        .financialAccount.findUnique({ where: { id: tenantB.accountId } });
      expect(row).toBeNull();
    });

    it('returns only the caller own accounts from an unfiltered read', async () => {
      const rows = await probe.forTenant(tenantA.id).financialAccount.findMany();
      expect(rows.map((r) => r.id)).toEqual([tenantA.accountId]);
    });

    it('hides another tenant user record', async () => {
      const row = await probe.forTenant(tenantA.id).user.findUnique({ where: { id: tenantB.id } });
      expect(row).toBeNull();
    });

    it('hides balance logs owned through another tenant account', async () => {
      // account_balance_logs has no user_id column; its policy derives
      // ownership through financial_accounts. Worth pinning separately
      // because a broken EXISTS subquery fails open, not closed.
      const row = await probe
        .forTenant(tenantA.id)
        .accountBalanceLog.findUnique({ where: { id: tenantB.logId } });
      expect(row).toBeNull();

      const own = await probe
        .forTenant(tenantA.id)
        .accountBalanceLog.findUnique({ where: { id: tenantA.logId } });
      expect(own?.id).toBe(tenantA.logId);
    });

    it('rejects an insert that would plant a row in another tenant', async () => {
      await expect(
        probe.forTenant(tenantA.id).financialAccount.create({
          data: {
            id: `rls-evil-${suffix}`,
            user_id: tenantB.id,
            name: 'planted',
            account_type: 'checking',
            balance: 1,
          },
        }),
      ).rejects.toThrow(/row-level security/i);
    });

    it('updates zero rows when targeting another tenant', async () => {
      const result = await probe
        .forTenant(tenantA.id)
        .financialAccount.updateMany({ where: { id: tenantB.accountId }, data: { name: 'tampered' } });
      expect(result.count).toBe(0);

      const untouched = await admin.financialAccount.findUnique({ where: { id: tenantB.accountId } });
      expect(untouched?.name).toBe(`Account ${tenantB.id}`);
    });

    it('deletes zero rows when targeting another tenant', async () => {
      const result = await probe
        .forTenant(tenantA.id)
        .financialAccount.deleteMany({ where: { id: tenantB.accountId } });
      expect(result.count).toBe(0);

      const survivor = await admin.financialAccount.findUnique({ where: { id: tenantB.accountId } });
      expect(survivor).not.toBeNull();
    });

    it('denies everything when no tenant context is set', async () => {
      const rows = await probe.financialAccount.findMany();
      expect(rows).toHaveLength(0);
    });
  });

  describe('request and pool isolation', () => {
    it('does not leave the tenant GUC on the connection after the operation', async () => {
      await probe.forTenant(tenantA.id).financialAccount.findMany();

      // connection_limit=1 guarantees this lands on the same backend the
      // scoped query just used. set_config(..., true) is transaction-local,
      // so Postgres discarded it at COMMIT.
      expect(await readGuc(probe)).toBeNull();
    });

    it('does not let one tenant context bleed into the next operation', async () => {
      await probe.forTenant(tenantA.id).financialAccount.findMany();

      const unscoped = await probe.financialAccount.findMany();
      expect(unscoped).toHaveLength(0);

      const asB = await probe.forTenant(tenantB.id).financialAccount.findMany();
      expect(asB.map((r) => r.id)).toEqual([tenantB.accountId]);
    });

    it('keeps interleaved tenants separate on a shared connection', async () => {
      const [a, b] = await Promise.all([
        probe.forTenant(tenantA.id).financialAccount.findMany(),
        probe.forTenant(tenantB.id).financialAccount.findMany(),
      ]);
      expect(a.map((r) => r.id)).toEqual([tenantA.accountId]);
      expect(b.map((r) => r.id)).toEqual([tenantB.accountId]);
    });

    it('scopes withTenantTransaction to the transaction only', async () => {
      const seen = await probe.withTenantTransaction(tenantA.id, async (tx) => {
        const rows = await tx.$queryRaw<{ value: string | null }[]>`
          SELECT current_setting('app.current_user_id', true) AS value
        `;
        return rows[0]?.value ?? null;
      });
      expect(seen).toBe(tenantA.id);
      expect(await readGuc(probe)).toBeNull();
    });

    /**
     * Regression pin for the bug this replaces. The removed
     * RlsContextMiddleware called set_config with is_local=false, which is
     * session-scoped: the value survives the statement and stays on the
     * pooled connection, so the next request to borrow it inherits the
     * previous request's tenant identity. This test demonstrates the leak
     * directly, and fails if anyone reintroduces session-scoped context.
     */
    it('demonstrates that session-scoped set_config leaks across operations', async () => {
      await probe.$executeRaw`SELECT set_config('app.current_user_id', ${tenantA.id}, false)`;

      expect(await readGuc(probe)).toBe(tenantA.id);

      const leaked = await probe.financialAccount.findMany();
      expect(leaked.map((r) => r.id)).toEqual([tenantA.accountId]);

      await probe.$executeRaw`SELECT set_config('app.current_user_id', '', false)`;
      expect(await readGuc(probe)).toBeNull();
    });
  });
});
