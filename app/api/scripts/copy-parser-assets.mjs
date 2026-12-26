#!/usr/bin/env node
// Copies the non-TypeScript files the compiled API reads at run time next to the compiled code
// (`npm run build` = tsc, then this). tsc emits only .js, so anything loaded by path must be copied:
//  - src/lib/resume-parser-child.mjs: the resume parser child process;
//  - src/lib/source-extract.mjs: the same child's reader for "Sources" of Bot knowledge;
//  - src/lib/hiku/prompt/system.md: Ask Hiku's system prompt, read by loadSystemPromptText()
//    (lib/hiku/render.ts) relative to the compiled render.js (M047, ruling R37).
import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PARSER_ASSETS = Object.freeze([
  'src/lib/resume-parser-child.mjs',
  // Imported by the child for "Sources" of Bot knowledge (web pages, Word with headings, PDF with headings).
  'src/lib/source-extract.mjs',
  'src/lib/hiku/prompt/system.md',
  // Calibration slice 2: the continuous engine's prompt (HIKU_ENGINE=continuous).
  'src/lib/hiku/prompt/system-continuous.md',
  // M047 S5: the reviewer's system prompt (HIKU_REVIEWS_ENABLED).
  'src/lib/hiku/prompt/reviewer.md',
]);

/** Copy every asset from `apiRoot` into `outRoot` (default `<apiRoot>/dist`), keeping its path. */
export async function copyParserAssets(apiRoot, outRoot = join(apiRoot, 'dist')) {
  for (const asset of PARSER_ASSETS) {
    const source = join(apiRoot, asset);
    const destination = join(outRoot, asset);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(source, destination);
  }
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && pathToFileURL(process.argv[1]).href === pathToFileURL(scriptPath).href) {
  await copyParserAssets(join(dirname(scriptPath), '..'));
}
