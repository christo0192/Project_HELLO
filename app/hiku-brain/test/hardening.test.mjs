// Review round 1 (PR #587): UTF-8 across chunks (M1), `@` mentions never reach the CLI (M2), the
// hard stop after SIGKILL (F4), and the start-up directory checks (F5).

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, test } from 'node:test';
import { prepareDirectories } from '../src/server.mjs';
import { createRunner, FULLWIDTH_AT, neutralizeAt } from '../src/runner.mjs';
import { fakeRunner, fixture, resultOf, scratch, testConfig, variant } from './helpers.mjs';

const area = scratch();
after(() => area.cleanup());
const config = testConfig(area.paths);
let n = 0;
const recordFile = () => area.file(`record-h-${n += 1}.json`);

// ── M1 ──

test('M1: a reply whose UTF-8 characters are split across stdout chunks comes back byte-exact', async () => {
  const TEXT = 'Ok \u2014 caf\u00e9 \u0928\u092e\u0938\u094d\u0924\u0947, and a fence:\n```hiku-actions\n{"ask": []}\n```';
  const file = variant(area.root, 'success.jsonl', (ev) => {
    const result = resultOf(ev);
    result.result = TEXT;
    const line = Buffer.from(`${JSON.stringify(result)}\n`, 'utf8');
    // Cut inside the em dash (3 bytes), inside the e-acute (2 bytes) and inside the first
    // Devanagari letter (3 bytes): each piece ends with an incomplete character.
    const cuts = ['\u2014', '\u00e9', '\u0928'].map((ch) => line.indexOf(Buffer.from(ch, 'utf8')) + 1);
    assert.ok(cuts.every((c) => c > 0) && cuts[0] < cuts[1] && cuts[1] < cuts[2]);
    const pieces = [line.subarray(0, cuts[0]), line.subarray(cuts[0], cuts[1]), line.subarray(cuts[1], cuts[2]), line.subarray(cuts[2])];
    const directives = pieces.flatMap((piece, i) => [
      ...(i > 0 ? [{ __fake: { sleep_ms: 40 } }] : []),
      { __fake: { bytes_b64: piece.toString('base64') } },
    ]);
    return [...ev.filter((e) => e.type !== 'result'), ...directives];
  });
  const result = await fakeRunner(config, file).step({ systemPrompt: 'p', transcript: 't' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.text, TEXT);
  assert.ok(!result.text.includes('\uFFFD'), 'no replacement character');
  assert.deepEqual(Buffer.from(result.text, 'utf8'), Buffer.from(TEXT, 'utf8'));
});

// ── M2 ──

const AT_INPUTS = [
  ['a path mention', 'please read @/proc/self/environ now'],
  ['a quoted path', 'look at @"C:/abs/path/canary.txt" and @./canary.txt'],
  ['an e-mail address', 'write to someone@example.invalid about it'],
  ['@ at the very start', '@canary.txt'],
  ['@ after a newline and after a tab', 'first line\n@canary.txt\tthen\t@other.txt'],
  ['many @ in a row', '@@@@@@ and @ @ @'],
];

test('M2: neutralizeAt replaces every U+0040 with exactly U+FF20 and nothing else', () => {
  assert.equal(FULLWIDTH_AT, '\uFF20');
  assert.equal(FULLWIDTH_AT.codePointAt(0), 0xff20);
  assert.equal(neutralizeAt('a@b @c\n@d'), 'a\uFF20b \uFF20c\n\uFF20d');
  assert.equal(neutralizeAt('no sign here'), 'no sign here');
});

for (const [label, input] of AT_INPUTS) {
  test(`M2: the CLI receives no "@" on stdin or in the prompt file (${label})`, async () => {
    const record = recordFile();
    const result = await fakeRunner(config, fixture('success.jsonl'), { record })
      .step({ systemPrompt: `System prompt with ${input}`, transcript: `<user seq=1>${input}</user>` });
    assert.equal(result.ok, true, JSON.stringify(result));
    const seen = JSON.parse(readFileSync(record, 'utf8'));
    for (const [name, text, original] of [['stdin', seen.stdin, `<user seq=1>${input}</user>`],
      ['prompt file', seen.system_prompt, `System prompt with ${input}`]]) {
      assert.ok(!text.includes('\u0040'), `${name} contains U+0040`);
      assert.equal(text, original.replaceAll('\u0040', '\uFF20'), `${name} is the input with every @ made fullwidth`);
      const count = [...original].filter((c) => c === '\u0040').length;
      assert.equal([...text].filter((c) => c.codePointAt(0) === 0xff20).length, count + [...original].filter((c) => c === '\uFF20').length);
    }
  });
}

test('M2: if a future edit lets a U+0040 through, the step fails closed with unsafe_input and the CLI never starts', async () => {
  for (const [systemPrompt, transcript, detail] of [
    ['clean prompt', 'hello @canary.txt', 'at_sign_in_transcript'],
    ['prompt @canary.txt', 'clean transcript', 'at_sign_in_system_prompt'],
  ]) {
    const record = recordFile();
    const runner = fakeRunner(config, fixture('success.jsonl'), { record, neutralize: (text) => text });
    const result = await runner.step({ systemPrompt, transcript });
    assert.deepEqual(result, { ok: false, code: 'unsafe_input', detail });
    assert.equal(existsSync(record), false, 'the CLI was not started');
    assert.equal(runner.semaphore.inUse, 0);
  }
});

// ── F4 ──

/** A child that never emits 'close' (its pipes stay open) and only "dies" on SIGKILL. */
function stuckChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin.resume();
  return child;
}

test('F4: after SIGKILL a hard stop destroys the pipes and finishes the step, even with no close event', async () => {
  const children = [];
  const sent = [];
  const cfg = testConfig(area.paths, {}, { stepTimeoutMs: 100 });
  const runner = createRunner({
    config: cfg,
    spawnImpl: () => { const c = stuckChild(); children.push(c); return c; },
    killImpl: (child, signal) => { sent.push(signal); if (signal === 'SIGKILL') child.emit('exit', null, 'SIGKILL'); },
    ladder: { interruptToTermMs: 50, termToKillMs: 50, killToHardStopMs: 50 },
  });
  const result = await runner.step({ systemPrompt: 'p', transcript: 't' });
  assert.deepEqual(result, { ok: false, code: 'timeout', detail: 'after_ms:100,hard_stop' });
  assert.deepEqual(sent, ['SIGINT', 'SIGTERM', 'SIGKILL']);
  assert.ok(children[0].stdout.destroyed && children[0].stderr.destroyed && children[0].stdin.destroyed, 'pipes destroyed');
  assert.equal(runner.semaphore.inUse, 0, 'the slot is released');
});

test('F4: a child that already exited but left its pipe open is hard-stopped too (cancelled)', async () => {
  const runner = createRunner({
    config: testConfig(area.paths, {}, { stepTimeoutMs: 60000 }),
    spawnImpl: () => { const c = stuckChild(); setImmediate(() => c.emit('exit', 0, null)); return c; },
    killImpl: () => { throw new Error('no signal is sent to an exited child'); },
    ladder: { interruptToTermMs: 30, termToKillMs: 30, killToHardStopMs: 30 },
  });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 50);
  const result = await runner.step({ systemPrompt: 'p', transcript: 't', signal: controller.signal });
  assert.deepEqual(result, { ok: false, code: 'cancelled', detail: 'caller_went_away,hard_stop' });
  assert.deepEqual(result.signalsSent, []);
});

test('F4: a real launcher whose detached grandchild keeps stdout open cannot hold the slot', async () => {
  const record = recordFile();
  const runner = fakeRunner(testConfig(area.paths, {}, { stepTimeoutMs: 1500 }), 'grandchild', {
    record,
    ladder: { interruptToTermMs: 100, termToKillMs: 100, killToHardStopMs: 100 },
  });
  let pid = null;
  try {
    const started = Date.now();
    const result = await runner.step({ systemPrompt: 'p', transcript: 't' });
    pid = Number(readFileSync(`${record}.grandchild`, 'utf8'));
    assert.equal(result.code, 'timeout');
    assert.match(result.detail, /^after_ms:1500(,hard_stop)?$/);
    assert.ok(Date.now() - started < 10000, 'finished well before the grandchild would have exited');
    assert.equal(runner.semaphore.inUse, 0);
  } finally {
    if (!pid && existsSync(`${record}.grandchild`)) pid = Number(readFileSync(`${record}.grandchild`, 'utf8'));
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
  }
});

// ── F5 ──

function dirs(name) {
  const root = path.join(area.root, `dirs-${name}`);
  const paths = { home: path.join(root, 'home'), workDir: path.join(root, 'empty'), configDir: path.join(root, 'claude'), tmpDir: path.join(root, 'tmp') };
  for (const dir of Object.values(paths)) mkdirSync(dir, { recursive: true });
  // As in the image: home and the working directory are read-only, the other two writable.
  const writable = async (dir) => dir === paths.configDir || dir === paths.tmpDir;
  return { paths, writable };
}

test('F5: the happy path passes and empties the config dir and the prompt temp root', async () => {
  const { paths, writable } = dirs('happy');
  mkdirSync(path.join(paths.configDir, 'plugins'), { recursive: true });
  writeFileSync(path.join(paths.configDir, 'settings.json'), '{"hooks":{}}');
  mkdirSync(path.join(paths.tmpDir, 'step-left-behind'), { recursive: true });
  writeFileSync(path.join(paths.tmpDir, 'step-left-behind', 'system.txt'), 'old prompt');
  assert.deepEqual(await prepareDirectories(paths, { writable }), []);
  assert.deepEqual(readdirSync(paths.configDir), []);
  assert.deepEqual(readdirSync(paths.tmpDir), []);
});

test('F5: a writable HOME or working directory is refused', async () => {
  const { paths, writable } = dirs('writable');
  const problems = await prepareDirectories(paths, { writable: async (dir) => dir === paths.home || (await writable(dir)) });
  assert.deepEqual(problems, [`${paths.home} must not be writable by the brain`]);
  const both = await prepareDirectories(paths, { writable: async () => true });
  assert.deepEqual(both, [`${paths.home} must not be writable by the brain`, `${paths.workDir} must not be writable by the brain`]);
});

test('F5: a non-empty working directory or HOME is refused', async () => {
  const { paths, writable } = dirs('nonempty');
  writeFileSync(path.join(paths.workDir, 'CLAUDE.md'), 'planted');
  mkdirSync(path.join(paths.home, '.claude'));
  assert.deepEqual(await prepareDirectories(paths, { writable }), [`${paths.home} must be empty`, `${paths.workDir} must be empty`]);
});

test('F5: missing directories and an unwritable config dir are refused', async () => {
  const { paths, writable } = dirs('missing');
  const gone = { ...paths, home: path.join(area.root, 'no-such-home'), tmpDir: path.join(area.root, 'no-such-tmp') };
  const problems = await prepareDirectories(gone, { writable: async (dir) => dir !== paths.configDir && (await writable(dir)) });
  assert.deepEqual(problems, [`${gone.home} is missing`, `${paths.configDir} must be writable by the brain`, `${gone.tmpDir} is missing or cannot be emptied`]);
});

test('F5: the default writability check reports a writable directory as writable', async () => {
  const { isWritable } = await import('../src/server.mjs');
  assert.equal(await isWritable(area.root), true);
  assert.equal(await isWritable(path.join(area.root, 'no-such-dir')), false);
});

