/**
 * Build-time / runtime metadata exposed by GET /system/release-info.
 *
 * Wired up so the mobile app, the coach console, and on-call humans can
 * answer "what's actually running right now?" without shelling into Fly.
 *
 * Provenance chain, and why it is shaped this way:
 *
 *   CI passes GITHUB_SHA as the RELEASE_VERSION Docker build arg. The
 *   Dockerfile persists it into the runtime stage as ENV RELEASE_VERSION, and
 *   src/instrument.ts tags Sentry events with it. This endpoint reads the same
 *   variable, so the SHA reported here, the SHA in Sentry, and the SHA the
 *   sourcemaps were uploaded under are all the same value by construction.
 *
 *   RELEASE_SHA is kept as an explicit override for out-of-band deploys.
 *
 *   FLY_RELEASE_VERSION is Fly's own monotonic release counter ("v42"). It was
 *   previously used as a fallback for `release_sha`, which meant the field
 *   advertised a commit but returned a Fly counter — unusable for answering
 *   "is the fix deployed?". It now has its own field and never masquerades as
 *   a commit SHA.
 *
 * Nothing here is a secret. The endpoint is intentionally @Public so the
 * mobile splash and the console can poll it before login.
 */

export type ReleaseInfo = {
  app: string;
  version: string;
  release_sha: string | null;
  release_name: string | null;
  fly_release_version: string | null;
  region: string | null;
  machine_id: string | null;
  node_version: string;
  environment: string;
  started_at: string;
};

const STARTED_AT = new Date().toISOString();

/** Resolves the git commit this build was produced from, or null. */
export function resolveReleaseSha(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.RELEASE_SHA || env.RELEASE_VERSION || null;
}

export function buildReleaseInfo(env: NodeJS.ProcessEnv = process.env): ReleaseInfo {
  return {
    app: env.FLY_APP_NAME || 'tgp-finance-api',
    version: env.npm_package_version || '1.0.0',
    release_sha: resolveReleaseSha(env),
    release_name: env.RELEASE_NAME || null,
    fly_release_version: env.FLY_RELEASE_VERSION || null,
    region: env.FLY_REGION || null,
    machine_id: env.FLY_MACHINE_ID || null,
    node_version: process.version,
    environment: env.NODE_ENV || 'development',
    started_at: STARTED_AT,
  };
}
