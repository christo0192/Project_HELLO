/**
 * The conversations for the "switch off" comparison (M066 N13). The same file runs on the code and the migrations of
 * before 0260 (it wrote fixtures/whatsapp-indep-before.json) and on the code of now, so it uses nothing newer.
 * `transcript` keeps everything a candidate, the dialler, the model or the team could see, without random ids.
 */
import type { Person, Scene, Shown } from './whatsapp-indep-world.js';

export type Walk = [name: string, start: string, run: (s: Scene) => Promise<Person[]>];

const say = async (s: Scene, p: Person, text: string, wait = 6): Promise<Shown[]> => { s.advance(20); await s.says(p, text); return s.wait(wait); };
const last = (o: Shown[]): Shown => o[o.length - 1]!;

export const WALKS: readonly Walk[] = [
  ['warm words', '2026-11-03 15:00', async (s) => {
    const p = await s.asked();
    for (const t of ['ok', 'yes', 'no', 'no', '👍', 'thanks', 'where is the office?', 'no', 'yes']) await say(s, p, t);
    return [p];
  }],
  ['warm times', '2026-11-03 15:00', async (s) => {
    const p = await s.asked();
    const ask = await say(s, p, 'tomorrow 5 pm');
    for (const t of ['yes', 'ok', 'no', 'haan', 'after 6', '5:30', 'shaam ko karna']) await say(s, p, t);
    await s.taps(p, last(ask), 'Yes, call then');
    const done = await s.wait(5);
    for (const t of ['ok', 'tomorrow 6 pm', 'no']) await say(s, p, t);
    await s.taps(p, last(done), 'Change time');
    await s.wait(5);
    await s.taps(p, last(done), 'Cancel this time');
    await s.wait(5);
    return [p];
  }],
  ['warm call now', '2026-11-03 15:00', async (s) => {
    const p = await s.asked();
    const notice = s.shown()[0]!;
    await say(s, p, 'call me now');
    await s.taps(p, notice, 'Call me now');
    await s.wait(5);
    return [p];
  }],
  ['cold yes', '2026-11-03 15:00', async (s) => {
    const p = await s.asked({ lane: 'cold' });
    for (const t of ['👍', 'what is the job?', 'ok', 'yes', 'ok', 'no', 'yes']) await say(s, p, t);
    return [p];
  }],
  ['cold no', '2026-11-03 15:00', async (s) => {
    const p = await s.asked({ lane: 'cold' });
    for (const t of ['what is the job?', 'no', 'yes', 'sorry i am interested']) await say(s, p, t);
    return [p];
  }],
  ['stop, half and whole', '2026-11-03 15:00', async (s) => {
    const p = await s.asked();
    for (const t of ['please stop calling me during office hours', 'no', 'ok', 'yes', 'stop', 'yes']) await say(s, p, t);
    return [p];
  }],
  ['media and reactions', '2026-11-03 15:00', async (s) => {
    const p = await s.asked();
    await s.sendsMedia(p, 'audio'); await s.wait(5);
    await s.sendsMedia(p, 'image'); await s.wait(5);
    await s.sendsMedia(p, 'sticker'); await s.wait(5);
    await s.sendsMedia(p, 'unsupported'); await s.wait(5);
    await s.reacts(p, s.shown()[0]!, '👍'); await s.wait(5);
    return [p];
  }],
  ['message during writing', '2026-11-03 15:00', async (s) => {
    const p = await s.asked();
    let n = 0;
    s.model(async () => { n += 1; if (n === 1) { s.advance(2); await s.says(p, 'And is it 5 days?'); } return { action: 'reply', reply: 'It is a full-time role.' }; });
    await say(s, p, 'is it full time?', 25);
    return [p];
  }],
  ['model fails', '2026-11-03 15:00', async (s) => {
    const p = await s.asked({ lane: 'cold' });
    s.modelFails(5);
    await say(s, p, 'is it full time?', 40);
    return [p];
  }],
  ['after the screening call', '2026-11-03 15:00', async (s) => {
    const p = await s.asked();
    const notice = s.shown()[0]!;
    await s.screened(p);
    s.advance(3600);
    for (const t of ['yes', 'when will you call?', 'tomorrow 5 pm', 'no']) await say(s, p, t);
    await s.taps(p, notice, 'Call me now'); await s.wait(5);
    return [p];
  }],
  ['two applications', '2026-11-03 15:00', async (s) => {
    const a = await s.asked({ title: 'Sales Advisor' });
    const b = await s.asked({ title: 'Account Manager', same: a });
    for (const t of ['is it full time?', '1', 'yes', 'no']) await say(s, a, t);
    return [a, b];
  }],
  ['Lexy', '2026-11-03 15:00', async (s) => {
    const p = await s.invited();
    for (const t of ['ok', 'is camera needed?', 'no', 'yes', 'no', 'no', '👍']) await say(s, p, t);
    await s.sendsMedia(p, 'audio'); await s.wait(5);
    await say(s, p, 'please stop sending me messages every day');
    await say(s, p, 'yes');
    return [p];
  }],
  ['Christy and Lexy', '2026-11-03 15:00', async (s) => {
    const l = await s.invited({ title: 'Account Manager' });
    const c = await s.asked({ title: 'Sales Advisor', lane: 'cold', same: l });
    for (const t of ['yes', 'no', 'is camera needed?', 'stop']) await say(s, c, t);
    return [c, l];
  }],
];

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
/** Random ids, digests and the real clock out; the simulated times stay. */
const clean = (v: unknown): string => JSON.stringify(v)
  .replace(UUID, 'U').replace(/[0-9a-f]{64}/g, 'H').replace(/wamid\.[A-Za-z0-9_.=-]+/g, 'M')
  .replace(/"20(?!26-1[01])\d\d-\d\d-\d\dT[^"]*"/g, '"T"');

const TABLES: readonly [string, string][] = [
  ['whatsapp_threads', 'application_link_id = any($1)'],
  ['whatsapp_messages', 'thread_id in (select id from screening_v2.whatsapp_threads where application_link_id = any($1))'],
  ['whatsapp_chat_messages', 'thread_id in (select id from screening_v2.whatsapp_threads where application_link_id = any($1))'],
  ['whatsapp_lexy_invites', 'application_link_id = any($1)'],
  ['phone_engagements', 'application_link_id = any($1)'],
  ['phone_appointments', 'engagement_id in (select id from screening_v2.phone_engagements where application_link_id = any($1))'],
];

export interface Transcript { phone: string[]; model: string[]; calls: string[]; rows: Record<string, string[]>; dialWakes: number }

export async function transcript(s: Scene, people: Person[]): Promise<Transcript> {
  const rows: Record<string, string[]> = {};
  for (const [t, where] of TABLES) {
    const links = `{${people.map((p) => p.link).join(',')}}`;
    const r = await s.all(`select to_jsonb(x) as j from screening_v2.${t} x where ${where.replace('$1', '$1::uuid[]')}`, [links]);
    rows[t] = r.map((x) => clean(Object.fromEntries(Object.entries(x.j as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1))))).sort();
  }
  const calls: string[] = [];
  for (const p of people.filter((x) => x.lane !== 'lexy')) {
    for (const h of [0, 1, 18, 26, 50]) calls.push(clean(await s.call(p, new Date(s.now.getTime() + h * 3_600_000))));
  }
  return {
    phone: s.w.meta.requests.map((q) => clean(q.body)),
    model: s.turns.map((t) => clean(t.user)),
    calls,
    rows,
    dialWakes: s.dialWakes,
  };
}
