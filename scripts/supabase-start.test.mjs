#!/usr/bin/env node

/**
 * supabase-start.test.mjs: scripts/supabase-test.sh tries the start of the local Supabase again when a port was
 * taken for a moment, and only then. Runs the real function with stand-ins for the Supabase command and `sleep`.
 *
 * Run: node scripts/supabase-start.test.mjs
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const script = readFileSync(new URL('./supabase-test.sh', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const start = script.match(/^start_supabase\(\) \{\n[\s\S]*?\n\}\n/m)?.[0];
assert.ok(start, 'supabase-test.sh has start_supabase()');
assert.equal(script.match(/^start_supabase$/gm)?.length, 1, 'supabase-test.sh starts the stack through it, once');
assert.equal(script.match(/supabase_cli start/g)?.length, 1, 'and in no other way');
assert.doesNotMatch(script, /start_supabase *(?:\|\||&&|;)|if start_supabase/, 'a start that failed stops the script');

const TAKEN = 'failed to bind host port 0.0.0.0:54324/tcp: address already in use';
/** Runs the function where start number n prints results[n] and fails, or succeeds when that is 'ok'. */
function run(results) {
  const cases = results.map((text, i) => `${i + 1}) ${text === 'ok' ? 'echo started; return 0' : `echo '${text}' >&2; return 1`} ;;`).join('\n');
  const { stdout, status } = spawnSync('bash', ['-s'], {
    encoding: 'utf8',
    input: `set -euo pipefail
calls="$(mktemp)"; trap 'rm -f "$calls"' EXIT
log() { echo "log $*"; }
sleep() { echo "sleep $1"; }
supabase_cli() {
  echo "$1" >> "$calls"
  if [ "$1" != start ]; then return 0; fi
  case "$(grep -c '^start$' "$calls")" in
${cases}
  *) echo 'one start too many'; return 1 ;;
  esac
}
${start}
finish() { echo "calls $(tr '\\n' ' ' < "$calls")"; }
trap 'finish; rm -f "$calls"' EXIT
start_supabase
echo reached
`,
  });
  return {
    ok: status === 0 && /^reached$/m.test(stdout),
    calls: stdout.match(/^calls (.*)$/m)?.[1].trim(),
    pauses: [...stdout.matchAll(/^sleep (\d+)$/gm)].map((m) => Number(m[1])),
    stdout,
  };
}

let checks = 0;
const check = (name, fn) => {
  fn();
  checks += 1;
  console.log(`ok - ${name}`);
};

check('a start that works is done once', () => {
  const got = run(['ok']);
  assert.deepEqual([got.ok, got.calls, got.pauses], [true, 'start', []]);
});
check('a port that was taken is tried again after a clean stop and a pause', () => {
  const got = run([TAKEN, 'ok']);
  assert.deepEqual([got.ok, got.calls, got.pauses], [true, 'start stop start', [15]]);
  assert.match(got.stdout, /address already in use/, 'the reason stays in the log');
});
check('a port that stays taken fails after the third start', () => {
  const got = run([TAKEN, TAKEN, TAKEN]);
  assert.deepEqual([got.ok, got.calls, got.pauses], [false, 'start stop start stop start', [15, 30]]);
});
check('any other failure is not tried again', () => {
  for (const reason of ['ERROR: relation "x" does not exist (SQLSTATE 42P01)', 'failed to pull docker image', '']) {
    const got = run([reason, 'ok']);
    assert.deepEqual([got.ok, got.calls, got.pauses], [false, 'start', []], reason);
  }
  assert.equal(run([TAKEN, 'ERROR: syntax error', 'ok']).calls, 'start stop start', 'also after a first try');
});

console.log(`${checks} checks passed`);
