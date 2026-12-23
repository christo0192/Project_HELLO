// POST /v1/turn (calibration slice 2): one continuous CLI run per question.
//
// The API sends the system prompt, the question's prompt, the tool catalogue and the chat's stored session.
// The brain runs the pinned CLI with ONE stdio MCP server (mcp-forward.mjs) that only relays tool calls, and
// streams NDJSON back: `started` {run_id, machine_id, run_token}, `heartbeat` every 10 s, `status` (text the
// model wrote between lookups), `rate_limit`, `tool_call` {call_id, name, args, n}, then exactly one `done`
// {text, usage, cost_cumulative, model, duration_ms, rate_limit, session} or `error` {code, detail, session}.
// The API answers each tool call with POST /v1/turn/:run_id/tool-result (pinned to this machine, with the
// run token); POST /v1/turn/:run_id/cancel or closing the stream stops the run (the runner's ladder).
//
// Isolation (v2): init.tools must be exactly the catalogue sent (as mcp__hiku__<name>), mcp_servers exactly
// [hiku], no hook event, plugins only the built-ins; a tool_use of any other name is a breach.
// Stalls (decision 9): no event at all for `stallMs` before the first tool call or text: the run is stopped
// and started once more; after a tool call: the session is resumed once. Never after the API said the run
// ends (a live proposal or ask_user). Each retry is logged.
// Nothing here logs or returns prompt, tool data, model text, stderr, the token or the secret, except the
// model's text and the session file, which go back to the API only.

import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { CODES, codeForErrorName, codeForStatus, failure, refusal } from './errors.mjs';
import { BUILTIN_PLUGINS, neutralizeAt, toRateLimit, AT, TURN_MAX_STDOUT_BYTES } from './runner.mjs';

const FORWARDER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp-forward.mjs');
export const TURN_LIMITS = Object.freeze({ tools: 120, promptChars: 400000, systemChars: 200000, sessionB64Chars: 6 * 1024 * 1024, toolResultChars: 300000 });
/** A stored session after gzip: at most this, else it is not returned (the API rebuilds). */
export const SESSION_MAX_GZIP_BYTES = 4 * 1024 * 1024;
/**
 * Pictures (M047 pasted pictures): at most this many native image blocks per run, each at most 3.5 MiB decoded (the model
 * API's own per-image limit is 5 MB and may be counted on the base64 text) and 12 MiB together (the model's request must
 * stay under its 32 MiB cap with the text and the session).
 * Only these three types; the first bytes must be the type's real signature (the API has checked the whole
 * picture already; this is the second lock).
 */
export const IMAGE_LIMITS = Object.freeze({ count: 4, bytesEach: 3.5 * 1024 * 1024, bytesTotal: 12 * 1024 * 1024 });
/** The most base64 a request's pictures add to the body (12 MiB decoded, four-thirds in base64, and the JSON around it). */
export const IMAGES_EXTRA_BODY_BYTES = 17 * 1024 * 1024;
/** The header the API sets on a request that carries pictures: only then is the larger body read. */
export const IMAGES_HEADER = 'x-hiku-images';
export const IMAGE_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp']);
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const MCP_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const RUN_ID = /^[A-Za-z0-9_-]{8,64}$/;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEARTBEAT_MS = 10000;
/** Review finding 4: what a resumed run is told after a stall that followed a tool call (the question is in the session). */
export const RESUME_AFTER_STALL_PROMPT = 'Carry on: answer the question already asked, with what you have found.';
const MAX_TURNS = 100;
const AUTOCOMPACT_TOKENS = 200000;

/** True when the decoded start of `b64` is the real signature of `mediaType`. */
export function imageSignatureMatches(mediaType, b64) {
  let head;
  try { head = Buffer.from(b64.slice(0, 16), 'base64'); } catch { return false; }
  if (head.length < 12) return false;
  if (mediaType === 'image/png') return head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (mediaType === 'image/jpeg') return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
  if (mediaType === 'image/webp') return head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP';
  return false;
}

/** The pictures of a request, checked. Returns { value: [{mediaType, data}] } or { error }. */
function checkImages(images) {
  if (images === undefined || images === null) return { value: [] };
  if (!Array.isArray(images) || images.length > IMAGE_LIMITS.count) return { error: 'images_invalid' };
  let total = 0;
  const out = [];
  for (const img of images) {
    if (!img || typeof img !== 'object' || Array.isArray(img)) return { error: 'images_invalid' };
    for (const k of Object.keys(img)) if (k !== 'media_type' && k !== 'data') return { error: 'images_invalid' };
    const { media_type: mediaType, data } = img;
    if (typeof mediaType !== 'string' || !IMAGE_TYPES.includes(mediaType)) return { error: 'images_invalid' };
    if (typeof data !== 'string' || data.length < 16 || data.length % 4 !== 0 || data.length > Math.ceil(IMAGE_LIMITS.bytesEach / 3) * 4) return { error: 'images_invalid' };
    if (!BASE64.test(data)) return { error: 'images_invalid' };
    const bytes = (data.length / 4) * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
    total += bytes;
    if (bytes > IMAGE_LIMITS.bytesEach || total > IMAGE_LIMITS.bytesTotal) return { error: 'images_invalid' };
    if (!imageSignatureMatches(mediaType, data)) return { error: 'images_invalid' };
    out.push({ mediaType, data });
  }
  return { value: out };
}

/**
 * What goes to the CLI's stdin. No pictures: the prompt text, exactly as before. With pictures: ONE stream-json
 * user message (`--input-format stream-json`), the pictures first in the order given, then the text. Nothing
 * here is logged or written to disk.
 */
export function buildTurnStdin(prompt, images) {
  if (!images || images.length === 0) return prompt;
  const content = [
    ...images.map((img) => ({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } })),
    { type: 'text', text: prompt },
  ];
  // JSON.stringify leaves U+2028 and U+2029 raw; a receiver that splits on JavaScript line terminators would see a second
  // line shaped by untrusted text. They are escaped, so the message is exactly one line however it is split.
  const line = JSON.stringify({ type: 'user', message: { role: 'user', content } }).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return `${line}\n`;
}

/** Hand-written schema check for POST /v1/turn. Returns { value } or { error }. */
export function checkTurnBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'body_not_object' };
  const keys = new Set(['request_id', 'system_prompt', 'prompt', 'tools', 'session', 'max_usd', 'timeout_ms', 'effort', 'images']);
  for (const k of Object.keys(body)) if (!keys.has(k)) return { error: 'unknown_field' };
  const { request_id: requestId, system_prompt: systemPrompt, prompt, tools, session, max_usd: maxUsd, timeout_ms: timeoutMs, effort } = body;
  if (typeof requestId !== 'string' || !RUN_ID.test(requestId)) return { error: 'request_id_invalid' };
  if (typeof systemPrompt !== 'string' || systemPrompt.trim() === '' || systemPrompt.length > TURN_LIMITS.systemChars) return { error: 'system_prompt_invalid' };
  if (typeof prompt !== 'string' || prompt.trim() === '' || prompt.length > TURN_LIMITS.promptChars) return { error: 'prompt_invalid' };
  if ((systemPrompt + prompt).includes('\u0000')) return { error: 'nul_character' };
  if (!Array.isArray(tools) || tools.length === 0 || tools.length > TURN_LIMITS.tools) return { error: 'tools_invalid' };
  const names = new Set();
  for (const t of tools) {
    if (!t || typeof t !== 'object' || typeof t.name !== 'string' || !MCP_NAME.test(t.name) || names.has(t.name)) return { error: 'tool_invalid' };
    if (typeof t.description !== 'string' || t.description.length > 8000 || !t.input_schema || typeof t.input_schema !== 'object') return { error: 'tool_invalid' };
    names.add(t.name);
  }
  if (session !== null && session !== undefined) {
    if (typeof session !== 'object' || typeof session.id !== 'string' || !SESSION_ID.test(session.id)) return { error: 'session_invalid' };
    if (typeof session.data !== 'string' || session.data.length > TURN_LIMITS.sessionB64Chars) return { error: 'session_invalid' };
  }
  if (typeof maxUsd !== 'number' || !Number.isFinite(maxUsd) || maxUsd <= 0 || maxUsd > 5) return { error: 'max_usd_invalid' };
  if (!Number.isInteger(timeoutMs) || timeoutMs < 10000) return { error: 'timeout_invalid' };
  if (effort !== undefined && !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) return { error: 'effort_invalid' };
  const checkedImages = checkImages(body.images);
  if (checkedImages.error) return { error: checkedImages.error };
  return { value: { requestId, systemPrompt, prompt, tools, session: session ?? null, maxUsd, timeoutMs, effort: effort ?? null, images: checkedImages.value } };
}

/** The argv of a continuous run (the proven flags; no --disallowedTools, --max-turns 1 or --no-session-persistence). */
export function buildTurnArgv(config, { systemPromptPath, mcpConfigPath, maxUsd, sessionId, resume, effort, streamInput = false }) {
  return [
    '-p',
    '--model', config.model,
    '--effort', effort ?? config.effort,
    '--system-prompt-file', systemPromptPath,
    '--tools', '',
    '--strict-mcp-config',
    '--mcp-config', mcpConfigPath,
    '--allowedTools', 'mcp__hiku',
    '--disable-slash-commands',
    '--permission-mode', 'dontAsk',
    '--permission-prompts', 'none',
    '--max-turns', String(MAX_TURNS),
    '--max-budget-usd', maxUsd.toFixed(2),
    '--autocompact', String(AUTOCOMPACT_TOKENS),
    '--settings', '{"switchModelsOnFlag":false}',
    '--setting-sources', '',
    // Pictures (M047): the prompt travels as one stream-json user message with image blocks. Only then.
    ...(streamInput ? ['--input-format', 'stream-json'] : []),
    '--output-format', 'stream-json',
    '--verbose',
    // Review finding 2: a long answer or long thinking prints partial events, so it is never taken for a stall.
    '--include-partial-messages',
    ...(resume ? ['--resume', sessionId] : ['--session-id', sessionId]),
  ];
}

/** Where the CLI keeps a session for a working directory (unproven on the Linux image: checked at deploy). */
export function sessionFilePath(configDir, workDir, sessionId) {
  return path.join(configDir, 'projects', workDir.replace(/[^A-Za-z0-9]/g, '-'), `${sessionId}.jsonl`);
}

/** Isolation v2 on the init event. Returns a breach detail, or null. */
export function turnIsolationProblem(init, toolNames) {
  if (!Array.isArray(init.tools)) return 'init_tools_unreadable';
  const want = new Set(toolNames.map((n) => `mcp__hiku__${n}`));
  const got = init.tools.map((t) => (typeof t === 'string' ? t : t?.name));
  if (got.length !== want.size || got.some((n) => typeof n !== 'string' || !want.has(n))) return 'init_tools_differ';
  if (!Array.isArray(init.mcp_servers)) return 'init_mcp_servers_unreadable';
  const servers = init.mcp_servers.map((s) => (typeof s === 'string' ? s : s?.name));
  if (servers.length !== 1 || servers[0] !== 'hiku') return 'init_mcp_servers_differ';
  if (init.plugins !== undefined) {
    if (!Array.isArray(init.plugins)) return 'init_plugins_unreadable';
    const foreign = init.plugins.map((p) => (typeof p === 'string' ? p : p?.source)).filter((s) => typeof s !== 'string' || !BUILTIN_PLUGINS.includes(s));
    if (foreign.length > 0) return 'init_plugins_foreign';
  }
  return null;
}

function pickUsage(usage) {
  const n = (v) => (Number.isFinite(v) ? v : 0);
  return {
    input_tokens: n(usage?.input_tokens),
    output_tokens: n(usage?.output_tokens),
    cache_read_input_tokens: n(usage?.cache_read_input_tokens),
    cache_creation_input_tokens: n(usage?.cache_creation_input_tokens),
    thinking_tokens: n(usage?.output_tokens_details?.thinking_tokens),
  };
}

/**
 * The run manager.
 * @param {object} deps
 * @param {object} deps.config   readConfig().config
 * @param {object} deps.runner   createRunner(): runOnce, semaphore, cliVersion
 * @param {string} deps.cliVersion the pinned CLI version found at start
 * @param {Function} [deps.log]
 */
export function createTurnManager({ config, runner, cliVersion, log = () => {}, heartbeatMs = HEARTBEAT_MS }) {
  const runs = new Map();

  async function oneAttempt(run, input, { sessionId, resume, configDir, promptOverride = null }, emit) {
    const state = { inits: [], results: [], hookEvents: 0, unparseable: 0, breach: null, assistantErrors: [], refusal: false, sawTextOrTool: false, lastEventAt: Date.now() };
    const dir = await mkdtemp(path.join(config.paths.tmpDir, 'turn-'));
    const token = randomBytes(24).toString('hex');
    const controller = new AbortController();
    run.attempt = controller;
    let stalled = false;
    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.setEncoding('utf8');
      let buf = '';
      let authed = false;
      socket.on('data', (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          if (!authed) {
            if (msg?.type === 'hello' && msg.token === token) { authed = true; continue; }
            socket.destroy();
            return;
          }
          if (msg.type === 'list') {
            socket.write(`${JSON.stringify({ id: msg.id, tools: input.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.input_schema })) })}\n`);
          } else if (msg.type === 'call') {
            state.sawTextOrTool = true;
            run.calls += 1;
            const callId = randomUUID();
            run.pending.set(callId, (answer) => {
              state.lastEventAt = Date.now();
              socket.write(`${JSON.stringify({ id: msg.id, text: answer.text, is_error: answer.is_error })}\n`);
            });
            emit({ type: 'tool_call', call_id: callId, name: String(msg.name).slice(0, 64), args: msg.arguments ?? {}, n: run.calls - 1 });
          }
        }
      });
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const stallTimer = setInterval(() => {
      if (run.pending.size > 0) { state.lastEventAt = Date.now(); return; }
      if (Date.now() - state.lastEventAt > config.turn.stallMs) { stalled = true; controller.abort(); }
    }, 1000);
    const outer = () => controller.abort();
    run.signal.addEventListener('abort', outer, { once: true });
    try {
      await writeFile(path.join(dir, 'system.txt'), neutralizeAt(input.systemPrompt), { encoding: 'utf8', mode: 0o600 });
      await writeFile(path.join(dir, 'mcp.json'), JSON.stringify({ mcpServers: { hiku: { command: process.execPath, args: [FORWARDER], env: { HIKU_MCP_PORT: String(port), HIKU_MCP_TOKEN: token } } } }), { encoding: 'utf8', mode: 0o600 });
      const prompt = neutralizeAt(promptOverride ?? input.prompt);
      if (prompt.includes(AT)) return { result: failure(CODES.UNSAFE_INPUT, 'at_sign_in_prompt'), stalled: false, state };
      // Pictures go with the question itself only: a resume after a stall (promptOverride) has them in its session.
      const images = promptOverride === null && Array.isArray(input.images) ? input.images : [];
      const argv = buildTurnArgv(config, { systemPromptPath: path.join(dir, 'system.txt'), mcpConfigPath: path.join(dir, 'mcp.json'), maxUsd: input.maxUsd, sessionId, resume, effort: input.effort, streamInput: images.length > 0 });
      const outcome = await runner.runOnce(argv, {
        stdinText: buildTurnStdin(prompt, images),
        maxStdoutBytes: TURN_MAX_STDOUT_BYTES,
        env: { CLAUDE_CONFIG_DIR: configDir },
        timeoutMs: Math.min(input.timeoutMs, config.turn.maxMs),
        signal: controller.signal,
        onLine: (line) => {
          state.lastEventAt = Date.now();
          let event;
          try { event = JSON.parse(line); } catch { state.unparseable += 1; return; }
          if (!event || typeof event !== 'object') return;
          if ((typeof event.type === 'string' && event.type.startsWith('hook_')) || (event.type === 'system' && String(event.subtype ?? '').startsWith('hook_'))) state.hookEvents += 1;
          if (event.type === 'system' && event.subtype === 'init') {
            state.inits.push(event);
            const breach = turnIsolationProblem(event, input.tools.map((t) => t.name));
            if (breach && !state.breach) { state.breach = breach; controller.abort(); }
          } else if (event.type === 'assistant') {
            if (typeof event.error === 'string' || Number.isInteger(event.api_error_status)) state.assistantErrors.push({ error: event.error, status: event.api_error_status });
            if (event.message?.stop_reason === 'refusal') state.refusal = true;
            for (const c of Array.isArray(event.message?.content) ? event.message.content : []) {
              if (c?.type === 'text' && typeof c.text === 'string' && c.text.trim() !== '') {
                state.sawTextOrTool = true;
                emit({ type: 'status', text: c.text.slice(0, 4000) });
              } else if ((c?.type === 'tool_use' || c?.type === 'server_tool_use') && !(typeof c.name === 'string' && c.name.startsWith('mcp__hiku__'))) {
                if (!state.breach) { state.breach = `tool_use:${String(c.name ?? '?').replace(/[^A-Za-z0-9_.:-]/g, '?').slice(0, 60)}`; controller.abort(); }
              }
            }
          } else if (event.type === 'rate_limit_event') {
            const rl = toRateLimit(event.rate_limit_info);
            if (rl) { run.rateLimit = rl; emit({ type: 'rate_limit', rate_limit: rl }); }
          } else if (event.type === 'result') {
            state.results.push(event);
          }
        },
      });
      return { outcome, stalled, state };
    } finally {
      clearInterval(stallTimer);
      run.signal.removeEventListener('abort', outer);
      for (const s of sockets) s.destroy();
      server.close();
      for (const done of run.pending.values()) done({ text: 'The run was stopped.', is_error: true });
      run.pending.clear();
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  function classifyAttempt({ outcome, state }, run) {
    if (outcome.spawnError) return failure(CODES.SPAWN_FAILED, outcome.spawnError);
    if (state.hookEvents > 0) return failure(CODES.ISOLATION_BREACH, 'hook_event');
    if (state.breach) return failure(CODES.ISOLATION_BREACH, state.breach);
    if (run.signal.aborted) return failure(CODES.CANCELLED, 'caller_went_away');
    if (outcome.cancelled && run.endRun) return failure(CODES.CANCELLED, 'ended_by_api');
    if (outcome.timedOut) return failure(CODES.TIMEOUT, 'run_wall_clock');
    if (outcome.outputLimit) return failure(CODES.BAD_OUTPUT, 'output_limit');
    if (state.results.length > 1 || state.inits.length > 1) return failure(CODES.BAD_OUTPUT, 'more_than_one_result');
    const result = state.results[0];
    if (result?.stop_reason === 'refusal' || state.refusal) return refusal(pickUsage(result?.usage), result?.total_cost_usd);
    if (!result || result.is_error !== false) {
      for (const { error, status } of [...state.assistantErrors].reverse()) {
        const code = codeForErrorName(error) ?? codeForStatus(status);
        if (code) return failure(code, `assistant_error:${error ?? status}`);
      }
      if (result?.subtype === 'error_max_budget_usd') return failure(CODES.STEP_BUDGET, 'error_max_budget_usd');
      if (result?.subtype === 'error_max_turns') return failure(CODES.STEP_BUDGET, 'error_max_turns');
      return failure(CODES.BAD_OUTPUT, result ? 'cli_error' : 'no_result');
    }
    const init = state.inits[0];
    if (!init) return failure(CODES.BAD_OUTPUT, 'no_init');
    if (init.model !== config.model) return failure(CODES.MODEL_MISMATCH, `init_model:${init.model}`);
    const models = result.modelUsage && typeof result.modelUsage === 'object' ? Object.keys(result.modelUsage) : [];
    if (models.length === 0 || models.some((m) => m !== config.model)) return failure(CODES.MODEL_MISMATCH, `usage_models:${models.join(',') || 'none'}`);
    return {
      ok: true,
      text: typeof result.result === 'string' ? result.result : '',
      model_reported: models[0],
      usage: pickUsage(result.usage),
      cost_cumulative: Number.isFinite(result.total_cost_usd) ? result.total_cost_usd : null,
      duration_ms: outcome.durationMs,
      rate_limit: run.rateLimit ?? null,
      effort_requested: run.effort,
    };
  }

  async function readSession(configDir, sessionId) {
    try {
      const raw = await readFile(sessionFilePath(configDir, config.paths.workDir, sessionId));
      const gz = gzipSync(raw);
      if (gz.length > SESSION_MAX_GZIP_BYTES) return { id: sessionId, cli_version: cliVersion, too_large: true, bytes: raw.length };
      return { id: sessionId, cli_version: cliVersion, data: gz.toString('base64'), bytes: raw.length };
    } catch {
      return null;
    }
  }

  /**
   * Run one question. `emit` writes one NDJSON event; resolves when the run ended (done or error emitted).
   * @param {object} input checkTurnBody().value
   */
  async function runTurn(input, emit, signal) {
    // Review finding 5: heartbeats flow while the run waits for a slot, so no client takes the wait for silence.
    const heartbeat = setInterval(() => emit({ type: 'heartbeat' }), heartbeatMs);
    let release;
    try {
      release = await runner.semaphore.acquire(signal);
    } catch {
      clearInterval(heartbeat);
      emit({ type: 'error', ...failure(signal?.aborted ? CODES.CANCELLED : CODES.BUSY, signal?.aborted ? 'caller_went_away' : 'all_slots_taken') });
      return;
    }
    const runId = randomBytes(12).toString('hex');
    const runToken = randomBytes(24).toString('hex');
    const run = { id: runId, token: runToken, pending: new Map(), calls: 0, endRun: false, rateLimit: null, signal, effort: input.effort ?? config.effort, attempt: null };
    runs.set(runId, run);
    // Review finding 1: candidate data must not outlive the run on this disk. per_run: the CLI gets its own config
    // folder, removed with everything in it; shared: every session id used has its file and folder removed.
    const perRun = config.turn.configDir !== 'shared';
    const configDir = perRun ? await mkdtemp(path.join(config.paths.tmpDir, 'cfg-')) : config.paths.configDir;
    const usedIds = new Set();
    try {
      emit({ type: 'started', run_id: runId, machine_id: config.turn.machineId, run_token: runToken });
      let sessionId = input.session?.id ?? randomUUID();
      usedIds.add(sessionId);
      let resume = false;
      if (input.session) {
        try {
          const file = sessionFilePath(configDir, config.paths.workDir, input.session.id);
          await mkdir(path.dirname(file), { recursive: true });
          await writeFile(file, gunzipSync(Buffer.from(input.session.data, 'base64')), { mode: 0o600 });
          resume = true;
        } catch {
          // An unreadable session: a new one (the API rebuilt the prompt from its messages if it sent none).
          sessionId = randomUUID();
          usedIds.add(sessionId);
          emit({ type: 'session_dropped' });
        }
      }
      let attempt = await oneAttempt(run, input, { sessionId, resume, configDir }, emit);
      // Decision 9: one retry after a stall, never after the API ended the run (live proposal, ask_user).
      if (attempt.stalled && !run.endRun && !signal.aborted) {
        const afterTool = attempt.state.sawTextOrTool;
        log('turn_retry', { request_id: input.requestId, reason: afterTool ? 'stall_after_tool' : 'stall_before_output' });
        emit({ type: 'retry', reason: afterTool ? 'stall_after_tool' : 'stall_before_output' });
        if (afterTool) {
          // Review finding 4: the question is already in the session; one fixed line, not the prompt again.
          attempt = await oneAttempt(run, input, { sessionId, resume: true, configDir, promptOverride: RESUME_AFTER_STALL_PROMPT }, emit);
        } else {
          if (!resume) {
            sessionId = randomUUID();
            usedIds.add(sessionId);
          }
          attempt = await oneAttempt(run, input, { sessionId, resume, configDir }, emit);
        }
      }
      const result = attempt.result ?? (attempt.stalled ? failure(CODES.TIMEOUT, 'stalled_twice') : classifyAttempt(attempt, run));
      const session = await readSession(configDir, sessionId);
      // A failed run that reached the model still costs: its cumulative cost goes back for billing.
      const spent = attempt.state?.results?.[0];
      const failedCost = !result.ok && Number.isFinite(spent?.total_cost_usd) ? { cost_cumulative: spent.total_cost_usd, usage: result.usage ?? pickUsage(spent.usage) } : {};
      emit(result.ok ? { type: 'done', ...result, session } : { type: 'error', ...result, ...failedCost, session });
      log('turn_end', { request_id: input.requestId, ok: result.ok, code: result.ok ? undefined : result.code, cost_usd: result.ok ? result.cost_cumulative ?? undefined : undefined, bytes: session?.bytes });
    } finally {
      clearInterval(heartbeat);
      runs.delete(runId);
      await removeSessionFiles(configDir, perRun, usedIds);
      release();
    }
  }

  async function removeSessionFiles(configDir, perRun, ids) {
    if (perRun) {
      await rm(configDir, { recursive: true, force: true }).catch(() => log('turn_cleanup_failed', { reason: 'config_dir' }));
      return;
    }
    for (const id of ids) {
      const file = sessionFilePath(configDir, config.paths.workDir, id);
      await rm(file, { force: true }).catch(() => log('turn_cleanup_failed', { reason: 'session_file' }));
      await rm(file.replace(/\.jsonl$/, ''), { recursive: true, force: true }).catch(() => log('turn_cleanup_failed', { reason: 'session_folder' }));
    }
  }

  /** POST /v1/turn/:id/tool-result. Answers an HTTP status. */
  function deliver(runId, token, body) {
    const run = runs.get(runId);
    if (!run) return 409; // not on this machine (or already over): the API retries, then ends the run
    if (token !== run.token) return 401;
    if (!body || typeof body.call_id !== 'string' || typeof body.text !== 'string' || body.text.length > TURN_LIMITS.toolResultChars) return 400;
    const done = run.pending.get(body.call_id);
    if (!done) return 404;
    run.pending.delete(body.call_id);
    if (body.end_run === true) run.endRun = true;
    done({ text: body.text, is_error: body.is_error === true });
    return 200;
  }

  /** POST /v1/turn/:id/cancel. */
  function cancel(runId, token) {
    const run = runs.get(runId);
    if (!run) return 409;
    if (token !== run.token) return 401;
    run.endRun = true;
    run.attempt?.abort();
    return 200;
  }

  return { runTurn, deliver, cancel, runs };
}
