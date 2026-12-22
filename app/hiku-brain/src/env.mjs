// Strict environment reading for the brain (design 3.2, S1 switches, rulings R16 and R17).
//
// readConfig(env) returns { config, problems }. main() refuses to start (exit 78) when problems
// is non-empty. Problems name variables, never their values.

/** Variables that outrank or override what the brain asks the CLI for. The brain refuses to start
 *  while any of them is in its own environment, whatever the value (an empty one included): the
 *  API key / auth token / cloud-provider switches outrank CLAUDE_CODE_OAUTH_TOKEN (authentication
 *  precedence), CLAUDE_CODE_EFFORT_LEVEL outranks --effort (R16), ANTHROPIC_MODEL steers the
 *  model. The child environment is an allowlist anyway, so none of them could reach the CLI; the
 *  refusal makes a misconfigured machine fail loudly instead of looking healthy. */
export const FORBIDDEN_ENV = Object.freeze([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_EFFORT_LEVEL',
  'ANTHROPIC_MODEL',
]);

/** The fixed directories of the image (Dockerfile). Not configurable by environment. */
export const PATHS = Object.freeze({
  home: '/home/hiku', // empty, read-only (root-owned 0555)
  configDir: '/run/hiku/claude', // the CLI's config dir; emptied at every boot
  workDir: '/run/hiku/empty', // the CLI's working directory; empty, read-only
  tmpDir: '/run/hiku/tmp', // per-step system prompt files (0700, removed after each step)
});

export const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
export const MIN_SECRET_LENGTH = 32;
/** Request body cap: the API caps a step's transcript at 60,000 characters (design 3.8) and the
 *  system prompt plus catalogue is about 10 kB; 1 MiB leaves room for multi-byte text. */
export const MAX_BODY_BYTES = 1024 * 1024;
/** POST /v1/turn: the prompt, the catalogue and a stored session (gzip, at most 4 MiB, base64). */
export const TURN_MAX_BODY_BYTES = 8 * 1024 * 1024;

const DEFAULTS = Object.freeze({
  HIKU_BRAIN_ENABLED: 'false',
  HIKU_CHAT_MODEL: 'claude-opus-5-6',
  HIKU_CHAT_EFFORT: 'medium',
  HIKU_CHAT_FALLBACK_MODEL: '',
  // Calibration slice 2 (decision 3): three runs at once on the 4 GB machine.
  HIKU_BRAIN_CONCURRENCY: '3',
  // Calibration slice 2: POST /v1/turn (one continuous run per question), off until the owner turns it on.
  HIKU_BRAIN_TURN_ENABLED: 'false',
  HIKU_TURN_MAX_MS: '600000',
  HIKU_TURN_STALL_MS: '45000',
  // Where a continuous run's CLI keeps its session: per_run (its own config folder, removed after the run)
  // or shared (the brain's config folder; the session's own file and folder are removed after the run).
  HIKU_TURN_CONFIG_DIR: 'per_run',
  HIKU_STEP_MAX_USD: '0.50', // R17 (replaces the design's 1.00)
  HIKU_STEP_TIMEOUT_MS: '90000',
  HIKU_BRAIN_QUEUE_WAIT_MS: '30000', // design 3.6: an extra step waits at most 30 s, then `busy`
  HIKU_BRAIN_PORT: '8080',
  HIKU_BRAIN_BUILD: 'dev',
});

function present(env, name) {
  return Object.prototype.hasOwnProperty.call(env, name) || env[name] !== undefined;
}

function value(env, name) {
  const raw = env[name];
  return raw === undefined ? DEFAULTS[name] : String(raw);
}

function intIn(env, name, min, max, problems) {
  const raw = value(env, name).trim();
  if (!/^[0-9]+$/.test(raw)) {
    problems.push(`${name} must be a whole number between ${min} and ${max}`);
    return Number(DEFAULTS[name]);
  }
  const n = Number(raw);
  if (n < min || n > max) problems.push(`${name} must be between ${min} and ${max}`);
  return n;
}

/**
 * Read and check the brain's configuration.
 * @param {Record<string, string|undefined>} env usually process.env
 * @returns {{ config: object, problems: string[] }}
 */
export function readConfig(env = process.env) {
  const problems = [];

  for (const name of FORBIDDEN_ENV) {
    if (present(env, name)) {
      problems.push(`${name} is set: it outranks the brain's own login or effort and must be removed`);
    }
  }

  const enabledRaw = value(env, 'HIKU_BRAIN_ENABLED').trim();
  if (enabledRaw !== 'true' && enabledRaw !== 'false') {
    problems.push('HIKU_BRAIN_ENABLED must be exactly true or false');
  }
  const enabled = enabledRaw === 'true';

  const model = value(env, 'HIKU_CHAT_MODEL').trim();
  if (!/^claude-[a-z0-9][a-z0-9.-]{0,62}$/.test(model)) {
    problems.push('HIKU_CHAT_MODEL must be a Claude model id such as claude-opus-5-6');
  }

  const effort = value(env, 'HIKU_CHAT_EFFORT').trim();
  if (!EFFORTS.includes(effort)) problems.push(`HIKU_CHAT_EFFORT must be one of ${EFFORTS.join(', ')}`);

  // No silent fallback (design 3.3). The R11 argv has no --fallback-model, and this version of the
  // brain cannot attribute a step to a second model, so a fallback is refused rather than ignored.
  if (value(env, 'HIKU_CHAT_FALLBACK_MODEL').trim() !== '') {
    problems.push('HIKU_CHAT_FALLBACK_MODEL must be empty: this brain never passes --fallback-model');
  }

  const concurrency = intIn(env, 'HIKU_BRAIN_CONCURRENCY', 1, 8, problems);
  const stepTimeoutMs = intIn(env, 'HIKU_STEP_TIMEOUT_MS', 5000, 115000, problems);
  const queueWaitMs = intIn(env, 'HIKU_BRAIN_QUEUE_WAIT_MS', 0, 60000, problems);
  const port = intIn(env, 'HIKU_BRAIN_PORT', 1, 65535, problems);
  const turnEnabledRaw = value(env, 'HIKU_BRAIN_TURN_ENABLED').trim();
  if (turnEnabledRaw !== 'true' && turnEnabledRaw !== 'false') problems.push('HIKU_BRAIN_TURN_ENABLED must be exactly true or false');
  const turnMaxMs = intIn(env, 'HIKU_TURN_MAX_MS', 60000, 900000, problems);
  const turnStallMs = intIn(env, 'HIKU_TURN_STALL_MS', 5000, 120000, problems);
  const turnConfigDir = value(env, 'HIKU_TURN_CONFIG_DIR').trim();
  if (turnConfigDir !== 'per_run' && turnConfigDir !== 'shared') problems.push('HIKU_TURN_CONFIG_DIR must be per_run or shared');

  const stepMaxUsd = value(env, 'HIKU_STEP_MAX_USD').trim();
  if (!/^[0-9]{1,2}\.[0-9]{2}$/.test(stepMaxUsd) || Number(stepMaxUsd) <= 0 || Number(stepMaxUsd) > 5) {
    problems.push('HIKU_STEP_MAX_USD must be written like 0.50 and be above 0 and at most 5.00');
  }

  const build = value(env, 'HIKU_BRAIN_BUILD').trim();
  if (!/^[A-Za-z0-9._-]{1,40}$/.test(build)) problems.push('HIKU_BRAIN_BUILD must be a short build id');

  const secret = env.HIKU_BRAIN_SECRET === undefined ? '' : String(env.HIKU_BRAIN_SECRET);
  if (secret.length < MIN_SECRET_LENGTH) {
    problems.push(`HIKU_BRAIN_SECRET must be set (at least ${MIN_SECRET_LENGTH} characters)`);
  } else if (/\s/.test(secret)) {
    problems.push('HIKU_BRAIN_SECRET must not contain whitespace');
  }

  const oauthToken = env.CLAUDE_CODE_OAUTH_TOKEN === undefined ? '' : String(env.CLAUDE_CODE_OAUTH_TOKEN);
  if (enabled && oauthToken === '') {
    problems.push('CLAUDE_CODE_OAUTH_TOKEN must be set while HIKU_BRAIN_ENABLED is true');
  }
  if (/\s/.test(oauthToken)) problems.push('CLAUDE_CODE_OAUTH_TOKEN must not contain whitespace');

  const mintedRaw = env.HIKU_CLAUDE_TOKEN_MINTED_ON === undefined ? '' : String(env.HIKU_CLAUDE_TOKEN_MINTED_ON).trim();
  let tokenMintedOn = null;
  if (mintedRaw !== '') {
    const ms = Date.parse(`${mintedRaw}T00:00:00Z`);
    if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(mintedRaw) || Number.isNaN(ms)
      || new Date(ms).toISOString().slice(0, 10) !== mintedRaw) {
      problems.push('HIKU_CLAUDE_TOKEN_MINTED_ON must be a date written YYYY-MM-DD');
    } else {
      tokenMintedOn = mintedRaw;
    }
  }

  const config = Object.freeze({
    enabled,
    model,
    effort,
    stepMaxUsd,
    concurrency,
    stepTimeoutMs,
    queueWaitMs,
    port,
    build,
    secret,
    oauthToken,
    tokenMintedOn,
    paths: PATHS,
    maxBodyBytes: MAX_BODY_BYTES,
    turn: Object.freeze({
      enabled: turnEnabledRaw === 'true',
      maxMs: turnMaxMs,
      stallMs: turnStallMs,
      configDir: turnConfigDir === 'shared' ? 'shared' : 'per_run',
      maxBodyBytes: TURN_MAX_BODY_BYTES,
      machineId: typeof env.FLY_MACHINE_ID === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(env.FLY_MACHINE_ID) ? env.FLY_MACHINE_ID : 'local',
    }),
  });
  return { config, problems };
}
