// A fake `claude` for the brain tests and the CI image smoke run. It never calls a model.
//
//   node fake-claude.mjs <scenario> <record-file|-> [...the argv the brain passes]
//
// <scenario> is a .jsonl file replayed line by line to stdout (lines whose JSON has a `__fake`
// key are directives, not output: {"__fake":{"sleep_ms":20}}, {"__fake":{"raw":"text"}},
// {"__fake":{"bytes_b64":"..."}} writes those raw bytes (a UTF-8 character may be split across
// two of them), {"__fake":{"stderr":"text"}}, {"__fake":{"exit":1}}), or one of the words:
//   hang         read stdin, print an init line, then never exit; ignores SIGINT and SIGTERM
//                (where the platform delivers them), so only SIGKILL ends it
//   hang-clean   never exit by itself, exit 130 on SIGINT (the CLI's clean interrupt)
//   grandchild   start a detached grandchild that inherits stdout and lives up to 15 s, write its
//                pid to <record-file>.grandchild, print an init line and exit at once: the
//                pipe stays open after this process is gone (the brain's hard stop must end it)
// With --version anywhere in the argv it prints "<pinned> (Claude Code)", reading the pin from
// ../CLAUDE_CODE_VERSION next to this file (the scenario word version=<x> overrides it).
// When <record-file> is not "-", it writes {argv, env, cwd, stdin, system_prompt} there first.
//
// Arguments, not environment variables, select the scenario: the brain hands the CLI an
// allowlisted environment, so nothing else would reach this process.

import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const [scenario = '', recordPath = '-', ...argv] = process.argv.slice(2);
// Started with no scenario (for example picked up as a file by a test runner): do nothing.
if (scenario === '') process.exit(0);

if (argv.includes('--version')) {
  const pinned = scenario.startsWith('version=')
    ? scenario.slice('version='.length)
    : readFileSync(path.join(here, '..', 'CLAUDE_CODE_VERSION'), 'utf8').trim();
  process.stdout.write(`${pinned} (Claude Code)\n`);
  process.exit(0);
}

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const INIT = '{"type":"system","subtype":"init","cwd":"/run/hiku/empty","session_id":"00000000-0000-4000-8000-000000000000","tools":[],"mcp_servers":[],"model":"claude-opus-5-6","permissionMode":"dontAsk","slash_commands":[],"apiKeySource":"none","plugins":[]}';

const stdin = await readStdin();
if (recordPath !== '-') {
  const i = argv.indexOf('--system-prompt-file');
  let systemPrompt = null;
  if (i >= 0) {
    try { systemPrompt = readFileSync(argv[i + 1], 'utf8'); } catch { systemPrompt = null; }
  }
  writeFileSync(recordPath, JSON.stringify({ argv, env: { ...process.env }, cwd: process.cwd(), stdin, system_prompt: systemPrompt }));
}

if (scenario === 'grandchild') {
  const grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
    detached: true,
    stdio: ['ignore', 'inherit', 'inherit'],
    windowsHide: true,
  });
  if (recordPath !== '-') writeFileSync(`${recordPath}.grandchild`, String(grandchild.pid));
  grandchild.unref();
  process.stdout.write(`${INIT}\n`);
  process.exitCode = 0;
} else if (scenario === 'hang' || scenario === 'hang-clean') {
  if (scenario === 'hang') {
    process.on('SIGINT', () => {});
    process.on('SIGTERM', () => {});
  } else {
    process.on('SIGINT', () => process.exit(130));
  }
  process.stdout.write(`${INIT}\n`);
  setInterval(() => {}, 1000);
} else {
  const lines = readFileSync(scenario, 'utf8').split(/\r?\n/).filter((l) => l.trim() !== '');
  let exitCode = 0;
  for (const line of lines) {
    let parsed = null;
    try { parsed = JSON.parse(line); } catch { parsed = null; }
    const directive = parsed && typeof parsed === 'object' ? parsed.__fake : undefined;
    if (directive === undefined) {
      process.stdout.write(`${line}\n`);
      continue;
    }
    if (directive.sleep_ms) await sleep(directive.sleep_ms);
    if (typeof directive.raw === 'string') process.stdout.write(`${directive.raw}\n`);
    if (typeof directive.bytes_b64 === 'string') {
      await new Promise((resolve) => process.stdout.write(Buffer.from(directive.bytes_b64, 'base64'), resolve));
    }
    if (typeof directive.stderr === 'string') process.stderr.write(`${directive.stderr}\n`);
    if (Number.isInteger(directive.exit)) { exitCode = directive.exit; break; }
  }
  process.exitCode = exitCode;
}
