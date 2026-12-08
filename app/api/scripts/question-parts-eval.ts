/**
 * Offline half of the auto-question-parts paid check (W8). It makes NO network
 * request and reads no secret: the provider calls, the key and the spend cap
 * live in `app/voice-livekit/tools/m036_auto_parts_eval.py`, which runs this.
 *
 *   tsx scripts/question-parts-eval.ts bodies --questions <file.json> --out <file>
 *       -> JSON file: [{ questions: [...<=20], body: <the EXACT request body the
 *          API's DeepSeek runner sends for this batch> }]
 *   tsx scripts/question-parts-eval.ts parse --questions <batch.json> --content <file> --out <file>
 *       -> JSON file: { rows: the API parser's rows ({status, parts?, reason?}), explain: the
 *          raw parts per question with the gate each part fails } for the answer text in <file>
 *
 * The body is captured from the real runner (`createDeepseekRunner`) with a
 * transport that records it and answers locally, so the bytes are the API's own
 * (prompt, model, reasoning, JSON mode, max_tokens) and never re-typed here.
 */
import { readFileSync, writeFileSync } from 'node:fs';

for (const [name, value] of [
  ['SUPABASE_URL', 'http://offline.invalid'],
  ['SUPABASE_SERVICE_ROLE_KEY', 'offline-only'],
  // The runner refuses to build a request without a key; this placeholder is
  // never sent anywhere (the transport below answers locally).
  ['DEEPSEEK_API_KEY', 'offline-capture-only'],
] as const) {
  if (!process.env[name]) process.env[name] = value;
}

function arg(name: string): string {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function readQuestions(path: string): string[] {
  const value = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  if (!Array.isArray(value) || !value.every((q) => typeof q === 'string' && q.trim())) {
    throw new Error('--questions must be a JSON array of non-empty strings');
  }
  return value as string[];
}

async function main(): Promise<void> {
  const { buildDerivePrompt, deriveRequestOptions, explainParts, parseDeriveResponse, DERIVE_BATCH_MAX } =
    await import('../src/lib/question-parts.js');
  const { createDeepseekRunner } = await import('../src/lib/deepseek.js');
  const { CircuitBreaker } = await import('../src/lib/provider-resilience.js');
  const command = process.argv[2];
  const questions = readQuestions(arg('--questions'));

  if (command === 'bodies') {
    const out: Array<{ questions: string[]; body: unknown }> = [];
    for (let start = 0; start < questions.length; start += DERIVE_BATCH_MAX) {
      const batch = questions.slice(start, start + DERIVE_BATCH_MAX);
      let captured: unknown = null;
      const runner = createDeepseekRunner({
        transport: async (req) => {
          captured = JSON.parse(String(req.init.body));
          return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '{}' } }] }) };
        },
        breaker: new CircuitBreaker({ failureThreshold: 5, cooldownMs: 30_000 }),
      });
      await runner.runDeepseekJSON(buildDerivePrompt(batch), deriveRequestOptions());
      out.push({ questions: batch, body: captured });
    }
    writeFileSync(arg('--out'), JSON.stringify(out));
    return;
  }
  if (command === 'parse') {
    const content = readFileSync(arg('--content'), 'utf8');
    let raw: unknown = null;
    try {
      raw = JSON.parse(content.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, ''));
    } catch {
      raw = null;
    }
    // P2 (paid check 2026-12-08): the raw parts the model returned and the gate
    // each part fails, so a rejection can be judged. Output file only.
    const byN = new Map<number, unknown>();
    const list = raw && typeof raw === 'object' && Array.isArray((raw as { questions?: unknown }).questions)
      ? (raw as { questions: unknown[] }).questions : [];
    for (const entry of list) {
      const n = (entry as { n?: unknown })?.n;
      if (typeof n === 'number' && !byN.has(n)) byN.set(n, (entry as { parts?: unknown }).parts);
    }
    writeFileSync(arg('--out'), JSON.stringify({
      rows: parseDeriveResponse(raw, questions),
      explain: questions.map((q, i) => (byN.has(i + 1) ? explainParts(q, byN.get(i + 1)) : null)),
    }));
    return;
  }
  throw new Error('command must be bodies or parse');
}

main().catch((error: unknown) => {
  process.stderr.write(`question-parts-eval: ${error instanceof Error ? error.message : 'failed'}\n`);
  process.exit(1);
});
