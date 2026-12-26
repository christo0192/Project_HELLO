/**
 * scripts/fetch-supabase-cli.sh, run for real against a stand-in for curl. The file it fetches is given the
 * production database password later in the deploy, so nothing but the recorded file may be unpacked.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../scripts/fetch-supabase-cli.sh');
const posix = (p: string) => p.replace(/\\/g, '/');

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'fetch-cli-'));
  mkdirSync(path.join(dir, 'bin'));
  mkdirSync(path.join(dir, 'release'));
  writeFileSync(path.join(dir, 'release', 'supabase'), 'the program');
  const packed = spawnSync('bash', ['-c', 'tar -czf ../good.tar.gz supabase'], { cwd: path.join(dir, 'release'), encoding: 'utf8' });
  expect(packed.stderr).toBe('');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Runs a copy of the script whose 2.118.0 checksum is that of `good.tar.gz`; curl delivers `served`. */
function run(served: Buffer | null, version = '2.118.0') {
  const good = readFileSync(path.join(dir, 'good.tar.gz'));
  const text = readFileSync(SCRIPT, 'utf8').replace(/\r\n/g, '\n');
  const copy = text.replace(/(2\.118\.0\) sha256=)[0-9a-f]{64}/, `$1${createHash('sha256').update(good).digest('hex')}`);
  expect(copy).not.toBe(text);
  writeFileSync(path.join(dir, 'fetch.sh'), copy);
  if (served) writeFileSync(path.join(dir, 'served'), served);
  const curl = path.join(dir, 'bin', 'curl');
  writeFileSync(curl, [
    '#!/usr/bin/env bash',
    `printf '%s\\n' "$*" >> '${posix(path.join(dir, 'calls'))}'`,
    'while [ "$1" != "--output" ]; do shift; done',
    served ? `cat '${posix(path.join(dir, 'served'))}' > "$2"` : 'exit 22',
  ].join('\n'));
  chmodSync(curl, 0o755);
  const target = path.join(dir, 'target');
  const env = { ...process.env, PATH: `${path.join(dir, 'bin')}${path.delimiter}${process.env.PATH ?? ''}` };
  // A relative folder: tar on Windows reads `C:` as the name of a server.
  const r = spawnSync('bash', ['fetch.sh', version, 'target'], { cwd: dir, encoding: 'utf8', env });
  const calls = path.join(dir, 'calls');
  return {
    code: r.status, errors: r.stderr, files: existsSync(target) ? readdirSync(target) : [],
    calls: existsSync(calls) ? readFileSync(calls, 'utf8') : '',
  };
}
const good = () => readFileSync(path.join(dir, 'good.tar.gz'));

describe('the checked Supabase command line', () => {
  it('unpacks the recorded file', () => {
    const r = run(good());
    expect(r).toMatchObject({ code: 0, files: ['supabase'] });
    expect(r.calls).toContain('https://github.com/supabase/cli/releases/download/v2.118.0/supabase_2.118.0_linux_amd64.tar.gz');
  }, 60_000);

  it.each([
    ['another file', () => Buffer.concat([good(), Buffer.from('x')])],
    ['a cut-off file', () => good().subarray(0, 40)],
    ['no file', () => null],
  ])('unpacks nothing and fails on %s', (_name, served) => {
    const r = run(served());
    expect(r.code).not.toBe(0);
    expect(r.files).toEqual([]);
  }, 60_000);

  it('fetches no version without a recorded checksum', () => {
    const r = run(good(), '2.119.0');
    expect(r).toMatchObject({ code: 1, files: [], calls: '' });
    expect(r.errors).toContain('no checksum is recorded');
  }, 60_000);
});
