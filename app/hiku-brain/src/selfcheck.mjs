// Image self-checks for CI and the deploy workflow. No model call is ever made.
//
//   node src/selfcheck.mjs argv
//     Runs the installed `claude` with exactly the runner's R11 argv (src/runner.mjs buildArgv),
//     the allowlisted child environment WITHOUT a token, and a throwaway system-prompt file.
//     `--system-prompt-file` and `--max-turns` are not in `claude --help` (R11), so this proves
//     the pinned CLI still parses every flag: the run must not end in an option-parsing error.
//     A control run with a made-up flag must be rejected, which proves the check can fail. The
//     real init event must pass the R12 isolation assertion, plugins included (F8a).
//     The same option-parsing proof then runs for a continuous run's argv (src/turn.mjs buildTurnArgv),
//     once as a new session and once as a resume: those flags (--mcp-config, --allowedTools,
//     --autocompact, --include-partial-messages, --session-id, --resume) are not in the step's argv.
//     Meant to run with no network (CI: docker run --network none), so nothing leaves the box.
//
//   node src/selfcheck.mjs health [--build <id>]
//     GET http://127.0.0.1:$HIKU_BRAIN_PORT/v1/health with this machine's own HIKU_BRAIN_SECRET;
//     prints the health JSON (it holds no secret) and exits 0 only when the pinned CLI matches
//     (and, with --build, when the brain runs that build).

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { readConfig } from './env.mjs';
import { BUILTIN_PLUGINS, buildArgv, createRunner, isolationProblem, StreamState } from './runner.mjs';
import { buildTurnArgv } from './turn.mjs';

const PARSE_ERROR = /unknown option|unknown argument|unknown command|too many arguments|option '[^']+' argument missing|error: option/i;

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
    // A continuous run's argv: the pinned CLI must parse every flag of it too, for a new session and for a
    // resume. The MCP server named here never starts a tool call: with no token the run ends before the model.
    const mcpConfig = path.join(dir, 'mcp.json');
    await writeFile(mcpConfig, JSON.stringify({ mcpServers: { hiku: { command: process.execPath, args: ['-e', 'process.exit(0)'] } } }), { mode: 0o600 });
    for (const resume of [false, true]) {
      const turn = await capture(buildTurnArgv(config, { systemPromptPath: promptFile, mcpConfigPath: mcpConfig, maxUsd: 0.5, sessionId: randomUUID(), resume }));
      if (turn.run.spawnError) throw new Error(`claude could not be started for a continuous run (${turn.run.spawnError})`);
      const turnParseError = turn.out.match(PARSE_ERROR);
      if (turnParseError) throw new Error(`the pinned CLI rejected the continuous-run argv (${resume ? 'resume' : 'new session'}): ${turnParseError[0]}`);
      console.log(`continuous-run argv accepted (${resume ? 'resume' : 'new session'}; exit ${turn.run.exitCode ?? turn.run.signal}${turn.run.timedOut ? ', stopped after 60 s' : ''})`);
    }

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

const [mode, flag, value] = process.argv.slice(2);
try {
  if (mode === 'argv') await checkArgv();
  else if (mode === 'health') await checkHealth(flag === '--build' ? value : undefined);
  else throw new Error('usage: node src/selfcheck.mjs argv | health [--build <id>]');
} catch (err) {
  console.error(`selfcheck failed: ${err.message}`);
  process.exitCode = 1;
}
