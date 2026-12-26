/**
 * M052 end to end: Lexy on WhatsApp over the real migrations on a real Postgres (PGlite), the real
 * staff API, webhook, sender, Meta client, chat worker and reconcile, and a fake Meta server on
 * 127.0.0.1 (design 8.2). No real service, no real number, no model: the chat's proposals are a
 * stub, so this proves what the code does with each kind of answer, not the model's words
 * (scripts/whatsapp-lexy-chat-eval.ts does that).
 *
 * PGlite is not a dependency of this package, so this runs only when WHATSAPP_E2E_PGLITE names a folder
 * whose node_modules holds @electric-sql/pglite (locally: C:/tmp/m042/pgcheck); otherwise it is skipped
 * (CI's whatsapp-lexy-test job installs the pinned PGlite and sets it, M052 fix F12).
 * It applies every migration, then the `_wl` helper functions of app/supabase/tests/whatsapp_lexy_assert.sql
 * (invented people, jobs, rounds and bookings, and small read helpers). The /book person gate (0154) is
 * the REAL one: step 7 writes a real live Meet booking (and its round) and the gate reads it. Nothing here
 * stubs the gate (review minor 14: an earlier version of this header said it did).
 *
 * Walks, in order, on one person and one number:
 *   1. an admin turns Lexy manual on and invites from the staff API; the template goes with its URL
 *      button (no parameter) and the "Not interested" quick reply;
 *   2. "how do I book?" -> the model's words, then the link message written by code;
 *   3. "are you a bot?" -> the AI disclosure; Meta sending the same message twice changes nothing;
 *   4. salary -> the approved "no detail" line and an open question for staff;
 *   5. staff add an answer to that question -> the next same question is answered from it;
 *   6. a second application of the same person with a Christy thread that is not open -> a typed
 *      message goes to Lexy;
 *   7. a booking appears -> booked, and the booked message (the window is open);
 *   8. a typed STOP with every switch off -> both threads opted out, do-not-call, one reply;
 *   9. the automatic trigger: before and after the baseline, and a duplicate;
 *   then: no number, name, email or Meta id in any stored row but the words tables, and none in any log.
 * All people, numbers and ids are invented.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWhatsappClient } from '../integrations/whatsapp/client.js';
import { loadWhatsappConfig } from '../integrations/whatsapp/config.js';
import type { LexyChatInput, LexyChatResult } from '../integrations/whatsapp/lexy-chat.js';
import { runLexyChatTick } from '../integrations/whatsapp/lexy-chat-worker.js';
import type { LexyBooking } from '../integrations/whatsapp/lexy-sender.js';
import { runSenderTick } from '../integrations/whatsapp/sender.js';
import {
  createSupabaseLexyStore,
  createSupabaseWhatsappStaffStore,
  createSupabaseWhatsappStore,
  type LexyStore,
  type WhatsappStaffStore,
  type WhatsappStore,
} from '../integrations/whatsapp/store.js';
import {
  LEXY_LINK_LINE_2,
  LEXY_REPLY_AI_DISCLOSURE,
  LEXY_REPLY_BOOKED,
  REPLY_NO_DETAIL,
  REPLY_STOP,
} from '../integrations/whatsapp/texts.js';
import { createWhatsappStaffRouter } from '../routes/whatsapp-staff.js';
import { createWhatsappWebhookRouter } from '../routes/whatsapp-webhook.js';
import { metaInboundBody, signMetaWebhook, startFakeMetaServer, type FakeMetaServer } from './support/fake-meta-whatsapp.js';

const PGLITE_DIR = process.env.WHATSAPP_E2E_PGLITE;
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const SECRET = 'app-secret-invented-three';
const VERIFY = 'verify-token-invented-three';
const PHONE_ID = '1234500003';
const ADMIN = '00000000-0000-4000-8000-0000000000ab';
const BOOK = 'https://hiku.example.test/book';
// _wl.person(1): '+9198765' || '00001'; its Ashby person id is _wl.uid(30, 1).
const DIGITS = '919876500001';
/** Random ids, hashes and fractions of a second can hold any five digits; what is left must not hold the number's. */
const withoutRandomDigits = (text: string) => text
  .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, '<id>')
  .replace(/\b[0-9a-f]{32,}\b/gi, '<hash>')
  .replace(/(\d{2}:\d{2}:\d{2})\.\d+/g, '$1');
const NAME_PART = 'Rohan Test';

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>; exec: (sql: string) => Promise<unknown>; close: () => Promise<void> };

const BOOTSTRAP = `
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
create role supabase_admin nologin; create role authenticator nologin;
create schema extensions; create extension pgcrypto with schema extensions;
create schema auth; create schema storage;
create table auth.users (id uuid primary key default gen_random_uuid(), email text, phone text,
  raw_app_meta_data jsonb default '{}', raw_user_meta_data jsonb default '{}', is_sso_user boolean default false,
  email_confirmed_at timestamptz, last_sign_in_at timestamptz, banned_until timestamptz, deleted_at timestamptz,
  created_at timestamptz default now(), updated_at timestamptz default now(), aud text, role text);
create table auth.identities (id uuid primary key default gen_random_uuid(), user_id uuid references auth.users(id),
  provider text, provider_id text, identity_data jsonb default '{}', email text, last_sign_in_at timestamptz,
  created_at timestamptz default now(), updated_at timestamptz default now());
create table auth.sessions (id uuid primary key default gen_random_uuid(), user_id uuid, aal text, not_after timestamptz,
  created_at timestamptz default now(), updated_at timestamptz default now());
create table auth.mfa_amr_claims (id uuid primary key default gen_random_uuid(), session_id uuid, authentication_method text,
  created_at timestamptz default now(), updated_at timestamptz default now());
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create function auth.role() returns text language sql stable as $$ select nullif(current_setting('request.jwt.claim.role', true), '') $$;
create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
create table storage.buckets (id text primary key, name text, public boolean default false, owner uuid,
  file_size_limit bigint, allowed_mime_types text[], created_at timestamptz default now(), updated_at timestamptz default now());
create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets(id), name text,
  owner uuid, metadata jsonb, path_tokens text[], created_at timestamptz default now(), updated_at timestamptz default now(), last_accessed_at timestamptz);
alter table storage.objects enable row level security;
create function storage.foldername(name text) returns text[] language sql immutable as $$ select string_to_array(name, '/') $$;
create function storage.filename(name text) returns text language sql immutable as $$ select (string_to_array(name, '/'))[array_length(string_to_array(name, '/'), 1)] $$;
create function storage.extension(name text) returns text language sql immutable as $$ select 'x' $$;
grant usage on schema auth, storage, extensions to anon, authenticated, service_role;
create publication supabase_realtime;
set search_path = "$user", public, extensions;
`;

const stripPsql = (sql: string) => sql.split('\n').filter((l) => !/^\s*\\/.test(l)).join('\n');

/** The service-role client's rpc over PGlite. A function returning a scalar answers the scalar. */
function rpcClient(db: Db): SupabaseClient {
  return {
    async rpc(fn: string, args: Record<string, unknown>) {
      const keys = Object.keys(args);
      const params = keys.map((k) => {
        const v = args[k];
        return v !== null && typeof v === 'object' ? JSON.stringify(v) : v;
      });
      const list = keys.map((k, i) => {
        const v = args[k];
        return `${k} => $${i + 1}${v !== null && typeof v === 'object' ? '::jsonb' : ''}`;
      });
      try {
        const r = await db.query(`select screening_v2.${fn}(${list.join(', ')}) as r`, params);
        return { data: r.rows[0]?.r ?? null, error: null };
      } catch (e) {
        return { data: null, error: { message: (e as Error).message } };
      }
    },
  } as unknown as SupabaseClient;
}

describe.skipIf(!PGLITE_DIR)('Lexy on WhatsApp, end to end (PGlite + fake Meta)', () => {
  let db: Db;
  let meta: FakeMetaServer;
  let store: WhatsappStore;
  let lexy: LexyStore;
  let staff: WhatsappStaffStore;
  let env: NodeJS.ProcessEnv;
  let link: string;
  const logs: string[] = [];
  const T = (min: number) => new Date(Date.parse('2026-11-03T04:35:00Z') + min * 60_000);
  let now = T(0);
  const booking = (): LexyBooking => ({ publicOn: true, bookUrl: BOOK, requireR1Stage: false });
  const log = (event: string, fields: Record<string, string | number | boolean>) => { logs.push(JSON.stringify([event, fields])); };
  const one = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0] ?? {};
  const all = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;

  const tick = (e: NodeJS.ProcessEnv = env) =>
    runSenderTick({
      store,
      client: createWhatsappClient(loadWhatsappConfig(e)),
      config: () => loadWhatsappConfig(e),
      firstMessagesActive: () => false,
      clock: () => now,
      log,
      lexy: { store: lexy, active: () => loadWhatsappConfig(e).enabled, booking, preflight: async () => ({ ok: true }) },
    });

  /** The model stub: what Lexy's chat proposes for the newest candidate words. */
  const seen: LexyChatInput[] = [];
  const propose = async (input: LexyChatInput): Promise<LexyChatResult> => {
    seen.push(input);
    const last = input.chat.at(-1)?.text.toLowerCase() ?? '';
    if (last.includes('book')) return { kind: 'send_link', text: 'Sure, you can pick a time on the booking page.' };
    if (last.includes('bot')) return { kind: 'reply', text: LEXY_REPLY_AI_DISCLOSURE };
    if (last.includes('salary')) {
      const a = input.approvedAnswers.find((x) => x.question.toLowerCase().includes('salary'));
      return a ? { kind: 'reply', text: a.answer } : { kind: 'unknown', topic: 'salary' };
    }
    return { kind: 'reply', text: 'Happy to help with the next step.' };
  };
  const chat = () => runLexyChatTick({ store: lexy, dailyTurns: 300, propose, clock: () => now, log });

  const hook = (cfgEnv: NodeJS.ProcessEnv = env) => {
    const app = express();
    app.use('/wa', createWhatsappWebhookRouter({ config: () => loadWhatsappConfig(cfgEnv), store: () => store, clock: () => now }));
    return app;
  };
  let seq = 0;
  const say = async (text: string, id = `wamid.in.${++seq}`) => {
    const body = metaInboundBody(PHONE_ID, DIGITS, { id, timestamp: String(Math.floor(now.getTime() / 1000)), type: 'text', text: { body: text } });
    const raw = JSON.stringify(body);
    const r = await request(hook()).post('/wa/webhook').set('content-type', 'application/json').set('x-hub-signature-256', signMetaWebhook(raw, SECRET)).send(raw);
    expect(r.status).toBe(200);
    return body;
  };
  const staffApp = () => {
    const app = express();
    app.use(express.json());
    app.use((req: Request, _res: Response, next: NextFunction) => {
      (req as unknown as { authUser: unknown }).authUser = { id: ADMIN, appRole: 'admin', active: true, shared: false };
      next();
    });
    app.use('/api/whatsapp', createWhatsappStaffRouter({
      store: () => staff, config: () => loadWhatsappConfig(env), booking, clock: () => now,
      visibleLinks: async (ids) => new Set(ids),
    }));
    return app;
  };
  const version = async () => Number((await request(staffApp()).get('/api/whatsapp/overview')).body.switches.version);
  const textsTo = () => meta.requests.filter((q) => q.body.to === DIGITS && q.body.type === 'text').map((q) => (q.body.text as { body: string }).body);

  beforeAll(async () => {
    const base = path.join(PGLITE_DIR!, 'node_modules', '@electric-sql', 'pglite', 'dist');
    const { PGlite } = await import(pathToFileURL(path.join(base, 'index.js')).href);
    const { pgcrypto } = await import(pathToFileURL(path.join(base, 'contrib', 'pgcrypto.js')).href);
    const { pg_trgm } = await import(pathToFileURL(path.join(base, 'contrib', 'pg_trgm.js')).href);
    const { unaccent } = await import(pathToFileURL(path.join(base, 'contrib', 'unaccent.js')).href);
    db = new PGlite({ extensions: { pgcrypto, pg_trgm, unaccent } }) as Db;
    await db.exec(BOOTSTRAP);
    const dir = path.join(REPO, 'app/supabase/migrations');
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
      await db.exec(stripPsql(readFileSync(path.join(dir, f), 'utf8')));
    }
    const assertSql = readFileSync(path.join(REPO, 'app/supabase/tests/whatsapp_lexy_assert.sql'), 'utf8');
    const helpers = assertSql.slice(assertSql.indexOf('create schema if not exists _wl;'), assertSql.indexOf('\n-- ═'));
    await db.exec(helpers);
    link = String((await one(`select _wl.person(1) as id`)).id);
    meta = await startFakeMetaServer();
    env = {
      WHATSAPP_ENABLED: 'true',
      WHATSAPP_CHAT_ENABLED: 'true',
      WHATSAPP_ACCESS_TOKEN: 'token-invented-three',
      WHATSAPP_PHONE_NUMBER_ID: PHONE_ID,
      WHATSAPP_APP_SECRET: SECRET,
      WHATSAPP_VERIFY_TOKEN: VERIFY,
      WHATSAPP_BASE_URL: meta.baseUrl,
    };
    const client = rpcClient(db);
    store = createSupabaseWhatsappStore(client);
    lexy = createSupabaseLexyStore(client);
    staff = createSupabaseWhatsappStaffStore(client);
  }, 900_000);

  afterAll(async () => {
    await meta?.close();
    await db?.close();
  });

  it('dark: the invite is refused while Lexy manual is off; nothing is sent', async () => {
    const r = await request(staffApp()).post('/api/whatsapp/lexy/invites').send({ application_link_ids: [link] });
    expect(r.body.results).toEqual([{ application_link_id: link, outcome: 'refused', code: 'lexy_off', invite_id: null }]);
    await tick();
    expect(meta.requests).toHaveLength(0);
  });

  it('1. an admin switches Lexy manual on and invites; the template goes with its URL button and quick reply', async () => {
    now = T(1);
    const sw = await request(staffApp()).post('/api/whatsapp/switches').send({ switch: 'lexy_manual', on: true, expected_version: await version() });
    expect(sw.body.status).toBe('ok');
    const r = await request(staffApp()).post('/api/whatsapp/lexy/invites').send({ application_link_ids: [link] });
    expect(r.body.results[0]).toMatchObject({ outcome: 'queued', code: null });
    const again = await request(staffApp()).post('/api/whatsapp/lexy/invites').send({ application_link_ids: [link] });
    expect(again.body.results[0].outcome).toBe('exists');
    now = T(2);
    const t = await tick();
    expect(t).toMatchObject({ lexyPlanned: true, sent: 1, failed: 0 });
    const tpl = meta.requests.at(-1)!.body as { to: string; template: { name: string; components: { type: string; index?: string; parameters: { text?: string; payload?: string }[] }[] } };
    expect(tpl.to).toBe(DIGITS);
    expect(tpl.template.name).toBe('lexy_r1_invite_v1');
    expect(tpl.template.components.map((c) => [c.type, c.index ?? null])).toEqual([['body', null], ['button', '1']]);
    expect(tpl.template.components[0]!.parameters.map((p) => p.text)).toEqual(['Rohan', 'Inside Sales Associate']);
    expect(tpl.template.components[1]!.parameters[0]!.payload).toMatch(/^wa1:no:[0-9a-f-]{36}$/);
    // One first message a day: a second pass sends nothing new.
    now = T(3);
    expect((await tick()).sent).toBe(0);
  });

  it('2. "how do I book?": the model\'s words, then the link message written by code', async () => {
    now = T(4);
    await say('How do I book the interview?');
    now = T(5);
    const c = await chat();
    expect(c.outcomes).toEqual({ link: 1 });
    expect(JSON.stringify(seen.at(-1))).not.toMatch(/Rohan|\+91|919876|example\.test|https:/);
    await tick();
    const [words, linkMsg] = textsTo().slice(-2);
    expect(words).toBe('Sure, you can pick a time on the booking page.');
    expect(linkMsg).toContain(BOOK);
    expect(linkMsg).toContain(LEXY_LINK_LINE_2);
  });

  it('3. "are you a bot?" gets the AI disclosure; the same Meta delivery twice changes nothing', async () => {
    now = T(6);
    const body = await say('Are you a bot?', 'wamid.in.dup');
    const raw = JSON.stringify(body);
    const again = await request(hook()).post('/wa/webhook').set('content-type', 'application/json').set('x-hub-signature-256', signMetaWebhook(raw, SECRET)).send(raw);
    expect(again.status).toBe(200);
    now = T(7);
    expect((await chat()).claimed).toBe(1);
    await tick();
    expect(textsTo().at(-1)).toBe(LEXY_REPLY_AI_DISCLOSURE);
    const stored = await one(`select count(*)::int as n from screening_v2.whatsapp_chat_messages where body = 'Are you a bot?'`);
    expect(stored.n).toBe(1);
    now = T(8);
    expect((await chat()).claimed).toBe(0);
  });

  it('4. salary: the approved "no detail" line, and the question is listed for staff', async () => {
    now = T(9);
    await say('What is the salary for this role?');
    now = T(10);
    expect((await chat()).outcomes).toEqual({ unknown: 1 });
    await tick();
    expect(textsTo().at(-1)).toBe(REPLY_NO_DETAIL);
    const q = await request(staffApp()).get('/api/whatsapp/questions');
    expect(q.body.items).toHaveLength(1);
    expect(q.body.items[0]).toMatchObject({ bot: 'lexy', topic: 'salary', text: 'What is the salary for this role?' });
  });

  it('5. staff add an answer to that question; the next same question is answered from it', async () => {
    now = T(11);
    const qid = (await request(staffApp()).get('/api/whatsapp/questions')).body.items[0].id as string;
    const a = await request(staffApp()).post('/api/whatsapp/answers').send({
      bot: 'lexy', job_mapping_id: null, question: 'What is the salary?', answer: 'The salary band is in the job description you applied to.', question_id: qid,
    });
    expect(a.body.status).toBe('ok');
    expect((await request(staffApp()).get('/api/whatsapp/questions')).body.items).toEqual([]);
    expect((await request(staffApp()).get('/api/whatsapp/answers')).body.items[0]).toMatchObject({ question: 'What is the salary?', status: 'active' });
    now = T(12);
    await say('salary?');
    now = T(13);
    await chat();
    expect(seen.at(-1)!.approvedAnswers).toEqual([{ question: 'What is the salary?', answer: 'The salary band is in the job description you applied to.' }]);
    await tick();
    expect(textsTo().at(-1)).toBe('The salary band is in the job description you applied to.');
  });

  it('6. a second application with a Christy thread that is not open: a typed message goes to Lexy', async () => {
    now = T(14);
    const cand = String((await one(`select _wl.cand($1::uuid) as c`, [link])).c);
    const christyLink = String((await one(`select _wl.app(1, 2, $1::uuid) as l`, [cand])).l);
    await db.query(
      `insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256, last_outbound_at,
         last_activity_at, created_at, updated_at)
       values ($1::uuid, $2::uuid, 'warm', _wl.digest($1::uuid), $3::timestamptz, $3::timestamptz, $3::timestamptz, $3::timestamptz)`,
      [christyLink, cand, T(13).toISOString()],
    );
    await say('Is the interview in English?');
    const where = await one(
      `select t.lane from screening_v2.whatsapp_chat_messages cm join screening_v2.whatsapp_threads t on t.id = cm.thread_id
        where cm.body = 'Is the interview in English?'`);
    expect(where.lane).toBe('lexy');
    now = T(15);
    await chat();
    await tick();
    expect(textsTo().at(-1)).toBe('Happy to help with the next step.');
  });

  it('7. a booking appears: booked, and the booked message while the window is open', async () => {
    now = T(16);
    // A real live Meet booking (and its round) for the person: the real 0154 gate reads it.
    await db.query(`select _wl.booking(_wl.cand($1::uuid), 901)`, [link]);
    const r = await lexy.reconcile(now.toISOString(), 200);
    expect(r).toMatchObject({ status: 'ok', booked: 1 });
    await tick();
    expect(textsTo().at(-1)).toBe(LEXY_REPLY_BOOKED);
    const threadId = String((await one(`select (_wl.inv($1::uuid)).thread_id as t`, [link])).t);
    const conv = await request(staffApp()).get(`/api/whatsapp/conversations/${threadId}`);
    expect(conv.body.invite.state).toBe('booked');
    expect(conv.body.messages[0].text).toContain('Hi Rohan, this is Lexy');
    // Reconcile again: no second booked message.
    now = T(17);
    await lexy.reconcile(now.toISOString(), 200);
    await tick();
    expect(textsTo().filter((x) => x === LEXY_REPLY_BOOKED)).toHaveLength(1);
  });

  it('8. a typed STOP with every switch off: both threads opted out, do-not-call, one reply', async () => {
    now = T(18);
    expect((await request(staffApp()).post('/api/whatsapp/switches').send({ switch: 'lexy_manual', on: false, expected_version: await version() })).body.status).toBe('ok');
    const off = { ...env, WHATSAPP_ENABLED: 'false' };
    await say('STOP');
    const threads = await all(`select lane, opted_out_at is not null as out from screening_v2.whatsapp_threads order by lane`);
    expect(threads).toEqual([{ lane: 'lexy', out: true }, { lane: 'warm', out: true }]);
    const dnc = await one(`select count(*)::int as n from screening_v2.phone_suppressions s where s.candidate_id = _wl.cand($1::uuid)`, [link]);
    expect(dnc.n).toBeGreaterThanOrEqual(1);
    now = T(19);
    await tick(off);
    expect(textsTo().at(-1)).toBe(REPLY_STOP);
    expect(textsTo().filter((x) => x === REPLY_STOP)).toHaveLength(1);
    // After STOP nothing more goes out, even a model answer.
    await say('hello again');
    now = T(20);
    await chat();
    await tick(off);
    expect(textsTo().at(-1)).toBe(REPLY_STOP);
  });

  it('9. the automatic trigger: off, before the baseline, after it, and a duplicate', async () => {
    now = T(21);
    await db.exec(`insert into screening_v2.ashby_stage_catalog (stage_id, title, stage_type, order_in_plan, milestone, milestone_source)
                   values ('wl-r1', 'R1', 'Active', 3, 'r1', 'default') on conflict (stage_id) do nothing;`);
    const second = String((await one(`select _wl.person(2) as id`)).id);
    const appId = String((await one(`select _wl.app_id($1::uuid) as a`, [second])).a);
    const nudge = async (at: Date) => String((await one(`select screening_v2.whatsapp_lexy_stage_nudge($1, 'wl-r1', $2::timestamptz) ->> 'result' as r`, [appId, at.toISOString()])).r);
    expect(await nudge(T(21))).toBe('off');
    now = T(22);
    expect((await request(staffApp()).post('/api/whatsapp/switches').send({ switch: 'lexy_auto', on: true, expected_version: await version() })).body.status).toBe('ok');
    expect(await nudge(T(21))).toBe('before_baseline');
    expect(await nudge(T(23))).toBe('queued');
    expect(await nudge(T(24))).toBe('exists');
    const inv = await one(`select source from screening_v2.whatsapp_lexy_invites where ashby_application_id = $1`, [appId]);
    expect(inv.source).toBe('auto_r1');
    const ov = (await request(staffApp()).get('/api/whatsapp/overview')).body;
    expect(ov.switches.lexy).toMatchObject({ manual: false, auto: true, auto_held: false });
  });

  it('the search for the number looks past random ids, and past nothing else', () => {
    for (const random of ['0d987650-0000-4000-8000-000000098765', 'a'.repeat(27) + '98765', '2026-12-21T22:04:24.987651+00:00']) {
      expect(withoutRandomDigits(`"${random}"`)).not.toContain('98765');
    }
    for (const leak of [DIGITS, `+${DIGITS}`, '98765 00001', '98765*****', 'tel:9876500001', `wa-${DIGITS}-1`, '22:04:24 98765']) {
      expect(withoutRandomDigits(`"${leak}"`)).toContain('98765');
    }
  });

  it('no number, name, email or Meta id in any stored row but the words; none in any log line', async () => {
    const tables = (await all(`select table_name from information_schema.tables where table_schema = 'screening_v2'
                                 and table_name like 'whatsapp%' and table_name not in ('whatsapp_chat_messages', 'whatsapp_answers')`))
      .map((r) => String(r.table_name));
    expect(tables).toEqual(expect.arrayContaining(['whatsapp_threads', 'whatsapp_messages', 'whatsapp_lexy_invites', 'whatsapp_open_questions', 'whatsapp_staff_events']));
    for (const t of tables) {
      const rows = String((await one(`select coalesce(jsonb_agg(to_jsonb(x)), '[]')::text as j from screening_v2.${t} x`)).j);
      expect(withoutRandomDigits(rows), `${t} holds the start of the number`).not.toContain('98765');
      for (const secret of [DIGITS, 'wamid', NAME_PART, 'example.test', 'salary?', 'STOP']) {
        expect(rows, `${t} holds ${secret}`).not.toContain(secret);
      }
    }
    expect(withoutRandomDigits(logs.join('\n'))).not.toContain('98765');
    for (const secret of [DIGITS, 'wamid', NAME_PART, 'Rohan', 'example.test', 'salary', BOOK]) {
      expect(logs.join('\n'), secret).not.toContain(secret);
    }
  });
});
