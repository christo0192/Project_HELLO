// Entry point for `node --test test` (package.json "test"). Node 22 treats that positional
// argument as a module path, and a directory resolves to its index.js, so this file loads every
// *.test.mjs file in this directory, in name order, into one test process. New test files are
// picked up automatically; helpers.mjs and fake-claude.mjs are support files, not tests.

import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const files = readdirSync(here).filter((name) => name.endsWith('.test.mjs')).sort();
if (files.length === 0) throw new Error('no *.test.mjs files found next to test/index.js');
for (const name of files) await import(pathToFileURL(path.join(here, name)).href);
