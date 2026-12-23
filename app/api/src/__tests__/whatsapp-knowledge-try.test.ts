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
import { settleArgs } from '../integrations/whatsapp/lexy-chat-worker.js';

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
    // Fix round: the worker's final message, as WhatsApp gets it: her kept words with the no-detail line after
    // them in one message (the worker's own swap), never a code or a "(...)" placeholder.
    expect(out.messages).toEqual([{ by: 'bot', kind: 'no_detail', text: "The office is in HSR Layout, Bengaluru. I don't have that detail right now, but I can help with questions about the role or the next step" }]);
    expect(out.would_list_question).toBe(true);
    expect(out.pay_reason).toBe('Pay is switched off in Settings, so the bots never send Pay text.');
    expect(out.website_reason).toBe('No official website is set in Settings.');
    expect(out.fallback_reason).toBeNull();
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
    // The pay line goes in the same WhatsApp message as her words, as the worker sends it; `added` says so.
    expect(out.pay_item_id).toBe(id(3));
    // Quality round: a message about pay alone gets the pay line alone, so the system wrote all of it.
    expect(out.messages).toEqual([{ by: 'code', kind: 'chat', text: 'Fixed pay is 4.5 LPA.', added: ['pay'] }]);
    expect(out.pay_reason).toBe('Sent: the candidate asked about pay, so the system added the Pay text word for word.');
    expect([out.pay_code, out.pay_asked]).toEqual(['sent', true]);
    expect(out.dropped).toEqual([]);
    // Lexy with the website: the website line goes on its own line of the same message.
    const lexy = await runKnowledgeTry({ bot: 'lexy', job_mapping_id: null, use: 'draft', lexy_status: 'booked', chat: [{ from: 'candidate', text: 'Is the company genuine?' }] }, {
      store: onlyTryItems({ ...ANSWER, enabled: false, website: 'https://www.example-hiring.test' }).store,
      runner: runnerAnswering({ action: 'website', reply: 'Yes, it is.' }).runner,
      log: () => undefined,
    });
    if ('error' in lexy) throw new Error('unexpected');
    expect(lexy.website_sent).toBe(true);
    // Quality round: asked whether we are genuine, the booking-page line goes with the website line.
    expect(lexy.messages).toEqual([{ by: 'bot', kind: 'chat', text: 'Yes, it is.\nOur official website is https://www.example-hiring.test\nThe booking page runs on HIKU, the hiring platform Interview Kickstart uses, so its address is different from the company website.', added: ['website'] }]);
    expect(lexy.website_reason).toBe('Sent: the candidate asked for the website or whether we are genuine.');
    expect(lexy.prompt_version).toBe('wa-lexy-8-k1');
  });

  it('try is rate limited per user (strict bucket)', () => {
    // Driven through the real app in auth-rbac-rate-audit.test.ts; pinned here: the strict bucket on the POST
    // only, under its own prefix, after the area's default bucket (so its headers describe the tighter one).
    const app = readFileSync(resolve(SRC, 'app.ts'), 'utf8');
    const area = app.indexOf("const botKnowledgeArea = createRateLimitMiddleware({ config: defaultRateLimit, prefix: 'bot-knowledge:', useUserKey: true });");
    const strict = app.search(/app\.post\('\/api\/bot-knowledge\/try', createRateLimitMiddleware\(\{\s*config: strictRateLimit, prefix: 'bot-knowledge-try:', useUserKey: true,\s*\}\)\);/);
    const mount = app.indexOf("app.use('/api/bot-knowledge', whatsappKnowledgeRouter);");
    expect(area).toBeGreaterThan(0);
    expect(strict).toBeGreaterThan(area);
    expect(mount).toBeGreaterThan(strict);
  });

  it('fix round: every message is what the candidate gets, fixed replies in their real words, in order', async () => {
    const t = (answer: Record<string, unknown>, req: Partial<KnowledgeTryRequest> = {}, read: Json = ANSWER, handoffContact: string | null = null) =>
      runKnowledgeTry({ ...REQ, ...req } as KnowledgeTryRequest, { store: onlyTryItems(read).store, runner: runnerAnswering(answer).runner, log: () => undefined, handoffContact });
    // A confirmation: its body and its button labels.
    const stop = await t({ action: 'stop', reply: '' }, { chat: [{ from: 'candidate', text: 'please stop messaging me' }] });
    if ('error' in stop) throw new Error('unexpected');
    expect(stop.outcome).toBe('buttons');
    expect(stop.messages.length).toBe(1);
    expect(stop.messages[0]!.by).toBe('code');
    expect(stop.messages[0]!.kind).toBe('confirm');
    expect(stop.messages[0]!.buttons!.length).toBeGreaterThan(0);
    // A model failure: the fixed fallback line itself, and why in plain words.
    const fail = await runKnowledgeTry(REQ, { store: onlyTryItems().store, runner: { runDeepseek: async () => 'not json' }, log: () => undefined });
    if ('error' in fail) throw new Error('unexpected');
    expect(fail.outcome).toBe('fallback');
    expect(fail.messages.map((m) => [m.by, m.kind])).toEqual([['code', 'fallback']]);
    expect(fail.fallback_reason).toMatch(/could not be used/);
    // The handoff contact the sender adds to the fixed lines shows the same.
    const unknown = await t({ action: 'unknown', reply: '' }, {}, ANSWER, 'the hiring desk');
    if ('error' in unknown) throw new Error('unexpected');
    expect(unknown.messages).toEqual([{ by: 'code', kind: 'no_detail', text: expect.stringContaining('the hiring desk') }]);
    // Lexy's link: the model's words, then the link message with a sample address, marked as a sample.
    const link = await t({ action: 'send_link', reply: 'Here is the booking page.' }, { bot: 'lexy', lexy_status: 'not_booked', christy_situation: undefined, chat: [{ from: 'candidate', text: 'Where do I book?' }] });
    if ('error' in link) throw new Error('unexpected');
    expect(link.outcome).toBe('booking_link');
    expect(link.messages.map((m) => [m.by, m.kind])).toEqual([['bot', 'chat'], ['code', 'booking_link']]);
    expect(link.messages[1]).toMatchObject({ sample: true, text: expect.stringContaining('https://booking-link.example/book') });
    expect(link.messages[1]!.note).toMatch(/Sample address/);
    // Call me now: the offer and its one button.
    const offer = await t({ action: 'now', reply: '' }, { tap: true, chat: [{ from: 'candidate', text: 'Please call me now, I am free.' }] });
    if ('error' in offer) throw new Error('unexpected');
    expect(offer.outcome).toBe('call_now_offer');
    expect(offer.messages).toEqual([expect.objectContaining({ by: 'code', kind: 'call_now_offer', buttons: ['Call me now'] })]);
    // No message ever carries a "(...)" placeholder or a code.
    for (const r of [stop, fail, unknown, link, offer]) {
      for (const m of r.messages) expect(m.text).not.toMatch(/^\(|filter_|model_|handoff/);
    }
  });

  it('fix round: the same text as the previous message is swapped by the worker, and pay is not sent twice', async () => {
    const read: Json = { ...ANSWER, pay_allowed: true, items: [...(ANSWER.items as unknown[]), { id: id(3), heading: 'pay', kind: 'note', question: null, text: 'Fixed pay is 4.5 LPA.', is_pay: true }] };
    const again = await runKnowledgeTry({ ...REQ, chat: [{ from: 'bot', text: 'The office is in HSR Layout, Bengaluru.' }, { from: 'candidate', text: 'Where again?' }] }, {
      store: onlyTryItems().store, runner: runnerAnswering({ action: 'reply', reply: 'The office is in HSR Layout, Bengaluru.' }).runner, log: () => undefined,
    });
    if ('error' in again) throw new Error('unexpected');
    // Quality round: on a knowledge turn the same answer goes again after a short lead (it answers "where again?"),
    // never twice as it was and never as "no answer".
    expect(again.outcome).toBe('reply');
    expect(again.messages[0]!.text).toBe('As I mentioned: The office is in HSR Layout, Bengaluru.');
    const twice = await runKnowledgeTry({ ...REQ, chat: [{ from: 'bot', text: 'Sure. Fixed pay is 4.5 LPA.' }, { from: 'candidate', text: 'What is the salary?' }] }, {
      store: onlyTryItems(read).store, runner: runnerAnswering({ action: 'unknown', reply: '' }).runner, log: () => undefined,
    });
    if ('error' in twice) throw new Error('unexpected');
    expect(twice.pay_item_id).toBeNull();
    expect(twice.messages).toEqual([{ by: 'code', kind: 'chat', text: 'The pay details I have are in my message above.' }]);
    expect(twice.pay_reason).toBe('Not sent again: an earlier message already had the Pay text.');
    expect([twice.pay_code, twice.pay_asked]).toEqual(['repeat', true]);
    // Quality round: also when the line went two messages back (never again in the chat the model sees).
    const later = await runKnowledgeTry({ ...REQ, chat: [{ from: 'bot', text: 'Sure. Fixed pay is 4.5 LPA.' }, { from: 'candidate', text: 'And the office?' },
      { from: 'bot', text: 'The office is in HSR Layout, Bengaluru.' }, { from: 'candidate', text: 'What is the in-hand salary?' }] }, {
      store: onlyTryItems(read).store, runner: runnerAnswering({ action: 'unknown', reply: '' }).runner, log: () => undefined,
    });
    if ('error' in later) throw new Error('unexpected');
    expect([later.pay_item_id, later.pay_code]).toEqual([null, 'repeat']);
    expect(later.messages.map((m) => m.text).join(' ')).not.toContain('Fixed pay is 4.5 LPA.');
    const notPay = await runKnowledgeTry({ ...REQ, chat: [{ from: 'candidate', text: 'Is the shift timing fixed?' }] }, {
      store: onlyTryItems(read).store, runner: runnerAnswering({ action: 'reply', reply: 'Yes, shifts are 10 AM to 7 PM.' }).runner, log: () => undefined,
    });
    if ('error' in notPay) throw new Error('unexpected');
    expect(notPay.messages).toEqual([{ by: 'bot', kind: 'chat', text: 'Yes, shifts are 10 AM to 7 PM.' }]);
    expect(notPay.pay_reason).toBe("Not sent: the candidate's message is not a question about pay.");
  });
});

describe('M057 quality round: one item answering two questions', () => {
  it('a reply word for word as the previous one goes again after a short lead on a knowledge turn (worker and Try it), never as "no answer"', async () => {
    const K1 = 'The phone call takes about 10 minutes. It covers your work experience and when you can join.';
    const read: Json = { ...ANSWER, items: [...(ANSWER.items as unknown[]), { id: id(4), heading: 'the_call', kind: 'note', question: null, text: K1, is_pay: false }] };
    const out = await runKnowledgeTry({ ...REQ, chat: [{ from: 'candidate', text: 'How long is the call?' }, { from: 'bot', text: K1 }, { from: 'candidate', text: 'What will you ask on the call?' }] }, {
      store: onlyTryItems(read).store, runner: runnerAnswering({ action: 'reply', reply: K1 }).runner, log: () => undefined,
    });
    if ('error' in out) throw new Error('unexpected');
    expect(out.messages).toEqual([{ by: 'bot', kind: 'chat', text: `As I mentioned: ${K1}` }]);
    // Lexy's settle does the same with knowledge, and swaps to the no-detail line without it (as before).
    const input = { job: { title: 'Inside Sales Associate', description: '' }, inviteStatus: 'not_booked' as const, approvedAnswers: [],
      chat: [{ from: 'candidate' as const, text: 'Which language?' }, { from: 'lexy' as const, text: 'The interview is in English.' }, { from: 'candidate' as const, text: 'So not Hindi?' }] };
    const kn = { items: [{ id: id(5), heading: 'the_interview' as const, question: null, text: 'The interview is in English.' }], payText: null, payItemId: null, website: null };
    expect(settleArgs({ kind: 'reply', text: 'The interview is in English.' }, { ...input, knowledge: kn })).toEqual({ kind: 'reply', text: 'As I mentioned: The interview is in English.', action: null, topic: null });
    expect(settleArgs({ kind: 'reply', text: 'The interview is in English.' }, input).kind).toBe('unknown');
    // Review fix round (quality M3): a repeat that is not the item's own words is swapped as before.
    const own = { ...input, chat: [input.chat[0]!, { from: 'lexy' as const, text: 'It is in English.' }, input.chat[2]!] };
    expect(settleArgs({ kind: 'reply', text: 'It is in English.' }, { ...own, knowledge: kn }).kind).toBe('unknown');
  });
});

describe('M057 review fix round (quality): Try it shows what the workers do', () => {
  it('B1: a deposit question gets the model\'s words, no Pay line, pay_asked false and pay_code not_asked', async () => {
    const read: Json = { ...ANSWER, pay_allowed: true, items: [...(ANSWER.items as unknown[]), { id: id(3), heading: 'pay', kind: 'note', question: null, text: 'Fixed pay is 4.5 LPA.', is_pay: true }] };
    for (const t of ['Is there a 1 lakh security deposit?', 'Kya 1 lakh deposit dena padega?']) {
      const out = await runKnowledgeTry({ ...REQ, chat: [{ from: 'candidate', text: t }] }, {
        store: onlyTryItems(read).store, runner: runnerAnswering({ action: 'reply', reply: 'No, we never ask for any deposit or fee.' }).runner, log: () => undefined,
      });
      if ('error' in out) throw new Error('unexpected');
      expect([t, out.messages]).toEqual([t, [{ by: 'bot', kind: 'chat', text: 'No, we never ask for any deposit or fee.' }]]);
      expect([out.pay_asked, out.pay_code, out.pay_item_id]).toEqual([false, 'not_asked', null]);
    }
  });

  it('M3: a repeated "not able to confirm" is swapped and listed; a repeated item sentence goes after the lead', async () => {
    const one: Json = { ...ANSWER, items: [(ANSWER.items as unknown[])[0]] };
    const NOT = "I'm not able to confirm that right now.";
    const out = await runKnowledgeTry({ ...REQ, chat: [{ from: 'candidate', text: 'Is there a bond?' }, { from: 'bot', text: NOT }, { from: 'candidate', text: 'Is there a notice period?' }] }, {
      store: onlyTryItems(one).store, runner: runnerAnswering({ action: 'reply', reply: NOT }).runner, log: () => undefined,
    });
    if ('error' in out) throw new Error('unexpected');
    expect(out.messages.map((m) => m.text).join(' ')).not.toContain('As I mentioned');
    expect(out.messages.map((m) => m.text)).not.toContain(NOT);
    expect(out.would_list_question).toBe(true);
    const item = await runKnowledgeTry({ ...REQ, chat: [{ from: 'candidate', text: 'Where is it?' }, { from: 'bot', text: 'The office is in HSR Layout, Bengaluru.' }, { from: 'candidate', text: 'Which area exactly?' }] }, {
      store: onlyTryItems(one).store, runner: runnerAnswering({ action: 'reply', reply: 'The office is in HSR Layout, Bengaluru.' }).runner, log: () => undefined,
    });
    if ('error' in item) throw new Error('unexpected');
    expect(item.messages[0]!.text).toBe('As I mentioned: The office is in HSR Layout, Bengaluru.');
  });
});
