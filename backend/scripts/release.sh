#!/usr/bin/env bash
# Fly release_command — runs once per deploy in a one-off VM with full env.
#
# Behavior:
#  1. Run `prisma migrate deploy`. Success -> deploy proceeds.
#  2. Any failure aborts the deploy and prints remediation guidance.
#
# There is deliberately NO automatic fallback. A previous version of this
# script recovered from P3005/P3009/P3018 by marking migrations rolled-back and
# running `prisma db push --accept-data-loss`. Two problems with that:
#
#   - `db push` drops columns and tables that are absent from schema.prisma. It
#     was justified by "prod only has test data", which stops being true
#     silently and without a code change.
#   - `db push` reconciles the schema but does not run migration SQL. Anything
#     a migration does beyond table shape — RLS policies, functions, grants,
#     backfills — is skipped. The tenant-isolation migration
#     (20260729000000_rls_tenant_isolation) is exactly that kind of migration,
#     so the fallback could silently ship a release with no RLS while reporting
#     success.
#
# The recovery path is now an explicit, human-gated opt-in: set
# ALLOW_DESTRUCTIVE_DB_PUSH=true in the release environment for one deploy.
# See RUNBOOK.md > "Recovering a diverged migration ledger".
#
# Invoked as `bash ./scripts/release.sh` from fly.toml — bash ships with the
# node:20-slim base image, so no extra packages are required.
set -euo pipefail

# `timeout` is provided by coreutils on the node:20-slim base image. Each step
# gets enough headroom for a slow remote DB without ever sitting longer than
# the outer flyctl release-command-timeout (15m). A stuck advisory lock left by
# a previous release_command VM therefore fails with a useful error in minutes
# instead of hanging silently.
MIGRATE_TIMEOUT="${MIGRATE_TIMEOUT:-8m}"
PUSH_TIMEOUT="${PUSH_TIMEOUT:-5m}"
RESOLVE_TIMEOUT="${RESOLVE_TIMEOUT:-1m}"
ALLOW_DESTRUCTIVE_DB_PUSH="${ALLOW_DESTRUCTIVE_DB_PUSH:-false}"

echo "[release] attempting prisma migrate deploy (timeout: ${MIGRATE_TIMEOUT})..."

LOG=/tmp/prisma_migrate.log
set +e
timeout --preserve-status "${MIGRATE_TIMEOUT}" npx prisma migrate deploy 2>&1 | tee "$LOG"
MIGRATE_EXIT=${PIPESTATUS[0]}
set -e

if [ "${MIGRATE_EXIT}" -eq 0 ]; then
  echo "[release] migrate deploy succeeded"
  exit 0
fi

# `timeout` exits 124 on timeout, 137 on SIGKILL. Surface both clearly so the
# human reading the deploy log knows it was a hang, not a Prisma error.
if [ "${MIGRATE_EXIT}" -eq 124 ] || [ "${MIGRATE_EXIT}" -eq 137 ]; then
  echo "[release] FATAL: prisma migrate deploy exceeded ${MIGRATE_TIMEOUT}." >&2
  echo "[release] Likely a stale advisory lock from a prior aborted release_command." >&2
  echo "[release] See RUNBOOK.md > 'Stuck Fly release_command' for remediation." >&2
  exit 1
fi

if [ "${ALLOW_DESTRUCTIVE_DB_PUSH}" != "true" ]; then
  echo "[release] FATAL: prisma migrate deploy failed (exit ${MIGRATE_EXIT})." >&2
  echo "[release] Deploy aborted. No automatic schema recovery is performed." >&2
  echo "[release]" >&2
  echo "[release] If this is a baseline/ledger divergence (P3005, P3009, P3018)," >&2
  echo "[release] a human must review the diff before any forward-sync, because" >&2
  echo "[release] 'prisma db push --accept-data-loss' drops columns and tables" >&2
  echo "[release] absent from schema.prisma and skips migration SQL such as RLS" >&2
  echo "[release] policies, functions, and grants." >&2
  echo "[release]" >&2
  echo "[release] See RUNBOOK.md > 'Recovering a diverged migration ledger'." >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# Explicitly gated destructive recovery. Only reachable when an operator sets
# ALLOW_DESTRUCTIVE_DB_PUSH=true for this deploy.
# ---------------------------------------------------------------------------
echo "[release] WARNING: ALLOW_DESTRUCTIVE_DB_PUSH=true — running gated schema recovery." >&2
echo "[release] WARNING: this can drop columns/tables not present in schema.prisma," >&2
echo "[release] WARNING: and does NOT apply RLS policies, functions, or grants." >&2

FAILED=$(grep -oE "[0-9]{14}_[a-zA-Z0-9_]+" "$LOG" | sort -u || true)
for m in $FAILED; do
  echo "[release] marking failed migration $m as rolled-back"
  timeout --preserve-status "${RESOLVE_TIMEOUT}" npx prisma migrate resolve --rolled-back "$m" || true
done

echo "[release] forward-syncing schema with db push --accept-data-loss (timeout: ${PUSH_TIMEOUT})"
set +e
timeout --preserve-status "${PUSH_TIMEOUT}" npx prisma db push --accept-data-loss --skip-generate
PUSH_EXIT=$?
set -e
if [ "${PUSH_EXIT}" -ne 0 ]; then
  if [ "${PUSH_EXIT}" -eq 124 ] || [ "${PUSH_EXIT}" -eq 137 ]; then
    echo "[release] FATAL: prisma db push exceeded ${PUSH_TIMEOUT} — likely stuck advisory lock." >&2
  else
    echo "[release] FATAL: prisma db push failed (exit ${PUSH_EXIT})." >&2
  fi
  exit 1
fi

echo "[release] schema pushed." >&2
echo "[release] REQUIRED FOLLOW-UP: re-apply any non-schema migration SQL (RLS" >&2
echo "[release] policies, functions, grants) and reconcile the _prisma_migrations" >&2
echo "[release] baseline before the next release. Unset ALLOW_DESTRUCTIVE_DB_PUSH now." >&2
exit 0
