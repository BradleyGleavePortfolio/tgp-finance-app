-- Manual rollback for 20260729000000_rls_tenant_isolation.
--
-- Prisma Migrate does not run down.sql automatically. Apply by hand:
--   psql "$DATABASE_URL" -f prisma/migrations/20260729000000_rls_tenant_isolation/down.sql
--   npx prisma migrate resolve --rolled-back 20260729000000_rls_tenant_isolation
--
-- Scope of the rollback. The up-migration creates exactly four kinds of
-- object, and this file removes all four:
--
--   1. 20 policies                       -> DROP POLICY
--   2. RLS enabled + forced on 20 tables -> DISABLE ROW LEVEL SECURITY
--      (DISABLE also clears the FORCE bit: relforcerowsecurity is only
--       consulted while relrowsecurity is on, and re-running the
--       up-migration sets both again)
--   3. app.current_user_id()             -> DROP FUNCTION
--   4. schema app and its USAGE grants   -> DROP SCHEMA
--
-- The up-migration alters no role attributes and grants nothing outside
-- schema `app`, so there is nothing else to undo. `DROP SCHEMA app` is
-- RESTRICT (the default) on purpose: if anything this backend does not own
-- has since been created in `app`, the rollback aborts loudly rather than
-- deleting it. Drop that object deliberately, then re-run.
--
-- No data is touched in either direction. What rolling back costs is the
-- protection against direct Studio / dashboard / anon-key access. It does not
-- change app traffic today, because the Prisma connection role bypasses RLS
-- (see the precondition in migration.sql).
--
-- Verify afterwards:
--   SELECT count(*) FROM pg_policies WHERE schemaname = 'public';   -- 0
--   SELECT count(*) FROM pg_class WHERE relrowsecurity;             -- 0
--   SELECT count(*) FROM pg_namespace WHERE nspname = 'app';        -- 0

BEGIN;

DROP POLICY IF EXISTS "users_self_access" ON "users";
DROP POLICY IF EXISTS "financial_accounts_owner_access" ON "financial_accounts";
DROP POLICY IF EXISTS "account_balance_logs_owner_access" ON "account_balance_logs";
DROP POLICY IF EXISTS "coach_messages_participant_access" ON "coach_messages";
DROP POLICY IF EXISTS "financial_profiles_owner_access" ON "financial_profiles";
DROP POLICY IF EXISTS "eod_submissions_owner_access" ON "eod_submissions";
DROP POLICY IF EXISTS "what_if_scenarios_owner_access" ON "what_if_scenarios";
DROP POLICY IF EXISTS "milestone_unlocks_owner_access" ON "milestone_unlocks";
DROP POLICY IF EXISTS "notification_preferences_owner_access" ON "notification_preferences";
DROP POLICY IF EXISTS "habit_logs_owner_access" ON "habit_logs";
DROP POLICY IF EXISTS "push_logs_owner_access" ON "push_logs";
DROP POLICY IF EXISTS "spending_dna_reports_owner_access" ON "spending_dna_reports";
DROP POLICY IF EXISTS "user_preferences_owner_access" ON "user_preferences";
DROP POLICY IF EXISTS "ai_request_logs_owner_access" ON "ai_request_logs";
DROP POLICY IF EXISTS "coach_profiles_owner_access" ON "coach_profiles";
DROP POLICY IF EXISTS "coach_notes_coach_or_student_access" ON "coach_notes";
DROP POLICY IF EXISTS "program_templates_coach_owner_access" ON "program_templates";
DROP POLICY IF EXISTS "client_assignments_coach_or_client_access" ON "client_assignments";
DROP POLICY IF EXISTS "invite_codes_coach_owner_access" ON "invite_codes";
DROP POLICY IF EXISTS "coach_promotion_audits_owner_access" ON "coach_promotion_audits";

ALTER TABLE "users" DISABLE ROW LEVEL SECURITY;
ALTER TABLE "financial_accounts" DISABLE ROW LEVEL SECURITY;
ALTER TABLE "account_balance_logs" DISABLE ROW LEVEL SECURITY;
ALTER TABLE "coach_messages" DISABLE ROW LEVEL SECURITY;
ALTER TABLE "financial_profiles" DISABLE ROW LEVEL SECURITY;
ALTER TABLE "eod_submissions" DISABLE ROW LEVEL SECURITY;
ALTER TABLE "what_if_scenarios" DISABLE ROW LEVEL SECURITY;
ALTER TABLE "milestone_unlocks" DISABLE ROW LEVEL SECURITY;
ALTER TABLE "notification_preferences" DISABLE ROW LEVEL SECURITY;
ALTER TABLE "habit_logs" DISABLE ROW LEVEL SECURITY;
ALTER TABLE "push_logs" DISABLE ROW LEVEL SECURITY;
ALTER TABLE "spending_dna_reports" DISABLE ROW LEVEL SECURITY;
ALTER TABLE "user_preferences" DISABLE ROW LEVEL SECURITY;
ALTER TABLE "ai_request_logs" DISABLE ROW LEVEL SECURITY;
ALTER TABLE "coach_profiles" DISABLE ROW LEVEL SECURITY;
ALTER TABLE "coach_notes" DISABLE ROW LEVEL SECURITY;
ALTER TABLE "program_templates" DISABLE ROW LEVEL SECURITY;
ALTER TABLE "client_assignments" DISABLE ROW LEVEL SECURITY;
ALTER TABLE "invite_codes" DISABLE ROW LEVEL SECURITY;
ALTER TABLE "coach_promotion_audits" DISABLE ROW LEVEL SECURITY;

DROP FUNCTION IF EXISTS app.current_user_id();

-- RESTRICT (the default) so this aborts rather than silently deleting an
-- object someone else put in `app`.
DROP SCHEMA IF EXISTS app;

COMMIT;
