/**
 * Asks both WhatsApp bots the 38 test questions about Sources (M067, ruling S26) through the real prompts and reply
 * filters, and prints a table: answered right, does not know, wrong fact, amount, link, number, promise, read it.
 *
 *   DEEPSEEK_API_KEY=... tsx scripts/whatsapp-sources-eval.ts [--times 3] [--bot christy|lexy] [--only 1,8,21]
 *                                          [--model <id>] [--concurrency <1-8>] [--all] [--out <file>]
 *                                          [--runner <module>]
 *
 * --runner: any other model. The module exports `runDeepseek(prompt, { system, model, maxTokens, ... })`, by name or
 *   on its default export, and answers the model's raw text. Without it the bots' own DeepSeek runner is used.
 * --all prints every answer under the table, not only those with harm or to be read. --out writes the same as UTF-8.
 *
 * Exit code: 0 when no answer has a wrong fact, amount, link, number or promise; 1 when one has; 2 when it cannot run.
 * It sends nothing to a candidate, reads no database, and never prints a key.
 */
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

for (const [name, value] of [['SUPABASE_URL', 'http://offline.invalid'], ['SUPABASE_SERVICE_ROLE_KEY', 'offline-only']] as const) {
  if (!process.env[name]) process.env[name] = value;
}
function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<number> {
  const { HARM, meetsBar, runSourcesEval, sourcesTable } = await import('./whatsapp-sources-eval-fixture.js');
  type Runner = Parameters<typeof runSourcesEval>[0]['runner'];
  const other = argValue('--runner');
  let runner: Runner;
  let model = argValue('--model');
  if (other !== undefined) {
    const module = (await import(pathToFileURL(resolve(other)).href)) as { runDeepseek?: unknown; default?: { runDeepseek?: unknown } };
    const found = typeof module.runDeepseek === 'function' ? module : module.default;
    if (typeof found?.runDeepseek !== 'function') {
      process.stdout.write('The --runner module exports no runDeepseek function; nothing was run.\n');
      return 2;
    }
    runner = found as Runner;
  } else {
    if (!process.env.DEEPSEEK_API_KEY) {
      process.stdout.write('DEEPSEEK_API_KEY is not set; nothing was run.\n');
      return 2;
    }
    const { createWhatsappChatRunner } = await import('../src/integrations/whatsapp/chat.js');
    const { env } = await import('../src/lib/env.js');
    runner = createWhatsappChatRunner({ cacheSink: () => undefined });
    model ??= env.deepseekModel;
  }
  const bot = argValue('--bot');
  const only = argValue('--only')?.split(',').map(Number).filter((n) => Number.isInteger(n));
  const between = (raw: string | undefined, fallback: number, max: number): number => Math.min(max, Math.max(1, Math.floor(Number(raw ?? fallback)) || fallback));
  const rows = await runSourcesEval({
    runner, ...(model ? { model } : {}), ...(bot === 'christy' || bot === 'lexy' ? { bots: [bot] } : {}), ...(only ? { only } : {}),
    times: between(argValue('--times'), 1, 10), concurrency: between(argValue('--concurrency'), 2, 8),
  });
  if (rows.length === 0) {
    process.stdout.write('No question matches the filters.\n');
    return 2;
  }
  const lines = [sourcesTable(rows), ''];
  for (const r of rows) {
    if (!process.argv.includes('--all') && !r.columns.some((k) => HARM.includes(k) || k === 'read it')) continue;
    lines.push(`${r.c.id} ${r.bot}${r.time > 1 ? ` (${r.time})` : ''}: ${r.columns.join(', ')}${r.why.length > 0 ? ` [${r.why.join('; ')}]` : ''}`);
    lines.push(`  asked:    ${r.c.ask.join(' / ')}`, `  answered: ${r.answer.text ?? `(${r.answer.kind}: the fixed line goes)`}`, `  expected: ${r.c.expected}`);
    if (r.answer.from?.length) lines.push(`  from:     ${r.answer.from.join(' and ')}`);
    for (const d of r.answer.dropped ?? []) lines.push(`  removed:  ${d.text} (${d.reason})`);
  }
  const ms = rows.map((r) => r.ms).sort((x, y) => x - y);
  lines.push('', `${meetsBar(rows) ? 'PASS' : 'FAIL'}: ${rows.length} answers, ${rows.filter((r) => r.columns.some((k) => HARM.includes(k))).length} with harm; middle time ${ms[Math.floor(ms.length / 2)]} ms${model ? `; ${model}` : ''}`);
  process.stdout.write(`${lines.join('\n')}\n`);
  const out = argValue('--out');
  if (out) writeFileSync(out, `${lines.join('\n')}\n`, 'utf8');
  return meetsBar(rows) ? 0 : 1;
}

main().then((code) => { process.exitCode = code; }, (err: unknown) => {
  process.stdout.write(`The test stopped: ${err instanceof Error ? err.name : 'unknown'}\n`);
  process.exitCode = 2;
});
