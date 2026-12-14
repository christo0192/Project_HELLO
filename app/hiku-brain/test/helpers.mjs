// Shared test helpers. The fake CLI is started as `node fake-claude.mjs ...` (process.execPath),
// never through a shebang, so the same tests run on Windows and on Linux CI.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConfig } from '../src/env.mjs';
import { createRunner } from '../src/runner.mjs';

export const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
export const APP_DIR = path.resolve(TEST_DIR, '..');
export const FAKE = path.join(TEST_DIR, 'fake-claude.mjs');
export const fixture = (name) => path.join(TEST_DIR, 'fixtures', name);
export const PINNED = readFileSync(path.join(APP_DIR, 'CLAUDE_CODE_VERSION'), 'utf8').trim();

// Placeholder credentials: letters only, clearly fake.
export const TEST_SECRET = 'test-bearer-secret-for-the-brain-tests-only';
export const TEST_TOKEN = 'fake-oauth-token-for-the-brain-tests-only';

/** A scratch area with the four brain directories; removed by cleanup(). */
export function scratch() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hiku-brain-test-'));
  const paths = {
    home: path.join(root, 'home'),
    configDir: path.join(root, 'claude'),
    workDir: path.join(root, 'empty'),
    tmpDir: path.join(root, 'tmp'),
  };
  for (const dir of Object.values(paths)) mkdirSync(dir, { recursive: true });
  return {
    root,
    paths,
    file: (name) => path.join(root, name),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

export function testConfig(paths, envOverrides = {}, overrides = {}) {
  const { config, problems } = readConfig({
    HIKU_BRAIN_ENABLED: 'true',
    HIKU_BRAIN_SECRET: TEST_SECRET,
    CLAUDE_CODE_OAUTH_TOKEN: TEST_TOKEN,
    ...envOverrides,
  });
  if (problems.length > 0) throw new Error(`test config invalid: ${problems.join('; ')}`);
  return { ...config, paths, ...overrides };
}

/** A runner whose `claude` is the fake playing `scenario` (a fixture path or a scenario word). */
export function fakeRunner(config, scenario, { record = '-', ...options } = {}) {
  return createRunner({
    config,
    command: process.execPath,
    prefixArgs: [FAKE, scenario, record],
    ...options,
  });
}

export function readEvents(name) {
  return readFileSync(fixture(name), 'utf8').split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
}

/** Write a variant of a fixture (events mutated by fn) into dir and return its path. */
export function variant(dir, name, fn) {
  const events = readEvents(name);
  const out = fn(events) ?? events;
  const file = path.join(dir, `variant-${Math.random().toString(36).slice(2)}.jsonl`);
  writeFileSync(file, `${out.map((e) => JSON.stringify(e)).join('\n')}\n`);
  return file;
}

export const initOf = (events) => events.find((e) => e.type === 'system' && e.subtype === 'init');
export const resultOf = (events) => events.find((e) => e.type === 'result');
