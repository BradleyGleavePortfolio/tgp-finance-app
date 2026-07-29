-- Row-Level Security for finance tenant tables.
--
-- This supersedes prisma/migrations/rls_finance_backend.sql, which sat outside
-- any migration directory and was therefore never applied by
-- `prisma migrate deploy`. The policies it described did not exist in any
-- database.
--
-- Tenant identity comes from the GUC `app.current_user_id`, set
-- transaction-locally by PrismaService.forTenant() (see
-- backend/src/prisma/prisma.service.ts). Prisma UUIDs are TEXT in this schema,
-- so policies compare TEXT rather than casting to uuid.

BEGIN;

-- 0) Precondition: fail the migration (and therefore the deploy) rather than
--    locking the application out of its own data.
--
--    `migrate deploy` runs from the Fly release_command with the same
--    DATABASE_URL the runtime uses, so `current_user` here is the role the app
--    will connect as. If that role does not bypass RLS, enabling these
--    policies while services still issue unscoped queries would make every
--    read return zero rows and every write fail — a total outage that looks
--    like data loss.
--
--    Until the service layer is migrated onto PrismaService.forTenant()
--    (tracked as the follow-on PR in backend/docs/TENANCY.md), RLS is
--    defense-in-depth against direct Studio/dashboard/anon-key access, not the
--    primary control for app traffic. Removing this guard is the explicit,
--    reviewed step that flips it into the primary control.
DO $$
DECLARE
  bypasses_rls boolean;
BEGIN
  SELECT rolsuper OR rolbypassrls
    INTO bypasses_rls
    FROM pg_roles
   WHERE rolname = current_user;

  IF NOT COALESCE(bypasses_rls, false) THEN
    RAISE EXCEPTION
      'RLS migration aborted: role % does not bypass RLS. Enabling these policies now would lock the application out of every table because services do not yet route through PrismaService.forTenant(). See backend/docs/TENANCY.md.',
      current_user;
  END IF;
END $$;

-- 1) This migration deliberately does NOT alter any role's attributes.
--
--    An earlier draft ran `ALTER ROLE service_role BYPASSRLS` under a
--    role-existence guard. Postgres restricts the BYPASSRLS attribute to
--    superusers, and Supabase's `postgres` role is not one, so on the actual
--    production database that statement raises
--    `42501: must be superuser to change bypassrls attribute` and aborts the
--    whole migration — and therefore the deploy.
--
--    It was also unnecessary. Supabase provisions `service_role` with
--    BYPASSRLS already, and it is not the role Prisma connects as; DATABASE_URL
--    points at `postgres`. The statement could only ever be a no-op or an
--    error.
--
--    Changing which role the application connects as, and its RLS attributes,
--    is slice 3 in backend/docs/RLS-LADDER.md. It is an operator action on the
--    database, not something a migration should do to itself mid-deploy.
CREATE SCHEMA IF NOT EXISTS app;

CREATE OR REPLACE FUNCTION app.current_user_id()
RETURNS text
LANGUAGE sql
STABLE
SET search_path = pg_catalog
AS $$
  SELECT NULLIF(current_setting('app.current_user_id', true), '')
$$;

COMMENT ON FUNCTION app.current_user_id() IS
  'Returns the authenticated users.id from the transaction-local GUC app.current_user_id, set by PrismaService.forTenant(). NULL means no tenant context, which denies every policy below.';

-- 2) Enable and force RLS on tenant-owned tables.
--
--    Deliberately excluded: community_wins, community_posts (shared community
--    content, readable across tenants by design) and ai_response_cache (a
--    content-addressed cache with no tenant column).
ALTER TABLE "users" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "users" FORCE ROW LEVEL SECURITY;
ALTER TABLE "financial_accounts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "financial_accounts" FORCE ROW LEVEL SECURITY;
ALTER TABLE "account_balance_logs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "account_balance_logs" FORCE ROW LEVEL SECURITY;
ALTER TABLE "coach_messages" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "coach_messages" FORCE ROW LEVEL SECURITY;
ALTER TABLE "financial_profiles" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "financial_profiles" FORCE ROW LEVEL SECURITY;
ALTER TABLE "eod_submissions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "eod_submissions" FORCE ROW LEVEL SECURITY;
ALTER TABLE "what_if_scenarios" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "what_if_scenarios" FORCE ROW LEVEL SECURITY;
ALTER TABLE "milestone_unlocks" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "milestone_unlocks" FORCE ROW LEVEL SECURITY;
ALTER TABLE "notification_preferences" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "notification_preferences" FORCE ROW LEVEL SECURITY;
ALTER TABLE "habit_logs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "habit_logs" FORCE ROW LEVEL SECURITY;
ALTER TABLE "push_logs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "push_logs" FORCE ROW LEVEL SECURITY;
ALTER TABLE "spending_dna_reports" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "spending_dna_reports" FORCE ROW LEVEL SECURITY;
ALTER TABLE "user_preferences" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "user_preferences" FORCE ROW LEVEL SECURITY;
ALTER TABLE "ai_request_logs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ai_request_logs" FORCE ROW LEVEL SECURITY;
ALTER TABLE "coach_profiles" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "coach_profiles" FORCE ROW LEVEL SECURITY;
ALTER TABLE "coach_notes" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "coach_notes" FORCE ROW LEVEL SECURITY;
ALTER TABLE "program_templates" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "program_templates" FORCE ROW LEVEL SECURITY;
ALTER TABLE "client_assignments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "client_assignments" FORCE ROW LEVEL SECURITY;
ALTER TABLE "invite_codes" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "invite_codes" FORCE ROW LEVEL SECURITY;
ALTER TABLE "coach_promotion_audits" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "coach_promotion_audits" FORCE ROW LEVEL SECURITY;

-- 3) Policies. Every one denies when app.current_user_id() IS NULL, because
--    `column = NULL` is NULL, which RLS treats as false.

-- User identity rows are private; a non-bypass role only sees its own record.
DROP POLICY IF EXISTS "users_self_access" ON "users";
CREATE POLICY "users_self_access" ON "users"
  FOR ALL TO public
  USING ("id" = app.current_user_id())
  WITH CHECK ("id" = app.current_user_id());

-- Financial accounts are the core account/balance records, isolated by user_id.
DROP POLICY IF EXISTS "financial_accounts_owner_access" ON "financial_accounts";
CREATE POLICY "financial_accounts_owner_access" ON "financial_accounts"
  FOR ALL TO public
  USING ("user_id" = app.current_user_id())
  WITH CHECK ("user_id" = app.current_user_id());

-- Balance logs inherit ownership from their parent account; the table has no
-- user_id column of its own.
DROP POLICY IF EXISTS "account_balance_logs_owner_access" ON "account_balance_logs";
CREATE POLICY "account_balance_logs_owner_access" ON "account_balance_logs"
  FOR ALL TO public
  USING (EXISTS (
    SELECT 1 FROM "financial_accounts" fa
    WHERE fa."id" = "account_balance_logs"."account_id"
      AND fa."user_id" = app.current_user_id()
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM "financial_accounts" fa
    WHERE fa."id" = "account_balance_logs"."account_id"
      AND fa."user_id" = app.current_user_id()
  ));

-- Coach/client messages are private to the two thread participants.
DROP POLICY IF EXISTS "coach_messages_participant_access" ON "coach_messages";
CREATE POLICY "coach_messages_participant_access" ON "coach_messages"
  FOR ALL TO public
  USING ("sender_id" = app.current_user_id() OR "recipient_id" = app.current_user_id())
  WITH CHECK ("sender_id" = app.current_user_id() OR "recipient_id" = app.current_user_id());

-- Financial profiles carry income, tax, and net-worth detail.
DROP POLICY IF EXISTS "financial_profiles_owner_access" ON "financial_profiles";
CREATE POLICY "financial_profiles_owner_access" ON "financial_profiles"
  FOR ALL TO public
  USING ("user_id" = app.current_user_id())
  WITH CHECK ("user_id" = app.current_user_id());

-- End-of-day submissions include account snapshots and AI insights.
DROP POLICY IF EXISTS "eod_submissions_owner_access" ON "eod_submissions";
CREATE POLICY "eod_submissions_owner_access" ON "eod_submissions"
  FOR ALL TO public
  USING ("user_id" = app.current_user_id())
  WITH CHECK ("user_id" = app.current_user_id());

-- What-if scenarios contain personal financial planning assumptions.
DROP POLICY IF EXISTS "what_if_scenarios_owner_access" ON "what_if_scenarios";
CREATE POLICY "what_if_scenarios_owner_access" ON "what_if_scenarios"
  FOR ALL TO public
  USING ("user_id" = app.current_user_id())
  WITH CHECK ("user_id" = app.current_user_id());

-- Milestone unlocks are per-user progress markers.
DROP POLICY IF EXISTS "milestone_unlocks_owner_access" ON "milestone_unlocks";
CREATE POLICY "milestone_unlocks_owner_access" ON "milestone_unlocks"
  FOR ALL TO public
  USING ("user_id" = app.current_user_id())
  WITH CHECK ("user_id" = app.current_user_id());

-- Notification preferences include push tokens and messaging toggles.
DROP POLICY IF EXISTS "notification_preferences_owner_access" ON "notification_preferences";
CREATE POLICY "notification_preferences_owner_access" ON "notification_preferences"
  FOR ALL TO public
  USING ("user_id" = app.current_user_id())
  WITH CHECK ("user_id" = app.current_user_id());

-- Habit logs are per-user behavioural records.
DROP POLICY IF EXISTS "habit_logs_owner_access" ON "habit_logs";
CREATE POLICY "habit_logs_owner_access" ON "habit_logs"
  FOR ALL TO public
  USING ("user_id" = app.current_user_id())
  WITH CHECK ("user_id" = app.current_user_id());

-- Push logs contain notification content and delivery errors for one user.
DROP POLICY IF EXISTS "push_logs_owner_access" ON "push_logs";
CREATE POLICY "push_logs_owner_access" ON "push_logs"
  FOR ALL TO public
  USING ("user_id" = app.current_user_id())
  WITH CHECK ("user_id" = app.current_user_id());

-- Spending DNA reports summarise personal financial behaviour.
DROP POLICY IF EXISTS "spending_dna_reports_owner_access" ON "spending_dna_reports";
CREATE POLICY "spending_dna_reports_owner_access" ON "spending_dna_reports"
  FOR ALL TO public
  USING ("user_id" = app.current_user_id())
  WITH CHECK ("user_id" = app.current_user_id());

-- User preferences are tenant-specific product settings.
DROP POLICY IF EXISTS "user_preferences_owner_access" ON "user_preferences";
CREATE POLICY "user_preferences_owner_access" ON "user_preferences"
  FOR ALL TO public
  USING ("user_id" = app.current_user_id())
  WITH CHECK ("user_id" = app.current_user_id());

-- AI request logs are per-user rate-limit/audit records.
DROP POLICY IF EXISTS "ai_request_logs_owner_access" ON "ai_request_logs";
CREATE POLICY "ai_request_logs_owner_access" ON "ai_request_logs"
  FOR ALL TO public
  USING ("user_id" = app.current_user_id())
  WITH CHECK ("user_id" = app.current_user_id());

-- Coach profiles are managed by the coach represented by user_id.
DROP POLICY IF EXISTS "coach_profiles_owner_access" ON "coach_profiles";
CREATE POLICY "coach_profiles_owner_access" ON "coach_profiles"
  FOR ALL TO public
  USING ("user_id" = app.current_user_id())
  WITH CHECK ("user_id" = app.current_user_id());

-- Coach notes are shared only between the coach author and the student subject.
DROP POLICY IF EXISTS "coach_notes_coach_or_student_access" ON "coach_notes";
CREATE POLICY "coach_notes_coach_or_student_access" ON "coach_notes"
  FOR ALL TO public
  USING ("coach_id" = app.current_user_id() OR "student_id" = app.current_user_id())
  WITH CHECK ("coach_id" = app.current_user_id() OR "student_id" = app.current_user_id());

-- Program templates are coach-owned resources.
DROP POLICY IF EXISTS "program_templates_coach_owner_access" ON "program_templates";
CREATE POLICY "program_templates_coach_owner_access" ON "program_templates"
  FOR ALL TO public
  USING ("coach_id" = app.current_user_id())
  WITH CHECK ("coach_id" = app.current_user_id());

-- Client assignments are visible to both the coach and the assigned client.
DROP POLICY IF EXISTS "client_assignments_coach_or_client_access" ON "client_assignments";
CREATE POLICY "client_assignments_coach_or_client_access" ON "client_assignments"
  FOR ALL TO public
  USING ("coach_id" = app.current_user_id() OR "client_id" = app.current_user_id())
  WITH CHECK ("coach_id" = app.current_user_id() OR "client_id" = app.current_user_id());

-- Invite codes are coach-owned; anonymous redemption goes through the
-- service-role API path, which bypasses RLS.
DROP POLICY IF EXISTS "invite_codes_coach_owner_access" ON "invite_codes";
CREATE POLICY "invite_codes_coach_owner_access" ON "invite_codes"
  FOR ALL TO public
  USING ("coach_id" = app.current_user_id())
  WITH CHECK ("coach_id" = app.current_user_id());

-- Promotion audit rows are visible only to the subject of the attempt.
DROP POLICY IF EXISTS "coach_promotion_audits_owner_access" ON "coach_promotion_audits";
CREATE POLICY "coach_promotion_audits_owner_access" ON "coach_promotion_audits"
  FOR ALL TO public
  USING ("user_id" = app.current_user_id())
  WITH CHECK ("user_id" = app.current_user_id());

-- 4) Grants, scoped to the one thing this migration creates: the `app` schema.
--
--    USAGE on a freshly created schema is not granted to anyone, so without
--    these the Supabase roles cannot resolve app.current_user_id() and every
--    policy above raises instead of evaluating. EXECUTE is granted to PUBLIC
--    by default but is spelled out so a future REVOKE ... FROM PUBLIC does not
--    silently break the policies.
--
--    Each statement is guarded on role existence so the migration also applies
--    cleanly to a vanilla Postgres (CI, local dev), where these roles do not
--    exist.
--
--    Deliberately no grants on schema `public`. An earlier draft added
--    `GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role` and friends.
--    Supabase already grants those at project creation, so the statements were
--    no-ops there and skipped everywhere else — but they made the rollback
--    dishonest, because a REVOKE in down.sql would have stripped privileges
--    this migration never granted.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT USAGE ON SCHEMA app TO service_role;
    GRANT EXECUTE ON FUNCTION app.current_user_id() TO service_role;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    GRANT USAGE ON SCHEMA app TO anon;
    GRANT EXECUTE ON FUNCTION app.current_user_id() TO anon;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    GRANT USAGE ON SCHEMA app TO authenticated;
    GRANT EXECUTE ON FUNCTION app.current_user_id() TO authenticated;
  END IF;
END $$;

COMMIT;
