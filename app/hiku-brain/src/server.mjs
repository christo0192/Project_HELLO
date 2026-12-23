// The Ask Hiku brain (design 3.1, S1): a private HTTP service on Flycast that runs one tool-less
// `claude -p` step per request. Node `http` only, no dependencies.
//
//   POST /v1/step    bearer HIKU_BRAIN_SECRET; {"system_prompt": "...", "transcript": "...",
//                    "request_id": "..."}; 503 while HIKU_BRAIN_ENABLED is not true.
//   GET  /v1/health  bearer HIKU_BRAIN_SECRET; version, CLI pin, login state, token age,
//                    concurrency. Answers while disabled, so a deploy can be checked before the
//                    switch is turned on.
//
// Logs are one JSON object per line with fixed field names. They never contain prompt or
// transcript text, model output, stderr, the token or the secret.

import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { access, constants, readdir, rm } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readConfig } from './env.mjs';
import { loginStateFor } from './errors.mjs';
import { createRunner } from './runner.mjs';
import { checkTurnBody, createTurnManager, IMAGES_EXTRA_BODY_BYTES, IMAGES_HEADER } from './turn.mjs';

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function readPinnedVersion(dir = APP_DIR) {
  return readFileSync(path.join(dir, 'CLAUDE_CODE_VERSION'), 'utf8').trim();
}

const PACKAGE_VERSION = (() => {
  try { return JSON.parse(readFileSync(path.join(APP_DIR, 'package.json'), 'utf8')).version; } catch { return 'unknown'; }
})();

/** Constant-time bearer check: both sides are hashed first, so length leaks nothing either. */
export function bearerMatches(header, secret) {
  if (typeof header !== 'string' || !secret) return false;
  const match = /^Bearer (\S+)$/.exec(header);
  const given = createHash('sha256').update(match ? match[1] : '').digest();
  const want = createHash('sha256').update(secret).digest();
  return timingSafeEqual(given, want) && match !== null;
}

/** The default logger: one JSON line on stdout. Only the listed fields are ever written. */
const LOG_FIELDS = ['request_id', 'code', 'detail', 'status', 'ok', 'duration_ms', 'cost_usd', 'model', 'in_use', 'waiting', 'reason', 'version', 'pinned', 'port', 'enabled', 'problems', 'path', 'method', 'bytes'];
export function jsonLogger(write = (line) => process.stdout.write(line)) {
  return (event, fields = {}) => {
    const entry = { t: new Date().toISOString(), event };
    for (const key of LOG_FIELDS) if (fields[key] !== undefined) entry[key] = fields[key];
    write(`${JSON.stringify(entry)}\n`);
  };
}

class BodyError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      reject(new BodyError(413, 'body_too_large'));
      return;
    }
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > maxBytes) {
        failed = true;
        reject(new BodyError(413, 'body_too_large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!failed) resolve(Buffer.concat(chunks)); });
    req.on('error', () => { if (!failed) { failed = true; reject(new BodyError(400, 'body_unreadable')); } });
  });
}

const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;
const STEP_KEYS = new Set(['system_prompt', 'transcript', 'request_id']);
export const LIMITS = Object.freeze({ systemPromptChars: 200000, transcriptChars: 400000 });

/** Hand-written schema check for POST /v1/step. Returns { value } or { error }. */
export function checkStepBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'body_not_object' };
  for (const key of Object.keys(body)) if (!STEP_KEYS.has(key)) return { error: 'unknown_field' };
  const { system_prompt: systemPrompt, transcript, request_id: requestId } = body;
  if (typeof systemPrompt !== 'string' || systemPrompt.trim() === '') return { error: 'system_prompt_required' };
  if (systemPrompt.length > LIMITS.systemPromptChars) return { error: 'system_prompt_too_long' };
  if (typeof transcript !== 'string' || transcript.trim() === '') return { error: 'transcript_required' };
  if (transcript.length > LIMITS.transcriptChars) return { error: 'transcript_too_long' };
  if (systemPrompt.includes('\u0000') || transcript.includes('\u0000')) return { error: 'nul_character' };
  if (requestId !== undefined && (typeof requestId !== 'string' || !REQUEST_ID.test(requestId))) {
    return { error: 'request_id_invalid' };
  }
  return { value: { systemPrompt, transcript, requestId: requestId ?? null } };
}

function send(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

function tokenAge(mintedOn, nowMs) {
  if (!mintedOn) return { token_age_days: null, renew_within_days: null };
  const days = Math.floor((nowMs - Date.parse(`${mintedOn}T00:00:00Z`)) / 86400000);
  // `claude setup-token` makes a one-year token (design 3.3): from day 330 health says renew.
  return { token_age_days: days, renew_within_days: days >= 330 ? Math.max(0, 365 - days) : null };
}

/**
 * Build the brain's HTTP server.
 * @param {object} deps
 * @param {object} deps.config   from readConfig()
 * @param {object} deps.runner   from createRunner()
 * @param {{pinned:string, found:string|null}} deps.cli  the startup version check
 * @param {Function} [deps.log]
 * @param {Function} [deps.now]
 */
export function createBrainServer({ config, runner, cli, log = jsonLogger(), now = Date.now, turns = config.turn ? createTurnManager({ config, runner, cliVersion: cli.found, log }) : null }) {
  const state = {
    loginState: 'unknown',
    loginStateAt: null,
    credentialExpiresAt: null,
    rateLimit: null,
    steps: 0,
    startedAt: now(),
  };
  const inflight = new Set();

  function health() {
    return {
      ok: cli.found === cli.pinned,
      service: 'hiku-brain',
      version: `${PACKAGE_VERSION}+${config.build}`,
      build: config.build,
      enabled: config.enabled,
      cli: { pinned: cli.pinned, found: cli.found, match: cli.found === cli.pinned },
      model: config.model,
      effort_requested: config.effort,
      login_state: state.loginState,
      login_state_at: state.loginStateAt,
      token_present: config.oauthToken !== '',
      credential_expires_at: state.credentialExpiresAt,
      token_minted_on: config.tokenMintedOn,
      ...tokenAge(config.tokenMintedOn, now()),
      rate_limit: state.rateLimit,
      concurrency: { limit: runner.semaphore.limit, in_use: runner.semaphore.inUse, waiting: runner.semaphore.waiting },
      turn_enabled: config.turn?.enabled === true,
      // What this build can do beyond the base turn route; the API reads it before it sends anything new.
      capabilities: { turn_images: true },
      machine_id: config.turn?.machineId ?? null,
      steps_since_start: state.steps,
      uptime_s: Math.floor((now() - state.startedAt) / 1000),
    };
  }

  async function handleStep(req, res) {
    if (!config.enabled) {
      send(res, 503, { ok: false, code: 'disabled', detail: 'HIKU_BRAIN_ENABLED is not true' });
      return;
    }
    const type = String(req.headers['content-type'] ?? '');
    if (!/^application\/json(\s*;.*)?$/i.test(type)) {
      send(res, 415, { ok: false, code: 'bad_request', detail: 'content_type' });
      return;
    }
    let raw;
    try {
      raw = await readBody(req, config.maxBodyBytes);
    } catch (err) {
      const status = err instanceof BodyError ? err.status : 400;
      log('step_rejected', { status, reason: err?.code ?? 'body' });
      send(res, status, { ok: false, code: 'bad_request', detail: err?.code ?? 'body' }, { connection: 'close' });
      return;
    }
    let parsed;
    try { parsed = JSON.parse(raw.toString('utf8')); } catch { parsed = undefined; }
    const checked = parsed === undefined ? { error: 'body_not_json' } : checkStepBody(parsed);
    if (checked.error) {
      log('step_rejected', { status: 400, reason: checked.error });
      send(res, 400, { ok: false, code: 'bad_request', detail: checked.error });
      return;
    }
    const { systemPrompt, transcript, requestId } = checked.value;
    const controller = new AbortController();
    const onClose = () => { if (!res.writableEnded) controller.abort(); };
    res.on('close', onClose);
    inflight.add(controller);
    log('step_start', { request_id: requestId, in_use: runner.semaphore.inUse, waiting: runner.semaphore.waiting });
    let result;
    try {
      result = await runner.step({ systemPrompt, transcript, signal: controller.signal });
    } finally {
      inflight.delete(controller);
    }
    if (result.ok || result.code !== 'cancelled') state.steps += 1;
    const login = loginStateFor(result);
    if (login) { state.loginState = login; state.loginStateAt = new Date(now()).toISOString(); }
    if (result.ok) {
      if (result.rate_limit) state.rateLimit = result.rate_limit;
      if (result.credential_expires_at) state.credentialExpiresAt = result.credential_expires_at; // R21
    }
    log('step_end', {
      request_id: requestId,
      ok: result.ok,
      code: result.ok ? undefined : result.code,
      detail: result.ok ? undefined : result.detail,
      duration_ms: result.ok ? result.duration_ms : undefined,
      // R49: a refused step still cost something; its cost is logged (never anything else of it).
      cost_usd: result.ok || result.code === 'model_refused' ? result.cost_usd ?? undefined : undefined,
      model: result.ok ? result.model_reported : undefined,
    });
    if (res.writableEnded || res.destroyed) return;
    if (!result.ok && result.code === 'busy') {
      send(res, 503, result, { 'retry-after': '3' });
      return;
    }
    send(res, 200, result);
  }

  /** Calibration slice 2: POST /v1/turn, one continuous run per question, streamed as NDJSON. */
  async function handleTurn(req, res) {
    if (!config.enabled || !config.turn?.enabled || !turns) {
      send(res, 503, { ok: false, code: 'disabled', detail: 'the turn route is switched off' });
      return;
    }
    let raw;
    try {
      // Pictures (M047) make a request larger than the text-only cap, and only a request that says so in its header
      // (the API sets it when pictures are present) is read up to the larger limit. Every other request is held to the
      // text-only cap before a byte is parsed: by its declared length and again as it streams.
      const pictured = req.headers[IMAGES_HEADER] === '1';
      raw = await readBody(req, config.turn.maxBodyBytes + (pictured ? IMAGES_EXTRA_BODY_BYTES : 0));
    } catch (err) {
      send(res, err instanceof BodyError ? err.status : 400, { ok: false, code: 'bad_request', detail: err?.code ?? 'body' }, { connection: 'close' });
      return;
    }
    let parsed;
    try { parsed = JSON.parse(raw.toString('utf8')); } catch { parsed = undefined; }
    if (raw.length > config.turn.maxBodyBytes && !(Array.isArray(parsed?.images) && parsed.images.length > 0)) {
      send(res, 413, { ok: false, code: 'bad_request', detail: 'body_too_large' }, { connection: 'close' });
      return;
    }
    const checked = parsed === undefined ? { error: 'body_not_json' } : checkTurnBody(parsed);
    if (checked.error) {
      log('turn_rejected', { status: 400, reason: checked.error });
      send(res, 400, { ok: false, code: 'bad_request', detail: checked.error });
      return;
    }
    const controller = new AbortController();
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });
    inflight.add(controller);
    res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
    const emit = (event) => {
      if (event.type === 'rate_limit' && event.rate_limit) state.rateLimit = event.rate_limit;
      if (!res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(event)}\n`);
    };
    try {
      await turns.runTurn(checked.value, emit, controller.signal);
      state.steps += 1;
    } finally {
      inflight.delete(controller);
      if (!res.writableEnded) res.end();
    }
  }

  async function handleTurnPost(req, res, runId, action) {
    let raw;
    try { raw = await readBody(req, 512 * 1024); } catch { send(res, 413, { ok: false, code: 'bad_request' }); return; }
    let body;
    try { body = JSON.parse(raw.toString('utf8') || '{}'); } catch { body = null; }
    const token = typeof body?.run_token === 'string' ? body.run_token : '';
    const status = action === 'cancel' ? turns.cancel(runId, token) : turns.deliver(runId, token, body);
    send(res, status, status === 200 ? { ok: true } : { ok: false, code: status === 409 ? 'not_here' : 'refused' });
  }

  const TURN_ACTION = /^\/v1\/turn\/([A-Za-z0-9_-]{8,64})\/(tool-result|cancel)$/;

  const server = http.createServer(async (req, res) => {
    const url = (req.url ?? '').split('?')[0];
    const route = `${req.method} ${url}`;
    const action = req.method === 'POST' ? TURN_ACTION.exec(url) : null;
    if (route !== 'POST /v1/step' && route !== 'GET /v1/health' && route !== 'POST /v1/turn' && !action) {
      send(res, 404, { ok: false, code: 'not_found' });
      req.resume();
      return;
    }
    if (!bearerMatches(req.headers.authorization, config.secret)) {
      log('unauthorized', { method: req.method, path: url });
      send(res, 401, { ok: false, code: 'unauthorized' }, { connection: 'close' });
      req.resume();
      return;
    }
    try {
      if (route === 'GET /v1/health') send(res, 200, health());
      else if (route === 'POST /v1/turn') await handleTurn(req, res);
      else if (action) {
        if (!turns) send(res, 503, { ok: false, code: 'disabled' });
        else await handleTurnPost(req, res, action[1], action[2]);
      } else await handleStep(req, res);
    } catch {
      log('handler_error', { path: url });
      if (!res.headersSent) send(res, 500, { ok: false, code: 'internal' });
      else res.destroy();
    }
  });
  server.requestTimeout = config.stepTimeoutMs + config.queueWaitMs + 15000;
  server.headersTimeout = 10000;

  /** Abort every running step (the ladder runs in the runner) and stop listening. */
  server.shutdown = () => new Promise((resolve) => {
    for (const controller of inflight) controller.abort();
    server.close(() => resolve());
    server.closeIdleConnections?.();
  });
  server.brainState = state;
  return server;
}

/** Whether the brain's own user may write to a path. */
export async function isWritable(dir) {
  try { await access(dir, constants.W_OK); return true; } catch { return false; }
}

async function emptyDirectory(dir) {
  for (const entry of await readdir(dir)) await rm(path.join(dir, entry), { recursive: true, force: true });
}

/**
 * Start-up checks on the image's directories (Dockerfile). Returns problems (paths only).
 * `writable` is injectable because a read-only directory cannot be made on every platform the
 * tests run on; production always uses the real access(W_OK) check.
 */
export async function prepareDirectories(paths, { writable = isWritable } = {}) {
  const problems = [];
  // HOME and the working directory: empty and not writable, so the CLI finds no settings,
  // CLAUDE.md, hooks or files to read and cannot leave any behind.
  for (const dir of [paths.home, paths.workDir]) {
    let entries;
    try {
      entries = await readdir(dir);
    } catch {
      problems.push(`${dir} is missing`);
      continue;
    }
    if (entries.length > 0) problems.push(`${dir} must be empty`);
    if (await writable(dir)) problems.push(`${dir} must not be writable by the brain`);
  }
  // The CLI's config directory and the prompt temp root are emptied at every boot: no settings,
  // plugins, hooks or login from an earlier run, and no prompt file left by a step that died.
  for (const dir of [paths.configDir, paths.tmpDir]) {
    try {
      await emptyDirectory(dir);
    } catch {
      problems.push(`${dir} is missing or cannot be emptied`);
      continue;
    }
    if (!(await writable(dir))) problems.push(`${dir} must be writable by the brain`);
  }
  return problems;
}

export async function main({ env = process.env, log = jsonLogger() } = {}) {
  const { config, problems } = readConfig(env);
  if (problems.length > 0) {
    log('refused_to_start', { problems });
    process.exitCode = 78;
    return null;
  }
  const dirProblems = await prepareDirectories(config.paths);
  if (dirProblems.length > 0) {
    log('refused_to_start', { problems: dirProblems });
    process.exitCode = 78;
    return null;
  }
  const runner = createRunner({ config });
  const pinned = readPinnedVersion();
  const found = await runner.cliVersion();
  if (found !== pinned) {
    log('refused_to_start', { problems: ['the installed claude CLI does not match CLAUDE_CODE_VERSION'], pinned, version: found ?? 'none' });
    process.exitCode = 78;
    return null;
  }
  const server = createBrainServer({ config, runner, cli: { pinned, found }, log });
  await new Promise((resolve) => server.listen(config.port, '0.0.0.0', resolve));
  log('listening', { port: config.port, enabled: config.enabled, version: found, model: config.model });
  let stopping = false;
  const stop = (reason) => {
    if (stopping) return;
    stopping = true;
    log('stopping', { reason });
    server.shutdown().then(() => { process.exitCode = 0; });
    // The ladder needs at most ~4 s; Fly's kill_timeout is 30 s.
    setTimeout(() => process.exit(0), 10000).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(() => {
    process.stderr.write('hiku-brain: start-up failed\n');
    process.exit(1);
  });
}
