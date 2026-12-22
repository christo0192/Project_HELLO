/**
 * M057 Bot knowledge: Try it (integrations/whatsapp/knowledge-try.ts, spec 3.6). A test chat with the real
 * prompt assembly and filters that WRITES NOTHING: it is given one read (tryItems) and its own runner, and
 * imports nothing that can send or write. The strict per-user rate limit on POST /api/bot-knowledge/try is
 * driven through the real app in auth-rbac-rate-audit.test.ts ("M057 Bot knowledge: try is rate limited per
 * user (strict bucket)"); here its mount is pinned in app.ts. Every person, job and text is invented.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runKnowledgeTry, type KnowledgeTryRequest } from '../integrations/whatsapp/knowledge-try.js';
import type { KnowledgeTryStore } from '../integrations/whatsapp/knowledge-store.js';
import type { Json } from '../integrations/whatsapp/store.js';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const id = (n: number) => `0a100000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const JOB = id(900);

const ANSWER: Json = {
  status: 'ok', enabled: true, pay_allowed: false, website: null,
  job: { title: 'Inside Sales Associate', description: 'Inside sales for an online upskilling programme.' },
  items: [
    { id: id(1), heading: 'location', kind: 'note', question: null, text: 'The office is in HSR Layout, Bengaluru.', is_pay: false },
    { id: id(2), heading: 'timings', kind: 'qa', question: 'What are the timings?', text: 'Shifts are 10 AM to 7 PM.', is_pay: false },
  ],
};

/** A store that fails the test on any call other than the one read Try it may make. */
function onlyTryItems(answer: Json = ANSWER) {
  const calls: unknown[][] = [];
  const store = new Proxy({}, {
    get(_t, prop) {
      if (prop === 'tryItems') return async (...a: unknown[]) => { calls.push(a); return answer; };
      if (prop === 'then') return undefined;
      throw new Error(`Try it touched the store: ${String(prop)}`);
    },
  }) as KnowledgeTryStore;
  return { store, calls };
}

const runnerAnswering = (answer: Record<string, unknown>) => {
  const prompts: string[] = [];
  return { prompts, runner: { runDeepseek: async (prompt: string) => { prompts.push(prompt); return JSON.stringify(answer); } } };
};

const REQ: KnowledgeTryRequest = {
  bot: 'christy', job_mapping_id: JOB, use: 'live', christy_situation: 'warm_before_call',
  chat: [{ from: 'candidate', text: 'Where is the office?' }],
};

/** Every file a module loads at run time (relative imports, `import type` left out), itself included. */
function valueGraph(entry: string): Set<string> {
  const seen = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/^\s*(import|export)\s+(type\s+)?([^;]*?)\s+from\s+'(\.{1,2}\/[^']+)';/gms)) {
      if (m[2]) continue;
      // `import { type A, type B }` loads nothing at run time either.
      const names = m[3].replace(/[{}\s]/g, '').split(',').filter(Boolean);
      if (m[3].trim().startsWith('{') && names.length > 0 && names.every((n) => n.startsWith('type'))) continue;
      walk(resolve(dirname(file), m[4].replace(/\.js$/, '.ts')));
    }
  };
  walk(entry);
  return seen;
}
const rel = (files: Set<string>) => [...files].map((f) => f.slice(SRC.length + 1).replace(/\\/g, '/'));

describe('M057 Try it', () => {
  it('try uses only tryItems: a recording store sees exactly one call', async () => {
    const { store, calls } = onlyTryItems();
    const { runner } = runnerAnswering({ action: 'reply', reply: 'The office is in HSR Layout, Bengaluru.' });
    const out = await runKnowledgeTry(REQ, { store, runner, log: () => undefined });
    expect('error' in out).toBe(false);
    expect(calls).toEqual([['christy', JOB, false]]);
    // A missing job and a failed read are answered without anything else.
    expect(await runKnowledgeTry(REQ, { store: onlyTryItems({ status: 'not_found', what: 'job' }).store, runner, log: () => undefined })).toEqual({ error: 'not_found' });
    for (const status of ['db_error', 'not_deployed', 'invalid_request']) {
      expect(await runKnowledgeTry(REQ, { store: onlyTryItems({ status }).store, runner, log: () => undefined })).toEqual({ error: 'knowledge_unavailable' });
    }
  });

  it('try never calls getWhatsappChatRunner and uses its own runner', async () => {
    const { store } = onlyTryItems();
    const own = runnerAnswering({ action: 'reply', reply: 'It is in Bengaluru.' });
    await runKnowledgeTry({ ...REQ, bot: 'lexy', lexy_status: 'not_booked', christy_situation: undefined }, { store, runner: own.runner, log: () => undefined });
    await runKnowledgeTry(REQ, { store, runner: own.runner, log: () => undefined });
    expect(own.prompts.length).toBe(2);
    const source = readFileSync(resolve(SRC, 'integrations/whatsapp/knowledge-try.ts'), 'utf8');
    expect(source).not.toMatch(/getWhatsappChatRunner\s*\(/);
    const route = readFileSync(resolve(SRC, 'routes/whatsapp-knowledge.ts'), 'utf8');
    expect(route).not.toMatch(/getWhatsappChatRunner/);
    expect(route).toMatch(/createWhatsappChatRunner\(\)/);
  });

  it('try imports nothing that can send or write (dependency test on knowledge-try.ts and the route)', () => {
    const tryGraph = rel(valueGraph(resolve(SRC, 'integrations/whatsapp/knowledge-try.ts')));
    for (const banned of [
      'integrations/whatsapp/sender.ts', 'integrations/whatsapp/client.ts', 'integrations/whatsapp/lexy-sender.ts',
      'integrations/whatsapp/store.ts', 'integrations/whatsapp/knowledge-store.ts', 'integrations/whatsapp/staff-reply-store.ts',
      'lib/supabase.ts', 'integrations/whatsapp/runtime.ts',
    ]) {
      expect([banned, tryGraph.includes(banned)]).toEqual([banned, false]);
    }
    // The route writes through its store, but nothing in it can reach Meta.
    const routeGraph = rel(valueGraph(resolve(SRC, 'routes/whatsapp-knowledge.ts')));
    for (const banned of ['integrations/whatsapp/sender.ts', 'integrations/whatsapp/client.ts', 'integrations/whatsapp/runtime.ts']) {
      expect([banned, routeGraph.includes(banned)]).toEqual([banned, false]);
    }
    expect(routeGraph).toContain('integrations/whatsapp/knowledge-try.ts');
  });

  it('try returns the items given, dropped sentences with reasons and the time taken', async () => {
    const { store } = onlyTryItems();
    const { runner, prompts } = runnerAnswering({ action: 'reply', reply: 'The office is in HSR Layout, Bengaluru. The salary is 5 LPA.' });
    let t = 1_000;
    const logs: [string, Record<string, unknown>][] = [];
    const out = await runKnowledgeTry(REQ, { store, runner, clock: () => { t += 120; return t; }, log: (e, f) => logs.push([e, f]) });
    if ('error' in out) throw new Error('unexpected');
    expect(out.items_given).toEqual([
      { id: id(1), heading: 'location', label: 'Location and office' },
      { id: id(2), heading: 'timings', label: 'Timings' },
    ]);
    expect(out.dropped).toEqual([{ text: 'The salary is 5 LPA.', reason: 'filter_money', message: 'Money not written under Pay' }]);
    expect(out.ms).toBe(120);
    expect(out.prompt_version).toBe('wa-chat-8-k1');
    // The money sentence was dropped, so the no-detail line follows her kept words and the question would be listed.
    expect(out.outcome).toBe('no_detail');
    expect(out.messages[0]).toEqual({ by: 'bot', text: 'The office is in HSR Layout, Bengaluru.' });
    expect(out.messages[1].by).toBe('code');
    expect(out.would_list_question).toBe(true);
    // The model got the bot's first message first, then the request's lines.
    const chat = JSON.parse(prompts[0]).chat as Array<{ from: string; text: string }>;
    expect(chat.map((m) => m.from)).toEqual(['christy', 'candidate']);
    expect(JSON.parse(prompts[0]).knowledge.length).toBe(2);
    // The log carries codes and the time only.
    expect(logs).toEqual([['bot_knowledge_try', { bot: 'christy', outcome: 'no_detail', ms: 120 }]]);
  });

  it('try works with the area switch off and drafts on', async () => {
    const { store, calls } = onlyTryItems({ ...ANSWER, enabled: false, pay_allowed: true, website: 'https://www.example-hiring.test',
      items: [...(ANSWER.items as unknown[]), { id: id(3), heading: 'pay', kind: 'note', question: null, text: 'Fixed pay is 4.5 LPA.', is_pay: true }] });
    const { runner } = runnerAnswering({ action: 'reply', reply: 'Happy to share.' });
    const out = await runKnowledgeTry({ ...REQ, use: 'draft', chat: [{ from: 'bot', text: 'Hello!' }, { from: 'candidate', text: 'What is the salary?' }] }, { store, runner, log: () => undefined });
    if ('error' in out) throw new Error('unexpected');
    expect(calls).toEqual([['christy', JOB, true]]);
    expect(out.enabled).toBe(false);
    expect(out.items_given.map((i) => i.id)).toEqual([id(1), id(2)]);
    // The pay line is code's own message, split from the model's words.
    expect(out.pay_item_id).toBe(id(3));
    expect(out.messages).toEqual([{ by: 'bot', text: 'Happy to share.' }, { by: 'code', text: 'Fixed pay is 4.5 LPA.' }]);
    // Lexy with the website: the website line is code's own message too.
    const lexy = await runKnowledgeTry({ bot: 'lexy', job_mapping_id: null, use: 'draft', lexy_status: 'booked', chat: [{ from: 'candidate', text: 'Is the company genuine?' }] }, {
      store: onlyTryItems({ ...ANSWER, enabled: false, website: 'https://www.example-hiring.test' }).store,
      runner: runnerAnswering({ action: 'website', reply: 'Yes, it is.' }).runner,
      log: () => undefined,
    });
    if ('error' in lexy) throw new Error('unexpected');
    expect(lexy.website_sent).toBe(true);
    expect(lexy.messages).toEqual([{ by: 'bot', text: 'Yes, it is.' }, { by: 'code', text: 'Our official website is https://www.example-hiring.test' }]);
    expect(lexy.prompt_version).toBe('wa-lexy-8-k1');
  });

  it('try is rate limited per user (strict bucket)', () => {
    // Driven through the real app in auth-rbac-rate-audit.test.ts; pinned here: the strict bucket on the POST
    // only, under its own prefix, after the area's default bucket (so its headers describe the tighter one).
    const app = readFileSync(resolve(SRC, 'app.ts'), 'utf8');
    const area = app.indexOf("app.use('/api/bot-knowledge', createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'bot-knowledge:', useUserKey: true }));");
    const strict = app.search(/app\.post\('\/api\/bot-knowledge\/try', createRateLimitMiddleware\(\{\s*config: strictRateLimit, prefix: 'bot-knowledge-try:', useUserKey: true,\s*\}\)\);/);
    const mount = app.indexOf("app.use('/api/bot-knowledge', whatsappKnowledgeRouter);");
    expect(area).toBeGreaterThan(0);
    expect(strict).toBeGreaterThan(area);
    expect(mount).toBeGreaterThan(strict);
  });
});
