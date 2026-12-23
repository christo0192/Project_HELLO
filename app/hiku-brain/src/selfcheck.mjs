// Image self-checks for CI and the deploy workflow. No model call is ever made.
//
//   node src/selfcheck.mjs argv
//     Runs the installed `claude` with exactly the runner's R11 argv (src/runner.mjs buildArgv),
//     the allowlisted child environment WITHOUT a token, and a throwaway system-prompt file.
//     `--system-prompt-file` and `--max-turns` are not in `claude --help` (R11), so this proves
//     the pinned CLI still parses every flag: the run must not end in an option-parsing error.
//     A control run with a made-up flag must be rejected, which proves the check can fail. The
//     real init event must pass the R12 isolation assertion, plugins included (F8a).
//     Meant to run with no network (CI: docker run --network none), so nothing leaves the box.
//     It also runs the continuous run's own argv (turn.mjs buildTurnArgv) three ways: text only, with pictures
//     (`--input-format stream-json`, one user message with image blocks on stdin) for a new session, and the same
//     with `--resume`. Each must be accepted by the real CLI, and a garbage stdin line in the picture form must be
//     rejected as such (the control), so the check can tell a read line from an unread one.
//
//   node src/selfcheck.mjs health [--build <id>]
//     GET http://127.0.0.1:$HIKU_BRAIN_PORT/v1/health with this machine's own HIKU_BRAIN_SECRET;
//     prints the health JSON (it holds no secret) and exits 0 only when the pinned CLI matches
//     (and, with --build, when the brain runs that build).

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readConfig } from './env.mjs';
import { BUILTIN_PLUGINS, buildArgv, createRunner, isolationProblem, StreamState } from './runner.mjs';
import { buildTurnArgv, buildTurnStdin } from './turn.mjs';

const PARSE_ERROR = /unknown option|unknown argument|unknown command|too many arguments|option '[^']+' argument missing|error: option/i;
/** What the CLI prints when it cannot read a stream-json input line (proven on 2.1.356; garbage in, this out). */
const STREAM_INPUT_ERROR = /Error parsing streaming input|Invalid input format|only valid with|requires --output-format/i;
/** A 1x1 PNG: only its signature matters; the run ends at the CLI's own not-signed-in answer, never at the model. */
/** Text with the two line separators JSON leaves raw: the picture run must still be read as ONE stream-json line. */
const PICTURED_PROMPT = 'reply OK\u2028{"type":"user"}\u2029reply OK';
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/**
 * The continuous run's argv, three ways, against the real CLI (no model call: the image has no login and no network).
 * The MCP config is empty, so the init event must pass the same isolation assertion the step check applies (no tools, no
 * MCP server, only the built-in plugins), on the text run and on the pictured run alike. What is proven: every flag is
 * accepted, picture input is read as stream-json even when the text holds U+2028 and U+2029 (control: a garbage line is
 * refused as such) and `--resume` is accepted next to `--input-format stream-json`.
 */
export async function checkTurnArgv({ config, runner, dir, promptFile }) {
  const mcpConfigPath = path.join(dir, 'mcp.json');
  await writeFile(mcpConfigPath, JSON.stringify({ mcpServers: {} }), { mode: 0o600 });
  const base = { systemPromptPath: promptFile, mcpConfigPath, maxUsd: 0.5 };
  const capture = async (args, stdinText) => {
    let out = '';
    let lines = 0;
    const state = new StreamState();
    const run = await runner.runOnce(args, {
      stdinText,
      timeoutMs: 60000,
      onLine: (line) => { out += `${line}\n`; lines += 1; state.feed(line); },
      onStderr: (chunk) => { out += chunk.toString('utf8'); },
    });
    if (run.spawnError) throw new Error(`claude could not be started (${run.spawnError})`);
    return { out, run, state, lines };
  };
  const reject = (name, out) => {
    const parse = out.match(PARSE_ERROR) ?? out.match(STREAM_INPUT_ERROR);
    if (parse) throw new Error(`the pinned CLI rejected the continuous run's ${name} argv: ${parse[0]}`);
  };
  const images = [{ mediaType: 'image/png', data: TINY_PNG_B64 }];

  const text = await capture(buildTurnArgv(config, { ...base, sessionId: randomUUID(), resume: false }), 'reply OK');
  reject('text-only', text.out);
  if (text.state.inits.length === 0) throw new Error('the continuous run (text only) emitted no init event');
  const textProblem = isolationProblem(text.state.inits[0]);
  if (textProblem) throw new Error(`isolation assertion failed on the continuous run (text only): ${textProblem}`);
  console.log(`turn argv, text only: accepted (init seen, ${text.lines} line(s))`);

  const pictured = await capture(buildTurnArgv(config, { ...base, sessionId: randomUUID(), resume: false, streamInput: true }), buildTurnStdin(PICTURED_PROMPT, images));
  reject('picture (new session)', pictured.out);
  if (pictured.state.inits.length === 0) throw new Error('the continuous run with pictures emitted no init event: its stdin line was not read');
  const picturedProblem = isolationProblem(pictured.state.inits[0]);
  if (picturedProblem) throw new Error(`isolation assertion failed on the continuous run with pictures: ${picturedProblem}`);
  console.log(`turn argv, pictures, new session: accepted (init seen, ${pictured.lines} line(s))`);

  const resumed = await capture(buildTurnArgv(config, { ...base, sessionId: randomUUID(), resume: true, streamInput: true }), buildTurnStdin(PICTURED_PROMPT, images));
  reject('picture (resume)', resumed.out);
  // No such session exists here, so the CLI answers "No conversation found" after it has accepted every flag.
  if (resumed.state.inits.length === 0 && !/No conversation found/i.test(resumed.out)) throw new Error('the continuous run with pictures and --resume ended without reading its flags');
  console.log('turn argv, pictures, --resume: accepted');

  const control = await capture(buildTurnArgv(config, { ...base, sessionId: randomUUID(), resume: false, streamInput: true }), 'this is not a stream-json line\n');
  if (!STREAM_INPUT_ERROR.test(control.out)) throw new Error('control run: a garbage stdin line was not refused, so this check cannot tell a read line from an unread one');
  console.log('turn control accepted: a garbage stream-json line is refused by the CLI');
}

async function checkArgv() {
  // Defaults only (model, effort, budget, paths); the token is left out on purpose.
  const { config: base } = readConfig({ HIKU_BRAIN_SECRET: 'selfcheck-placeholder-secret-not-used-anywhere' });
  const config = { ...base, oauthToken: '', stepTimeoutMs: 60000 };
  const runner = createRunner({ config });
  const dir = await mkdtemp(path.join(config.paths.tmpDir, 'selfcheck-'));
  try {
    const promptFile = path.join(dir, 'system.txt');
    await writeFile(promptFile, 'Reply with the single word OK.', { mode: 0o600 });

    const capture = async (args) => {
      let out = '';
      const state = new StreamState();
      const run = await runner.runOnce(args, {
        stdinText: 'reply OK',
        timeoutMs: 60000,
        onLine: (line) => { out += `${line}\n`; state.feed(line); },
        onStderr: (chunk) => { out += chunk.toString('utf8'); },
      });
      return { out, run, state };
    };

    const real = await capture(buildArgv(config, promptFile));
    if (real.run.spawnError) throw new Error(`claude could not be started (${real.run.spawnError})`);
    const parseError = real.out.match(PARSE_ERROR);
    if (parseError) throw new Error(`the pinned CLI rejected the brain argv: ${parseError[0]}`);
    const init = real.state.inits[0];
    console.log(`argv accepted (exit ${real.run.exitCode ?? real.run.signal}${real.run.timedOut ? ', stopped after 60 s' : ''}; `
      + `${real.state.lines} stream line(s); init ${init ? `seen, isolation ${isolationProblem(init) ?? 'clean'}` : 'not emitted'})`);
    // F8a: the image's own init must pass the exact R12 assertion the brain applies to every step,
    // so a CLI bump that changes its tools, MCP servers or built-in plugins fails CI here.
    if (!init) throw new Error('the real CLI emitted no init event, so the isolation assertion (R12) could not be confirmed for this image');
    const plugins = Array.isArray(init.plugins) ? init.plugins.map((p) => (typeof p === 'string' ? p : p?.source)) : [];
    console.log(`init plugins: ${plugins.join(', ') || 'none'} (allowed: ${BUILTIN_PLUGINS.join(', ')})`);
    const problem = isolationProblem(init);
    if (problem) {
      throw new Error(problem.startsWith('init_plugins:')
        ? `the real CLI lists plugin(s) outside the R12 allowlist (src/runner.mjs BUILTIN_PLUGINS): ${problem.slice('init_plugins:'.length)}`
        : `isolation assertion failed on the real CLI: ${problem}`);
    }

    const control = await capture(['-p', '--hiku-selfcheck-no-such-flag', '--output-format', 'stream-json', '--verbose']);
    if (!PARSE_ERROR.test(control.out)) {
      throw new Error('control run: the CLI accepted a made-up flag, so this check cannot tell a rejected flag from an accepted one');
    }
    console.log('control accepted: a made-up flag is rejected by the CLI');

    await checkTurnArgv({ config, runner, dir, promptFile });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function checkHealth(build) {
  const secret = process.env.HIKU_BRAIN_SECRET ?? '';
  const port = Number(process.env.HIKU_BRAIN_PORT ?? 8080);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/v1/health', method: 'GET',
      headers: { authorization: `Bearer ${secret}` }, timeout: 10000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode !== 200) { reject(new Error(`health answered ${res.statusCode}`)); return; }
        const health = JSON.parse(text);
        console.log(JSON.stringify(health));
        if (!health.cli?.match) { reject(new Error('the installed CLI does not match CLAUDE_CODE_VERSION')); return; }
        if (build && health.build !== build) { reject(new Error(`the brain runs build ${health.build}, expected ${build}`)); return; }
        resolve();
      });
    });
    req.on('timeout', () => req.destroy(new Error('health timed out')));
    req.on('error', reject);
    req.end();
  });
}

// Run as a command (not when a test imports checkTurnArgv).
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [mode, flag, value] = process.argv.slice(2);
  try {
    if (mode === 'argv') await checkArgv();
    else if (mode === 'health') await checkHealth(flag === '--build' ? value : undefined);
    else throw new Error('usage: node src/selfcheck.mjs argv | health [--build <id>]');
  } catch (err) {
    console.error(`selfcheck failed: ${err.message}`);
    process.exitCode = 1;
  }
}
