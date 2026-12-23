/**
 * M054 end to end: a TA replies to a candidate's WhatsApp chat from HIKU, over the real migrations on a
 * real Postgres (PGlite), the real staff APIs (conversation read and the reply routes), the real webhook,
 * sender, Meta client and both chat workers, and a fake Meta server on 127.0.0.1. The model is a stub,
 * so this proves what the code does around it (when it is asked, and with what), not its words.
 *
 * PGlite is not a dependency of this package, so this runs only when WHATSAPP_E2E_PGLITE names a folder
 * whose node_modules holds @electric-sql/pglite (locally: C:/tmp/m042/pgcheck); otherwise it is skipped.
 * It applies every migration, then the `_ws` fixture helpers of
 * app/supabase/tests/whatsapp_staff_reply_assert.sql (invented TAs with Google names, people, threads).
 *
 * The staff row goes through the real sender (render.ts 'staff'), Meta statuses and a Meta refusal.
 *
 * Walks, on one Christy person and one Lexy person:
 *   1. dark: the reply is refused `off`, nothing is stored;
 *   2. an admin turns the switch on; the candidate writes; Christy's model answers as plain text;
 *   3. a TA (admin: the page is hidden from interviewers, M056) reads the chat and replies; a double click
 *      sends once; an interviewer gets 403;
 *      a second TA who read the chat before that reply gets stale_view; the sender sends it as plain text
 *      (preview_url false, signed); delivered and read reach the panel;
 *   4. the candidate writes again: the model is NOT asked; the chat is back in "Needs the team";
 *   5. hand back: the next message is answered by the model, which reads the TA's words as the team's;
 *      a Meta 131047 refusal fails a staff reply and the panel carries the code;
 *   6. 25 hours later the window is closed; after STOP the reply is refused opted_out;
 *   7. Lexy: the same quiet and hand back with Lexy's chat worker;
 *   8. switch off: refused, every quiet ends;
 *   then: no number, name, email or Meta id in any stored row but the words; none in any log.
 * All people, numbers and ids are invented.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChatInput, ChatResult } from '../integrations/whatsapp/chat.js';
import { runChatTick } from '../integrations/whatsapp/chat-worker.js';
import { createWhatsappClient } from '../integrations/whatsapp/client.js';
import { loadWhatsappConfig } from '../integrations/whatsapp/config.js';
import type { LexyChatInput, LexyChatResult } from '../integrations/whatsapp/lexy-chat.js';
import { runLexyChatTick } from '../integrations/whatsapp/lexy-chat-worker.js';
import { runSenderTick } from '../integrations/whatsapp/sender.js';
import { createSupabaseStaffReplyStore, type StaffReplyStore } from '../integrations/whatsapp/staff-reply-store.js';
import {
  createSupabaseLexyStore,
  createSupabaseWhatsappStaffStore,
  createSupabaseWhatsappStore,
  type LexyStore,
  type WhatsappStaffStore,
  type WhatsappStore,
} from '../integrations/whatsapp/store.js';
import { createWhatsappStaffReplyRouter } from '../routes/whatsapp-staff-reply.js';
import { createWhatsappStaffRouter } from '../routes/whatsapp-staff.js';
import { createWhatsappWebhookRouter } from '../routes/whatsapp-webhook.js';
import { metaInboundBody, metaStatusBody, signMetaWebhook, startFakeMetaServer, type FakeMetaServer } from './support/fake-meta-whatsapp.js';

const PGLITE_DIR = process.env.WHATSAPP_E2E_PGLITE;
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const SECRET = 'app-secret-invented-four';
const PHONE_ID = '1234500004';
// _ws.ta(n) = 00000000-0000-4000-8090-00000000000n; TA 1 is "  priya  sharma " and owns every person.
const PRIYA = '00000000-0000-4000-8090-000000000001';
const ARJUN = '00000000-0000-4000-8090-000000000005';
// _ws.person(n): mobile '+9197654' || lpad(n, 5, '0'), name 'Meera Test<n>'.
const DIGITS = '919765400001';
const LEXY_DIGITS = '919765400002';
const NAME_PART = 'Meera Test';
const SIGNED = '\n\n— Priya, Interview Kickstart hiring team';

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

type Role = 'admin' | 'interviewer' | 'viewer';

describe.skipIf(!PGLITE_DIR)('TA replies to WhatsApp chats from HIKU, end to end (PGlite + fake Meta)', () => {
  let db: Db;
  let meta: FakeMetaServer;
  let store: WhatsappStore;
  let lexy: LexyStore;
  let staff: WhatsappStaffStore;
  let replies: StaffReplyStore;
  let env: NodeJS.ProcessEnv;
  let thread: string;
  let lexyThread: string;
  const logs: string[] = [];
  const T = (min: number) => new Date(Date.parse('2026-11-02T04:35:00Z') + min * 60_000);
  let now = T(0);
  const log = (event: string, fields: Record<string, unknown>) => { logs.push(JSON.stringify([event, fields])); };
  const one = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0] ?? {};
  const all = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;

  const tick = () =>
    runSenderTick({
      store,
      client: createWhatsappClient(loadWhatsappConfig(env)),
      config: () => loadWhatsappConfig(env),
      firstMessagesActive: () => false,
      clock: () => now,
      log,
    });

  /** Christy's model stub. */
  const seen: ChatInput[] = [];
  const propose = async (input: ChatInput): Promise<ChatResult> => {
    seen.push(input);
    return { kind: 'reply', text: 'Happy to help with that.' };
  };
  const chat = () => runChatTick({ store, dailyTurns: 300, propose, clock: () => now, log });
  /** Lexy's model stub. */
  const lexySeen: LexyChatInput[] = [];
  const lexyPropose = async (input: LexyChatInput): Promise<LexyChatResult> => {
    lexySeen.push(input);
    return { kind: 'reply', text: 'Glad to help.' };
  };
  const lexyChat = () => runLexyChatTick({ store: lexy, dailyTurns: 300, propose: lexyPropose, clock: () => now, log });

  const hook = () => {
    const app = express();
    app.use('/wa', createWhatsappWebhookRouter({ config: () => loadWhatsappConfig(env), store: () => store, clock: () => now }));
    return app;
  };
  let seq = 0;
  const say = async (text: string, digits = DIGITS) => {
    const body = metaInboundBody(PHONE_ID, digits, { id: `wamid.in.${++seq}`, timestamp: String(Math.floor(now.getTime() / 1000)), type: 'text', text: { body: text } });
    const raw = JSON.stringify(body);
    const r = await request(hook()).post('/wa/webhook').set('content-type', 'application/json').set('x-hub-signature-256', signMetaWebhook(raw, SECRET)).send(raw);
    expect(r.status).toBe(200);
  };
  const staffApp = (id: string, role: Role) => {
    const app = express();
    app.use(express.json());
    app.use((req: Request, _res: Response, next: NextFunction) => {
      (req as unknown as { authUser: unknown }).authUser = { id, appRole: role, active: true, shared: false };
      next();
    });
    const booking = () => ({ publicOn: false, bookUrl: null, requireR1Stage: false });
    app.use('/api/whatsapp', createWhatsappStaffRouter({ store: () => staff, config: () => loadWhatsappConfig(env), booking, clock: () => now }));
    app.use('/api/whatsapp', createWhatsappStaffReplyRouter({ store: () => replies, config: () => loadWhatsappConfig(env), booking, clock: () => now, log }));
    return app;
  };
  const priya = () => staffApp(PRIYA, 'admin');
  /** The `at` of the newest message the panel shows, as the panel received it. */
  const newestAt = async (t: string, app = priya()) => {
    const conv = await request(app).get(`/api/whatsapp/conversations/${t}`);
    expect(conv.status).toBe(200);
    const msgs = conv.body.messages as { at: string }[];
    return msgs.at(-1)!.at;
  };
  const replyAs = (app: express.Express, t: string, text: string, key: string, seenUntil: string) =>
    request(app).post(`/api/whatsapp/conversations/${t}/reply`).send({ text, client_key: key, seen_until: seenUntil });
  const staffRows = async (t: string) =>
    Number((await one(`select count(*)::int as n from screening_v2.whatsapp_messages where thread_id = $1 and reply_code = 'staff'`, [t])).n);
  const metaTexts = () => meta.requests.filter((q) => q.body.type === 'text').map((q) => q.body as { to: string; text: { body: string; preview_url?: boolean } });
  const key = (n: number) => `00000000-0000-4000-8077-${String(n).padStart(12, '0')}`;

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
    const assertSql = readFileSync(path.join(REPO, 'app/supabase/tests/whatsapp_staff_reply_assert.sql'), 'utf8');
    await db.exec(assertSql.slice(assertSql.indexOf('create schema if not exists _ws;'), assertSql.indexOf('\n-- ═')));
    // One Christy person (warm thread, never wrote yet) and one Lexy person; both owned by Priya.
    thread = String((await one(`select _ws.christy(1, null) as t`)).t);
    lexyThread = String((await one(`select _ws.lexy(2, null) as t`)).t);
    meta = await startFakeMetaServer();
    env = {
      WHATSAPP_ENABLED: 'true',
      WHATSAPP_CHAT_ENABLED: 'true',
      WHATSAPP_ACCESS_TOKEN: 'token-invented-four',
      WHATSAPP_PHONE_NUMBER_ID: PHONE_ID,
      WHATSAPP_APP_SECRET: SECRET,
      WHATSAPP_VERIFY_TOKEN: 'verify-token-invented-four',
      WHATSAPP_BASE_URL: meta.baseUrl,
    };
    const client = rpcClient(db);
    store = createSupabaseWhatsappStore(client);
    lexy = createSupabaseLexyStore(client);
    staff = createSupabaseWhatsappStaffStore(client);
    replies = createSupabaseStaffReplyStore(client);
  }, 900_000);

  afterAll(async () => {
    await meta?.close();
    await db?.close();
  });

  it('1. dark: with the switch off the reply is refused `off` and nothing is stored', async () => {
    now = T(1);
    await say('Hi, is this about the sales job?');
    const st = await request(priya()).get(`/api/whatsapp/conversations/${thread}/reply-state`);
    expect(st.body).toMatchObject({ can_reply: false, code: 'off', switch_on: false, may_send: true, bot: 'christy' });
    const r = await replyAs(priya(), thread, 'Hello from the team', key(1), await newestAt(thread));
    expect([r.status, r.body]).toEqual([403, { error: 'refused', code: 'off' }]);
    expect(await staffRows(thread)).toBe(0);
    expect((await one(`select count(*)::int as n from screening_v2.whatsapp_staff_events where action = 'staff_reply'`)).n).toBe(0);
  });

  it('2. an admin switches it on; the candidate\'s message is answered by the model as plain text', async () => {
    const admin = staffApp(ARJUN, 'admin');
    const s = await request(admin).get('/api/whatsapp/staff-reply/settings');
    expect(s.body).toMatchObject({ on: false, can_send: true });
    const sw = await request(admin).post('/api/whatsapp/staff-reply/switch').send({ on: true, expected_version: s.body.version });
    expect(sw.body.status).toBe('ok');
    now = T(2);
    const c = await chat();
    expect(c.claimed).toBe(1);
    expect(seen).toHaveLength(1);
    await tick();
    const last = metaTexts().at(-1)!;
    expect(last.to).toBe(DIGITS);
    expect(last.text.body).toBe('Happy to help with that.');
  });

  it('3. the TA replies; a double click sends once; an interviewer gets 403; a stale second TA is refused', async () => {
    now = T(3);
    await say('What is the salary?');
    now = T(4);
    const st = await request(priya()).get(`/api/whatsapp/conversations/${thread}/reply-state`);
    expect(st.body).toMatchObject({ can_reply: true, code: null, bot_quiet: false });
    // The bot has not answered yet, but the TA takes it. A second TA read the chat at the same moment.
    const seenUntil = await newestAt(thread);
    const r = await replyAs(priya(), thread, 'The pay band is shared in the next call.', key(2), seenUntil);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'ok', duplicate: false });
    const again = await replyAs(priya(), thread, 'The pay band is shared in the next call.', key(2), seenUntil);
    expect(again.body).toMatchObject({ status: 'ok', duplicate: true, message_id: r.body.message_id });
    expect(await staffRows(thread)).toBe(1);
    const row = await one(
      `select m.status, m.purpose, cm.body from screening_v2.whatsapp_messages m join screening_v2.whatsapp_chat_messages cm on cm.id = m.chat_message_id
        where m.id = $1`, [r.body.message_id]);
    expect(row).toEqual({ status: 'queued', purpose: 'reply', body: `The pay band is shared in the next call.${SIGNED}` });
    const other = staffApp('00000000-0000-4000-8090-000000000003', 'interviewer');
    expect((await replyAs(other, thread, 'Hello', key(3), seenUntil)).status).toBe(403);
    const second = await replyAs(staffApp(ARJUN, 'admin'), thread, 'From Arjun', key(4), seenUntil);
    expect([second.status, second.body]).toEqual([409, { error: 'refused', code: 'stale_view' }]);
    expect(await staffRows(thread)).toBe(1);
    // The quiet is shown; the thread left "Needs the team".
    const st2 = await request(priya()).get(`/api/whatsapp/conversations/${thread}/reply-state`);
    expect(st2.body).toMatchObject({ bot_quiet: true, quiet_until: expect.any(String) });
  });

  it('3a. the sender sends the staff row as one plain text with preview_url false and the signature', async () => {
    now = T(5);
    const before = meta.requests.length;
    const t = await tick();
    expect(t).toMatchObject({ sent: 1, failed: 0 });
    expect(meta.requests.length).toBe(before + 1);
    const q = meta.requests.at(-1)!.body as { to: string; type: string; text: { body: string; preview_url: boolean } };
    expect(q).toMatchObject({ to: DIGITS, type: 'text' });
    expect(q.text).toEqual({ preview_url: false, body: `The pay band is shared in the next call.${SIGNED}` });
  });

  it('3b. Meta delivered then read: the panel shows the staff message as read, from the hiring team, by Priya', async () => {
    const id = meta.ids.at(-1)!;
    for (const status of ['delivered', 'read']) {
      const raw = JSON.stringify(metaStatusBody(PHONE_ID, [{ id, status, timestamp: String(Math.floor(now.getTime() / 1000)), recipient_id: DIGITS }]));
      const r = await request(hook()).post('/wa/webhook').set('content-type', 'application/json').set('x-hub-signature-256', signMetaWebhook(raw, SECRET)).send(raw);
      expect(r.status).toBe(200);
    }
    const conv = await request(priya()).get(`/api/whatsapp/conversations/${thread}`);
    const staffMsgs = (conv.body.messages as { from: string; text: string; status: string; by?: string | null; failure_code?: string | null }[])
      .filter((m) => m.from === 'staff');
    expect(staffMsgs).toEqual([expect.objectContaining({
      from: 'staff', kind: 'text', status: 'read', by: 'Priya', failure_code: null,
      text: `The pay band is shared in the next call.${SIGNED}`,
    })]);
    // The bot's own messages carry no staff fields.
    const bot = (conv.body.messages as Record<string, unknown>[]).find((m) => m.from === 'christy')!;
    expect('by' in bot).toBe(false);
  });

  it('4. the candidate writes again within 24 hours: the model is NOT asked; the chat needs the team', async () => {
    now = T(10);
    const asked = seen.length;
    await say('ok, and the office location?');
    now = T(11);
    const c = await chat();
    expect(c.claimed).toBe(0);
    expect(seen).toHaveLength(asked);
    const t = await one(`select needs_team, chat_pending_at from screening_v2.whatsapp_threads where id = $1`, [thread]);
    expect(t).toEqual({ needs_team: true, chat_pending_at: null });
    // No fallback or limit reply was queued either.
    expect((await one(`select count(*)::int as n from screening_v2.whatsapp_messages where thread_id = $1 and reply_code like 'fallback%'`, [thread])).n).toBe(0);
  });

  it('5. hand back: the next message is answered by the model, and the TA\'s words are in what it reads', async () => {
    now = T(12);
    const hb = await request(priya()).post(`/api/whatsapp/conversations/${thread}/handback`).send({});
    expect(hb.body).toEqual({ status: 'ok', changed: true });
    expect((await request(priya()).get(`/api/whatsapp/conversations/${thread}/reply-state`)).body.bot_quiet).toBe(false);
    now = T(13);
    await say('thanks!');
    now = T(14);
    const c = await chat();
    expect(c.claimed).toBe(1);
    const input = seen.at(-1)!;
    expect(input.chat.at(-1)).toEqual({ from: 'candidate', text: 'thanks!' });
    // F7: the TA's words are the team's, never Christy's own.
    expect(input.chat).toContainEqual({ from: 'team', text: `The pay band is shared in the next call.${SIGNED}` });
    expect(input.chat.some((m) => m.from === 'christy' && m.text.includes('pay band'))).toBe(false);
  });

  it('5b. Meta answers 131047 for a staff reply: failed, and the panel carries the code', async () => {
    now = T(15);
    await tick(); // the model's answer from step 5 goes first
    const r = await replyAs(priya(), thread, 'One more detail for you.', key(10), await newestAt(thread));
    expect(r.status).toBe(200);
    meta.failNext(400, 131047);
    now = T(16);
    const t = await tick();
    expect(t.failed).toBe(1);
    const conv = await request(priya()).get(`/api/whatsapp/conversations/${thread}`);
    const last = (conv.body.messages as { from: string; status: string; failure_code?: string | null; text: string }[])
      .filter((m) => m.from === 'staff').at(-1)!;
    expect(last).toMatchObject({ status: 'failed', failure_code: 'meta_131047', text: `One more detail for you.${SIGNED}` });
    // Hand back again so the later steps start from a bot that answers.
    await request(priya()).post(`/api/whatsapp/conversations/${thread}/handback`).send({});
  });

  it('6. 25 hours after the last message the window is closed; after STOP the reply is refused opted_out', async () => {
    now = T(13 + 25 * 60);
    const st = await request(priya()).get(`/api/whatsapp/conversations/${thread}/reply-state`);
    expect(st.body).toMatchObject({ can_reply: false, code: 'window_closed' });
    const before = await staffRows(thread);
    const r = await replyAs(priya(), thread, 'Are you still there?', key(5), await newestAt(thread));
    expect([r.status, r.body]).toEqual([409, { error: 'refused', code: 'window_closed' }]);
    now = T(13 + 25 * 60 + 1);
    await say('STOP');
    const r2 = await replyAs(priya(), thread, 'Sorry to hear that.', key(6), await newestAt(thread));
    expect([r2.status, r2.body]).toEqual([409, { error: 'refused', code: 'opted_out' }]);
    expect(await staffRows(thread)).toBe(before);
  });

  it('7. Lexy: the same quiet after a TA reply, and hand back', async () => {
    now = T(2000);
    // Lexy's chat runs only while a Lexy switch is on (0222).
    const admin = staffApp(ARJUN, 'admin');
    const ov = await request(admin).get('/api/whatsapp/overview');
    expect((await request(admin).post('/api/whatsapp/switches').send({ switch: 'lexy_manual', on: true, expected_version: ov.body.switches.version })).body.status).toBe('ok');
    await say('When can I book the interview?', LEXY_DIGITS);
    const seenUntil = await newestAt(lexyThread);
    const r = await replyAs(priya(), lexyThread, 'You can book any weekday slot.', key(7), seenUntil);
    expect(r.body).toMatchObject({ status: 'ok', duplicate: false });
    const inv = await one(`select chat_pending_at from screening_v2.whatsapp_lexy_invites where thread_id = $1`, [lexyThread]);
    expect(inv.chat_pending_at).toBeNull();
    now = T(2001);
    await say('what is the interview duration?', LEXY_DIGITS);
    now = T(2002);
    expect((await lexyChat()).claimed).toBe(0);
    expect(lexySeen).toHaveLength(0);
    expect((await one(`select needs_team from screening_v2.whatsapp_threads where id = $1`, [lexyThread])).needs_team).toBe(true);
    await request(priya()).post(`/api/whatsapp/conversations/${lexyThread}/handback`).send({});
    now = T(2003);
    await say('is it online or in person?', LEXY_DIGITS);
    now = T(2004);
    expect((await lexyChat()).claimed).toBe(1);
    expect(JSON.stringify(lexySeen.at(-1)!.chat)).toContain('You can book any weekday slot.');
  });

  it('8. switch off: the reply is refused, every quiet ends at once', async () => {
    now = T(2005);
    await say('one more question', LEXY_DIGITS);
    expect((await replyAs(priya(), lexyThread, 'Answering again', key(8), await newestAt(lexyThread))).status).toBe(200);
    expect(Number((await one(`select count(*)::int as n from screening_v2.whatsapp_threads where staff_quiet_until is not null`)).n)).toBe(1);
    const admin = staffApp(ARJUN, 'admin');
    const v = (await request(admin).get('/api/whatsapp/staff-reply/settings')).body.version;
    expect((await request(admin).post('/api/whatsapp/staff-reply/switch').send({ on: false, expected_version: v })).body.status).toBe('ok');
    expect(Number((await one(`select count(*)::int as n from screening_v2.whatsapp_threads where staff_quiet_until is not null`)).n)).toBe(0);
    now = T(2006);
    const r = await replyAs(priya(), lexyThread, 'And again', key(9), await newestAt(lexyThread));
    expect([r.status, r.body]).toEqual([403, { error: 'refused', code: 'off' }]);
  });

  it('no number, name, email or Meta id in any stored row but the words; none in any log line', async () => {
    const tables = (await all(`select table_name from information_schema.tables where table_schema = 'screening_v2'
                                 and table_name like 'whatsapp%' and table_name not in ('whatsapp_chat_messages', 'whatsapp_answers')`))
      .map((r) => String(r.table_name));
    expect(tables).toEqual(expect.arrayContaining(['whatsapp_threads', 'whatsapp_messages', 'whatsapp_staff_events', 'whatsapp_control_events']));
    for (const t of tables) {
      const rows = String((await one(`select coalesce(jsonb_agg(to_jsonb(x)), '[]')::text as j from screening_v2.${t} x`)).j);
      for (const secret of [DIGITS, LEXY_DIGITS, '97654', 'wamid', NAME_PART, 'Priya', 'example.test', 'pay band', 'weekday']) {
        expect(rows, `${t} holds ${secret}`).not.toContain(secret);
      }
    }
    // The TA's words are kept only in the chat table, signed with the first name only.
    const words = await all(`select body from screening_v2.whatsapp_chat_messages where body like '%hiring team'`);
    expect(words.length).toBeGreaterThanOrEqual(3);
    for (const w of words) expect(String(w.body)).not.toMatch(/sharma|@/i);
    const text = logs.join('\n');
    for (const secret of [DIGITS, LEXY_DIGITS, '97654', NAME_PART, 'Meera', 'Priya', 'example.test', 'pay band', 'weekday', thread, lexyThread, PRIYA]) {
      expect(text, secret).not.toContain(secret);
    }
    expect(logs.some((l) => l.includes('"whatsapp_staff_reply"'))).toBe(true);
  });
});
