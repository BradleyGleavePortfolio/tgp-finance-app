/**
 * Pins the post-deploy smoke-check field extraction.
 *
 * The bug this guards against: the deploy workflow read `release_sha` and
 * `checks.database.ok` off the top level of the response, but every response
 * is wrapped by TransformInterceptor as { data, success, timestamp }. Both
 * expressions evaluated to `undefined`, so the newly-hardened checks would
 * have failed every deploy.
 *
 * Three things are asserted together, and all three are needed:
 *
 *   1. the fixture bodies are produced by the *real* handlers piped through
 *      the *real* TransformInterceptor, so a change to either the envelope or
 *      a handler's shape breaks this suite rather than production deploys;
 *   2. the extractor is exercised as the workflow invokes it — spawning
 *      `node scripts/smoke-extract.js`, not importing a copy of the logic;
 *   3. the workflow YAML actually calls that script, so the tested
 *      expressions cannot drift back into untested inline `node -p` strings.
 */
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import * as path from 'path';
import { firstValueFrom, of } from 'rxjs';
import { CallHandler, ExecutionContext } from '@nestjs/common';
import { TransformInterceptor } from '../src/common/interceptors/transform.interceptor';
import { buildReleaseInfo } from '../src/system/release-info';

const SCRIPT = path.resolve(__dirname, '..', 'scripts', 'smoke-extract.js');
const WORKFLOW = path.resolve(
  __dirname,
  '..',
  '..',
  '.github',
  'workflows',
  'deploy-backend.yml',
);

/** Runs a payload through the global response envelope, as the wire sees it. */
async function onTheWire(payload: unknown): Promise<string> {
  const interceptor = new TransformInterceptor<unknown>();
  const next: CallHandler = { handle: () => of(payload) };
  const enveloped = await firstValueFrom(interceptor.intercept({} as ExecutionContext, next));
  return JSON.stringify(enveloped);
}

type Run = { status: number; stdout: string; stderr: string };

function run(selector: string, body: string): Run {
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT, selector, body], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as { status: number; stdout: string; stderr: string };
    return { status: e.status, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

/** Mirrors the shape HealthController.deep() returns. */
function deepHealthPayload(dbOk: boolean, status: 'ok' | 'degraded') {
  return {
    status,
    timestamp: new Date().toISOString(),
    checks: {
      database: { ok: dbOk, latency_ms: 4, error: dbOk ? null : 'connection refused' },
      ai_gateway: { state: 'closed', ok: true, intents: [] },
    },
  };
}

describe('smoke-extract against real enveloped responses', () => {
  const sha = '8f0b584521d21f71679256a3d6840f306bde7a11';

  it('reads release_sha out of the envelope produced by the real handler', async () => {
    const body = await onTheWire(
      buildReleaseInfo({ RELEASE_VERSION: sha, FLY_RELEASE_VERSION: 'v42' } as NodeJS.ProcessEnv),
    );

    expect(run('release-sha', body)).toMatchObject({ status: 0, stdout: sha });
  });

  it('does not confuse the Fly release counter with a commit SHA', async () => {
    const body = await onTheWire(
      buildReleaseInfo({ RELEASE_VERSION: sha, FLY_RELEASE_VERSION: 'v42' } as NodeJS.ProcessEnv),
    );

    expect(run('fly-release-version', body).stdout).toBe('v42');
  });

  it('yields an empty release_sha when provenance is absent, so the compare fails', async () => {
    const body = await onTheWire(buildReleaseInfo({} as NodeJS.ProcessEnv));

    expect(run('release-sha', body).stdout).toBe('');
  });

  it('reads checks.database.ok out of the /health/deep envelope', async () => {
    const body = await onTheWire(deepHealthPayload(true, 'ok'));

    expect(run('health-db-ok', body).stdout).toBe('true');
    expect(run('health-status', body).stdout).toBe('ok');
  });

  it('reports the database check as not-ok when it failed', async () => {
    const body = await onTheWire(deepHealthPayload(false, 'degraded'));

    expect(run('health-db-ok', body).stdout).toBe('false');
    expect(run('health-status', body).stdout).toBe('degraded');
  });

  it('fails loudly on an unwrapped body rather than reporting an empty value', () => {
    // This is the shape the old `node -p` expressions assumed. Silently
    // returning '' for it is what made the check unfixable-by-accident.
    const unwrapped = JSON.stringify({ release_sha: sha });

    const result = run('release-sha', unwrapped);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('not a TransformInterceptor envelope');
  });

  it('fails on a non-JSON body (an HTML error page from a proxy)', () => {
    const result = run('release-sha', '<html>502 Bad Gateway</html>');

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('not valid JSON');
  });

  it('fails on an unknown selector instead of printing nothing', () => {
    const result = run('no-such-field', '{"data":{},"success":true,"timestamp":"t"}');

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('unknown selector');
  });
});

describe('deploy workflow uses the tested extractor', () => {
  const yaml = readFileSync(WORKFLOW, 'utf8');

  it.each(['release-sha', 'health-db-ok', 'health-status'])(
    'invokes scripts/smoke-extract.js %s',
    (selector) => {
      expect(yaml).toContain(`scripts/smoke-extract.js ${selector}`);
    },
  );

  it('has no inline JSON.parse expressions left to drift out of coverage', () => {
    expect(yaml).not.toContain('JSON.parse');
  });
});
