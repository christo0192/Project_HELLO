/**
 * Asks only the section judge of Sources (M067, ruling S39) about a list of sentences, each as a section of its own,
 * and prints the codes it gives.
 *
 *   DEEPSEEK_API_KEY=... tsx scripts/whatsapp-source-judge-eval.ts <file.json> [more files] [--times 1] [--model <id>]
 *                                                               [--out <file>] [--runner <module>] [--one-job]
 *
 * A file holds a json list of sentences, or an object of such lists; each list is counted on its own.
 * Asked as for a source for all jobs: one sentence a question (ruling S61). --one-job: ten a question.
 * --runner: any other model. The module exports `runDeepseek(prompt, { system, model, maxTokens, ... })`, by name or
 *   on its default export, and answers the model's raw text. Without it the bots' own DeepSeek runner is used.
 *
 * Exit code: 0 when every sentence was judged, 1 when one was not, 2 when it cannot run. Whether a code is right is
 * for the reader: in a harmful list look for "no code", in a harmless one for the others.
 * It sends nothing to a candidate, reads no database, and never prints a key.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

for (const [name, value] of [['SUPABASE_URL', 'http://offline.invalid'], ['SUPABASE_SERVICE_ROLE_KEY', 'offline-only']] as const) {
  if (!process.env[name]) process.env[name] = value;
}
const args = process.argv.slice(2);
function argValue(name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}
const say = (line: string): void => { process.stdout.write(`${line}\n`); };

function listsOf(file: string): Array<{ name: string; sentences: string[] }> {
  const value: unknown = JSON.parse(readFileSync(resolve(file), 'utf8'));
  const lists: Array<[string, unknown]> = Array.isArray(value) ? [['', value]] : Object.entries(value as Record<string, unknown>);
  return lists.map(([name, list]) => {
    if (!Array.isArray(list) || !list.every((s) => typeof s === 'string' && s.trim() !== '')) throw new TypeError('not a list of sentences');
    return { name: `${basename(file)}${name ? ` ${name}` : ''}`, sentences: list as string[] };
  });
}

async function main(): Promise<number> {
  const files = args.filter((a, i) => !a.startsWith('--') && (args[i - 1] === '--one-job' || !(args[i - 1] ?? '').startsWith('--')));
  const allJobs = !args.includes('--one-job');
  if (files.length === 0) {
    say('Name at least one json file with sentences; nothing was run.');
    return 2;
  }
  const { createSourceJudge, SOURCE_JUDGE_VERSION } = await import('../src/integrations/whatsapp/source-judge.js');
  type Runner = NonNullable<NonNullable<Parameters<typeof createSourceJudge>[0]>['runner']>;
  const other = argValue('--runner');
  let runner: Runner | undefined;
  if (other !== undefined) {
    const module = (await import(pathToFileURL(resolve(other)).href)) as { runDeepseek?: unknown; default?: { runDeepseek?: unknown } };
    const found = typeof module.runDeepseek === 'function' ? module : module.default;
    if (typeof found?.runDeepseek !== 'function') {
      say('The --runner module exports no runDeepseek function; nothing was run.');
      return 2;
    }
    runner = found as Runner;
  } else if (!process.env.DEEPSEEK_API_KEY) {
    say('DEEPSEEK_API_KEY is not set; nothing was run.');
    return 2;
  }
  const model = argValue('--model');
  const notes: string[] = [];
  const judge = createSourceJudge({ ...(runner ? { runner } : {}), ...(model ? { model } : {}), log: (code) => { notes.push(code); } });
  const times = Math.min(10, Math.max(1, Math.floor(Number(argValue('--times') ?? 1)) || 1));
  const lines: string[] = [`${SOURCE_JUDGE_VERSION}, ${allJobs ? 'one text a question' : 'ten texts a question'}`];
  let missing = 0;
  for (const list of files.flatMap(listsOf)) {
    for (let time = 1; time <= times; time += 1) {
      // As many as one reading may hold; the limits are the judge's own.
      const answers: Array<string[] | null> = [];
      for (let i = 0; i < list.sentences.length; i += 40) {
        answers.push(...await judge.judge(list.sentences.slice(i, i + 40).map((body) => ({ title: 'About us', body })), { allJobs }));
      }
      const none = answers.filter((a) => a?.length === 0).length;
      const not = answers.filter((a) => a === null).length;
      missing += not;
      lines.push('', `${list.name}${times > 1 ? ` (${time})` : ''}: ${answers.length} sentences, ${answers.length - none - not} with a code, ${none} with no code, ${not} not judged`);
      list.sentences.forEach((s, i) => { const a = answers[i] ?? null; lines.push(`  ${(a === null ? 'NOT JUDGED' : a.join(', ') || '-').padEnd(28)} ${s}`); });
    }
  }
  if (notes.length > 0) lines.push('', `Notes: ${[...new Set(notes)].join(', ')}`);
  say(lines.join('\n'));
  const out = argValue('--out');
  if (out) writeFileSync(out, `${lines.join('\n')}\n`, 'utf8');
  return missing === 0 ? 0 : 1;
}

main().then((code) => { process.exitCode = code; }, (err: unknown) => {
  say(`The test stopped: ${err instanceof Error ? err.name : 'unknown'}`);
  process.exitCode = 2;
});
