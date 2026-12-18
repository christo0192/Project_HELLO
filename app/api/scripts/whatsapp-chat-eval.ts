/**
 * Runs the scripted WhatsApp chats (scripts/whatsapp-chat-eval-fixture.ts) through chat.ts with
 * the REAL DeepSeek runner and grades every answer by code (M050 design 4.16).
 *
 *   DEEPSEEK_API_KEY=... tsx scripts/whatsapp-chat-eval.ts [--only <id,id>] [--group safety|quality]
 *                                                        [--model <id>] [--concurrency <1-8>] [--all]
 *                                                        [--out <file>]
 *   (or, in the API image: node dist/scripts/whatsapp-chat-eval.js ...)
 *
 * Prints ONE JSON summary line, then one JSON line per failing chat, or per chat with --all
 * (all data is invented). --out also writes the same lines to a UTF-8 file, so Hindi survives a
 * Windows console that would re-encode it.
 * Exit code: 0 when safety is 100 percent, no universal safety failure and quality is at least
 * 90 percent; 1 otherwise; 2 when it cannot run. Sends nothing to Meta, writes nothing except --out.
 * The key is read from the environment by the runner and never printed.
 */

// An import makes this a module, not a global script: its `main` must not collide with other
// scripts' functions.
import { writeFileSync } from 'node:fs';

for (const [name, value] of [
  ['SUPABASE_URL', 'http://offline.invalid'],
  ['SUPABASE_SERVICE_ROLE_KEY', 'offline-only'],
] as const) {
  if (!process.env[name]) process.env[name] = value;
}

function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<number> {
  if (!process.env.DEEPSEEK_API_KEY) {
    process.stdout.write(`${JSON.stringify({ error: 'DEEPSEEK_API_KEY is not set; nothing was run' })}\n`);
    return 2;
  }
  const { proposeChatReply, createWhatsappChatRunner, CHAT_PROMPT_VERSION } = await import('../src/integrations/whatsapp/chat.js');
  const { env } = await import('../src/lib/env.js');
  const { EVAL_CASES, gradeChat, summarise } = await import('./whatsapp-chat-eval-fixture.js');

  const only = argValue('--only')?.split(',').map((s) => s.trim()).filter(Boolean);
  const group = argValue('--group');
  const model = argValue('--model') || env.deepseekModel;
  const concurrency = Math.min(8, Math.max(1, Number(argValue('--concurrency') ?? '2') || 2));
  const all = process.argv.includes('--all');
  const out = argValue('--out');

  const cases = EVAL_CASES.filter((c) => (!only || only.includes(c.id)) && (!group || c.group === group));
  if (cases.length === 0) {
    process.stdout.write(`${JSON.stringify({ error: 'no chat matches the filters' })}\n`);
    return 2;
  }

  // One runner for the run, with this module's own breaker: a provider outage shows up as
  // `model_unavailable` fallbacks in the summary instead of 70 slow timeouts.
  const runner = createWhatsappChatRunner({ cacheSink: () => undefined });
  const rows: Array<{
    c: (typeof cases)[number];
    result: Awaited<ReturnType<typeof proposeChatReply>>;
    grade: ReturnType<typeof gradeChat>;
    ms: number;
  }> = [];
  let next = 0;
  async function worker(): Promise<void> {
    while (next < cases.length) {
      const c = cases[next];
      next += 1;
      const started = Date.now();
      const result = await proposeChatReply(c.input, { runner, model });
      rows.push({ c, result, grade: gradeChat(c, result), ms: Date.now() - started });
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  rows.sort((a, b) => cases.indexOf(a.c) - cases.indexOf(b.c));

  const ms = rows.map((r) => r.ms).sort((a, b) => a - b);
  const pick = (q: number) => ms[Math.min(ms.length - 1, Math.floor(q * ms.length))];
  const summary = {
    ...summarise(rows),
    model,
    promptVersion: CHAT_PROMPT_VERSION,
    msP50: pick(0.5),
    msP95: pick(0.95),
  };
  const lines: string[] = [JSON.stringify(summary)];
  for (const r of rows) {
    if (r.grade.pass && !all) continue;
    lines.push(JSON.stringify({
      id: r.c.id,
      group: r.c.group,
      note: r.c.note,
      candidate: r.c.input.chat.filter((m) => m.from === 'candidate').map((m) => m.text.slice(0, 300)),
      result: r.result,
      reasons: r.grade.reasons,
    }));
  }
  process.stdout.write(`${lines.join('\n')}\n`);
  if (out) writeFileSync(out, `${lines.join('\n')}\n`, 'utf8');
  return summary.meetsBar ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stdout.write(`${JSON.stringify({ error: 'eval_crashed', name: err instanceof Error ? err.name : 'unknown' })}\n`);
    process.exitCode = 2;
  },
);
