#!/usr/bin/env node
/**
 * Field extractor for the deploy workflow's post-deploy smoke checks.
 *
 * Every successful response goes through TransformInterceptor (registered
 * globally in app.module.ts), so the wire shape is
 *
 *   { "data": <handler return value>, "success": true, "timestamp": "..." }
 *
 * not the handler's return value directly. The smoke checks previously read
 * `release_sha` and `checks.database.ok` off the top level, which are always
 * `undefined` on the wire — the checks could not pass, on any deploy.
 *
 * This file exists so the extraction expressions are executable code with
 * tests against them (`test/smoke-extract.spec.ts`) rather than shell string
 * literals nobody can run. The workflow must call this script; if it inlines
 * `node -p` again the expressions drift out of test coverage.
 *
 * No dependencies and no TypeScript: the deploy job checks out the repo and
 * installs flyctl, it does not run `npm ci`.
 *
 * Usage: node scripts/smoke-extract.js <selector> <json-body>
 * Exit codes: 0 ok, 1 malformed body / not an envelope, 2 unknown selector.
 */
'use strict';

/**
 * Unwraps the TransformInterceptor envelope, insisting it really is one.
 *
 * Deliberately strict rather than tolerating a bare payload: accepting both
 * shapes would mean the smoke check silently keeps passing if the envelope
 * contract changes, and that contract is shared with the mobile client
 * (mobile/src/services/api.ts unwraps it in one place).
 */
function unwrapEnvelope(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`response body is not valid JSON: ${err.message}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('response body is not a JSON object');
  }
  if (parsed.success !== true || !('data' in parsed)) {
    throw new Error(
      'response is not a TransformInterceptor envelope ' +
        '(expected { data, success: true, timestamp }); ' +
        `got keys: ${Object.keys(parsed).join(', ') || '<none>'}`,
    );
  }
  const data = parsed.data;
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('envelope data is not a JSON object');
  }
  return data;
}

const SELECTORS = {
  /** GET /system/release-info -> the commit SHA this image was built from. */
  'release-sha': (d) => String(d.release_sha ?? ''),
  /** GET /system/release-info -> Fly's monotonic counter, never a commit. */
  'fly-release-version': (d) => String(d.fly_release_version ?? ''),
  /** GET /health/deep -> "ok" | "degraded". */
  'health-status': (d) => String(d.status ?? ''),
  /** GET /health/deep -> "true" only when the database probe succeeded. */
  'health-db-ok': (d) =>
    String(d.checks != null && d.checks.database != null && d.checks.database.ok === true),
};

function extract(selector, raw) {
  const fn = SELECTORS[selector];
  if (!fn) {
    const err = new Error(
      `unknown selector '${selector}'; known: ${Object.keys(SELECTORS).join(', ')}`,
    );
    err.exitCode = 2;
    throw err;
  }
  return fn(unwrapEnvelope(raw));
}

module.exports = { extract, unwrapEnvelope, SELECTORS };

if (require.main === module) {
  const [selector, raw] = process.argv.slice(2);
  if (selector === undefined || raw === undefined) {
    process.stderr.write('usage: node scripts/smoke-extract.js <selector> <json-body>\n');
    process.exit(2);
  }
  try {
    process.stdout.write(extract(selector, raw));
  } catch (err) {
    process.stderr.write(`smoke-extract: ${err.message}\n`);
    process.exit(err.exitCode || 1);
  }
}
