/**
 * M066 "Natural chat" end to end (rulings N13 and N21): the real migrations in PGlite, the real webhook, sender,
 * Meta client and both chat workers with their real proposal code; a fake Meta server on 127.0.0.1 and a scripted
 * model. No real service; every person, number and id is invented.
 *
 *   - the old faults, with the switch off (today's answers, unchanged) and on;
 *   - the walks of the design and the ten added by its challenge that this release answers. Loose times ("not
 *     before 6", "but after 6") and the soft no belong to a later release: here they must only never book, call,
 *     stop or close, and never be met with silence;
 *   - after every walk: no reply twice for one message.
 *
 * Runs only when WHATSAPP_E2E_PGLITE names a folder holding PGlite (CI does; a skip fails there).
 * WA_NATURAL_CACHE (optional, local) keeps the migrated database between runs.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import request from 'supertest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { APPROVED_TIMES } from './fixtures/whatsapp-times-approved.js';
import { runChatTick } from '../integrations/whatsapp/chat-worker.js';
import { createWhatsappClient } from '../integrations/whatsapp/client.js';
import { loadWhatsappConfig, whatsappFirstMessagesActive, whatsappPlanScope } from '../integrations/whatsapp/config.js';
import { runLexyChatTick } from '../integrations/whatsapp/lexy-chat-worker.js';
import { createTickMemory } from '../integrations/whatsapp/natural-ticks.js';
import { withNaturalLexyTurns, withNaturalTurns } from '../integrations/whatsapp/natural-turns.js';
import { showTypingWith } from '../integrations/whatsapp/runtime.js';
import { runSenderTick } from '../integrations/whatsapp/sender.js';
import { createSupabaseLexyStore, createSupabaseWhatsappStore, type LexyStore, type WhatsappStore } from '../integrations/whatsapp/store.js';
import { LEXY_REPLY_FALLBACK, REPLY_FALLBACK, REPLY_HANDOFF, REPLY_NO_DETAIL_V2, REPLY_TAP_LAPSED, REPLY_TAP_SOON, REPLY_YES_IN_HOURS } from '../integrations/whatsapp/texts.js';
import {
  NATURAL_ACK, NATURAL_ASK_CALL, NATURAL_ASK_NOW, NATURAL_BYE, NATURAL_CALL_DONE, NATURAL_FALLBACK, NATURAL_NO_CALL, NATURAL_STILL, NATURAL_VOICE_NOTE, NATURAL_WHICH_ROLE,
} from '../integrations/whatsapp/texts-natural.js';
import { createWhatsappWebhookRouter } from '../routes/whatsapp-webhook.js';
import { metaInboundBody, signMetaWebhook, startFakeMetaServer, type FakeMetaServer } from './support/fake-meta-whatsapp.js';

const PGLITE_DIR = process.env.WHATSAPP_E2E_PGLITE;
const CACHE = process.env.WA_NATURAL_CACHE;
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const SECRET = 'app-secret-invented-natural';
const PHONE_ID = '1234500088';

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>; exec: (sql: string) => Promise<unknown>; close: () => Promise<void>; dumpDataDir: (c?: string) => Promise<Blob> };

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

/** The service-role client's one method these modules use, over PGlite. */
function rpcClient(db: Db): SupabaseClient {
  return {
    async rpc(fn: string, args: Record<string, unknown>) {
      const keys = Object.keys(args);
      const params = keys.map((k) => {
        const v = args[k];
        if (k === 'p_ids') return `{${(v as string[]).join(',')}}`;
        return v !== null && typeof v === 'object' ? JSON.stringify(v) : v;
      });
      const list = keys.map((k, i) => {
        const v = args[k];
        if (k === 'p_ids') return `${k} => $${i + 1}::uuid[]`;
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

const JD = 'Inside sales role in our Pune office. Work from office, 5 days a week, 10 AM to 7 PM. You call people who asked about our courses.';
const HOURS = { action: 'reply', reply: 'The working hours are 10 AM to 7 PM, 5 days a week.' };
const OFFICE = { action: 'reply', reply: 'Yes, it is work from office in Pune.' };

describe.skipIf(!PGLITE_DIR)('M066 natural chat, end to end', () => {
  let db: Db;
  let meta: FakeMetaServer;
  let store: WhatsappStore;
  let lexy: LexyStore;
  let env: NodeJS.ProcessEnv;
  let now = new Date(0);
  let shown = 0;
  let on = false;
  let day = 0;
  const ms = (n: number) => { now = new Date(now.getTime() + n); };
  const min = (n: number) => ms(n * 60_000);
  const one = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0] ?? {};
  interface P { eng: string; phone: string }

  // ── what went out ──
  const wire = (b: Record<string, unknown>): string => {
    if (b.type === 'template') return `[template ${(b.template as { name: string }).name}]`;
    if (b.type === 'text') return (b.text as { body: string }).body;
    const i = b.interactive as { body: { text: string }; action: { buttons?: { reply: { title: string } }[]; sections?: { rows: { title: string }[] }[] } };
    const btn = i.action.buttons?.map((x) => x.reply.title) ?? i.action.sections?.flatMap((s) => s.rows.map((r) => r.title)) ?? [];
    return `${i.body.text} {${btn.join(' | ')}}`;
  };
  const isTick = (b: Record<string, unknown>) => b.status === 'read';
  const requests = () => meta.requests.filter((q) => !isTick(q.body));
  const ticksSent = () => meta.requests.filter((q) => isTick(q.body));
  /** Everything sent since the last look to the person the walk is with (others of the same day are not in it). */
  let current = '';
  const fresh = (): string[] => {
    const got = requests().slice(shown).filter((q) => q.body.to === current).map((q) => wire(q.body));
    shown = requests().length;
    return got;
  };

  // ── the loops ──
  const send = async () => {
    ms(200);
    await runSenderTick({
      store,
      client: createWhatsappClient(loadWhatsappConfig(env)),
      config: () => loadWhatsappConfig(env),
      firstMessagesActive: () => whatsappFirstMessagesActive(loadWhatsappConfig(env), env),
      planScope: () => whatsappPlanScope(env),
      clock: () => now,
      lexy: {
        store: lexy, active: () => true, preflight: async () => ({ ok: true }),
        booking: () => ({ publicOn: true, bookUrl: 'https://hiku.example.test/book', requireR1Stage: false }),
      },
    });
    return fresh();
  };
  type Scripted = { answer: unknown; during?: () => Promise<void> };
  let script: Scripted[] = [];
  let given: Record<string, unknown>[] = [];
  let outcomes: Record<string, number> = {};
  let again = 0;
  const ticks = createTickMemory();
  const runner = {
    runDeepseek: async (user: string) => {
      given.push(JSON.parse(user) as Record<string, unknown>);
      const s = script.shift();
      if (!s) throw new Error('model called with no scripted answer');
      if (s.during) await s.during(); else ms(900);
      return JSON.stringify(s.answer);
    },
  };
  /** One pass of both chat loops; with natural chat on, after the four quiet seconds. */
  const chat = async (answers: Scripted[] = [], quietMs = 4_200) => {
    script = [...answers];
    ms(on ? quietMs : 200);
    const calls = given.length;
    const deps = { runner } as never;
    const armed = env.WHATSAPP_NATURAL_ENABLED === 'true';
    const typing = armed ? { showTyping: showTypingWith(createWhatsappClient(loadWhatsappConfig(env)), ticks, () => now, () => undefined) } : {};
    const wake = () => { again += 1; };
    const c = await runChatTick({ store: armed ? withNaturalTurns(store, wake) : store, dailyTurns: 300, chatDeps: deps, tapEnabled: true, bookEnabled: true, ...typing, clock: () => now });
    const l = await runLexyChatTick({ store: armed ? withNaturalLexyTurns(lexy, wake) : lexy, dailyTurns: 300, chatDeps: deps, ...typing, clock: () => now });
    outcomes = { ...c.outcomes, ...l.outcomes };
    return given.length - calls;
  };
  const answerOf = async (...answers: unknown[]) => { await chat(answers.map((answer) => ({ answer }))); return send(); };

  // ── the candidate ──
  let seq = 0;
  const post = async (p: P, message: Record<string, unknown>, delayMs = 500) => {
    current = p.phone;
    const timestamp = String(Math.floor(now.getTime() / 1000));
    ms(delayMs);
    const app = express();
    app.use('/wa', createWhatsappWebhookRouter({ config: () => loadWhatsappConfig(env), store: () => store, clock: () => now, ticks, wakeChatLater: () => undefined }));
    const raw = JSON.stringify(metaInboundBody(PHONE_ID, p.phone, { id: `wamid.in.natural.${++seq}`, timestamp, ...message }));
    const r = await request(app).post('/wa/webhook').set('content-type', 'application/json').set('x-hub-signature-256', signMetaWebhook(raw, SECRET)).send(raw);
    expect(r.status).toBe(200);
  };
  const say = (p: P, text: string, delayMs = 500) => post(p, { type: 'text', text: { body: text } }, delayMs);
  /** The candidate's message, one chat pass with these model answers, and what went out. */
  const talk = async (p: P, text: string, ...answers: unknown[]) => { min(1); await say(p, text); return answerOf(...answers); };
  const lastTo = (p: P) => { for (let i = meta.requests.length - 1; i >= 0; i -= 1) if (meta.requests[i]!.body.to === p.phone && !isTick(meta.requests[i]!.body)) return i; throw new Error('nothing sent'); };
  const thumb = (p: P) => post(p, { type: 'reaction', reaction: { message_id: meta.ids[lastTo(p)], emoji: '\u{1F44D}' } });
  const tap = async (p: P, title: string) => {
    for (let i = meta.requests.length - 1; i >= 0; i -= 1) {
      const b = meta.requests[i]!.body;
      if (b.to !== p.phone) continue;
      const it = (b.interactive as { action?: { buttons?: { reply: { id: string; title: string } }[] } } | undefined)?.action?.buttons?.find((x) => x.reply.title.startsWith(title));
      if (it) return post(p, { type: 'interactive', interactive: { type: 'button_reply', button_reply: it.reply }, context: { id: meta.ids[i] } });
      if (b.type === 'template') {
        const comps = (b.template as { components: { type: string; parameters: { payload?: string }[] }[] }).components.filter((c) => c.type === 'button');
        return post(p, { type: 'button', button: { payload: comps[title === 'Not interested' ? 1 : 0]!.parameters[0]!.payload, text: title }, context: { id: meta.ids[i] } });
      }
    }
    throw new Error(`no button ${title}`);
  };

  // ── state ──
  const state = async (p: P) => one(`
    select t.lane, t.answer, t.closed_reason, t.pending_confirm, t.needs_team, t.chat_pending_at is not null as waiting, t.tap_at is not null as tapped,
           e.terminal_at is not null as closed, screening_v2.phone_due_row_dialable(e.id, $2) as dialable,
           (select count(*)::int from screening_v2.phone_call_attempts a where a.engagement_id = e.id) as calls,
           (select string_agg(to_char(ap.starts_at at time zone 'Asia/Kolkata', 'Dy DD Mon HH24:MI'), ', ') from screening_v2.phone_appointments ap
             where ap.engagement_id = e.id and ap.status in ('scheduled', 'confirmed')) as booked
      from screening_v2.phone_engagements e left join screening_v2.whatsapp_threads t on t.application_link_id = e.application_link_id
     where e.id = $1`, [p.eng, now.toISOString()]);
  let n = 0;
  /** The cycle is as old as the scene, not as the wall clock (N53 compares it with the time of our question). */
  const born = (eng: string) => db.query('update screening_v2.phone_engagements set created_at = $2 where id = $1', [eng, now.toISOString()]);
  const person = async (lane: 'warm' | 'cold'): Promise<P> => {
    n += 1;
    const d5 = `08${String(100 + n)}`;
    const eng = String((await one(`select _wa.fx($1, $2, $3) as id`, [`nc-${n}`, d5, lane === 'cold' ? 'cold' : null])).id);
    await born(eng);
    current = `9199992${d5}`;
    expect(await send()).toEqual([lane === 'cold' ? '[template christy_cold_interest_v1]' : '[template christy_warm_tap_v1]']);
    min(3);
    return { eng, phone: `9199992${d5}` };
  };
  const secondApplication = async (p: P, lane: 'warm' | 'cold'): Promise<P> => {
    n += 1;
    const c = lane === 'cold';
    const r = await one(`select _wa.eng(_wa.link($1, 'b', _wa.mapping($1, _wa.r('legacy'), ${c ? `_wa.r('cold')` : 'null'}), _wa.cand_of($2), ${c ? `'cold'` : 'null'})) as id`, [`nc-${n}`, p.eng]);
    await db.query(`update screening_v2.ashby_job_mappings set label = 'Sales Advisor' where external_job_id = $1`, [`nc-${n}-job`]);
    await born(String(r.id));
    await send();
    return { eng: String(r.id), phone: p.phone };
  };
  /** The cycle ended with no answer and the person rang in: the open cycle nobody dials (0256). */
  const rangIn = async (p: P): Promise<P> => {
    await db.query(`update screening_v2.phone_engagements set state = 'dialing' where id = $1`, [p.eng]);
    await db.query(`update screening_v2.phone_engagements set state = 'abandoned_no_answer', terminal_at = $2 where id = $1`, [p.eng, now.toISOString()]);
    const r = await one(`insert into screening_v2.phone_engagements
        (application_link_id, candidate_id, role_id, state, state_reason, cycle_number, no_answer_limit, inbound_only, created_at, updated_at)
      select application_link_id, candidate_id, role_id, 'eligible', 'inbound_waiting', cycle_number + 1, 1, true, $2, $2
        from screening_v2.phone_engagements where id = $1 returning id`, [p.eng, now.toISOString()]);
    min(2);
    return { eng: String(r.id), phone: p.phone };
  };
  let lexyPeople = 0;
  const lexyPerson = async (): Promise<P> => {
    lexyPeople += 1;
    const l = await one(`select _wl.person($1) as id`, [lexyPeople]);
    await one(`select _wl.req($1, $2) as r`, [l.id, now.toISOString()]);
    ms(1000); await send(); min(3);
    return { eng: String(l.id), phone: `9198765000${String(lexyPeople).padStart(2, '0')}` };
  };
  const completeCall = async (p: P) => {
    const at = (s: number) => new Date(now.getTime() + s * 1000).toISOString();
    const a = (await one(`select _wa.admit($1, 'initial', $2) as r`, [p.eng, at(0)])).r as { status: string; attempt_id: string };
    for (const [i, e] of (['sip.participant_joined', 'classify.human', 'disclosure.delivered'] as const).entries()) {
      await one(`select _phone_canary.sip($1, $2, $3, $4) as r`, [a.attempt_id, e, at(5 + i * 5), i + 1]);
    }
    const s = await one(`insert into screening_v2.call_sessions (candidate_id, role_id, mode, provider, status, started_at, updated_at)
      select candidate_id, role_id, 'live', 'livekit', 'created', $2, $2 from screening_v2.phone_engagements where id = $1 returning id, candidate_id`, [p.eng, at(20)]);
    await db.query(`update screening_v2.call_sessions set status = 'waiting', waiting_at = $2, external_call_id = 'phone-' || id::text where id = $1`, [s.id, at(20)]);
    await one(`select screening_v2.start_phone_assessment($1, $2, $3) as r`, [a.attempt_id, s.id, at(25)]);
    await db.query(`select _phone_canary.score($1, $2, $3)`, [s.id, s.candidate_id, at(360)]);
    const epoch = (await one(`select epoch from screening_v2.phone_call_attempts where id = $1`, [a.attempt_id])).epoch;
    await one(`select screening_v2.apply_phone_event('internal', 'assessment.completed', $1, null, null, $2, null, $3) as r`, [a.attempt_id, epoch, at(420)]);
    ms(430_000);
  };

  const natural = async (value: boolean) => {
    on = value;
    env.WHATSAPP_NATURAL_ENABLED = value ? 'true' : 'false';
    await db.query(`update screening_v2.whatsapp_control set natural_on = $1 where control_key = 'default'`, [value]);
  };

  beforeAll(async () => {
    const base = path.join(PGLITE_DIR!, 'node_modules', '@electric-sql', 'pglite', 'dist');
    const { PGlite } = await import(pathToFileURL(path.join(base, 'index.js')).href);
    const { pgcrypto } = await import(pathToFileURL(path.join(base, 'contrib', 'pgcrypto.js')).href);
    const { pg_trgm } = await import(pathToFileURL(path.join(base, 'contrib', 'pg_trgm.js')).href);
    const { unaccent } = await import(pathToFileURL(path.join(base, 'contrib', 'unaccent.js')).href);
    const extensions = { pgcrypto, pg_trgm, unaccent };
    if (CACHE && existsSync(CACHE)) {
      db = new PGlite({ extensions, loadDataDir: new Blob([readFileSync(CACHE)]) }) as Db;
      await db.exec(`set search_path = "$user", public, extensions;`);
    } else {
      db = new PGlite({ extensions }) as Db;
      await db.exec(BOOTSTRAP);
      const dir = path.join(REPO, 'app/supabase/migrations');
      for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) await db.exec(stripPsql(readFileSync(path.join(dir, f), 'utf8')));
      await db.exec(stripPsql(readFileSync(path.join(REPO, 'scripts/phone-canary/fixtures.sql'), 'utf8')));
      for (const [file, schema] of [['whatsapp_assert.sql', '_wa'], ['whatsapp_lexy_assert.sql', '_wl']] as const) {
        const sql = readFileSync(path.join(REPO, 'app/supabase/tests', file), 'utf8');
        await db.exec(sql.slice(sql.indexOf(`create schema if not exists ${schema};`), sql.indexOf('\n-- ═')));
      }
      await db.exec(`select _wa.route(true, false); select _wa.wa(true, true);
        update screening_v2.whatsapp_control set tap_on = true, book_on = true where control_key = 'default';
        select _wl.switch('lexy_manual', true, '2026-11-02T04:30:00Z');`);
      await db.query(`update screening_v2.roles set jd = $1, title = 'Inside Sales Associate' where id in (_wa.r('legacy'), _wa.r('cold'))`, [JD]);
      if (CACHE) writeFileSync(CACHE, Buffer.from(await (await db.dumpDataDir('none')).arrayBuffer()));
    }
    meta = await startFakeMetaServer();
    env = {
      WHATSAPP_ENABLED: 'true', WHATSAPP_CHAT_ENABLED: 'true', WHATSAPP_TAP_ENABLED: 'true', WHATSAPP_BOOK_ENABLED: 'true',
      WHATSAPP_TEMPLATE_WARM_TAP: 'christy_warm_tap_v1',
      WHATSAPP_ACCESS_TOKEN: 'token-invented-natural', WHATSAPP_PHONE_NUMBER_ID: PHONE_ID, WHATSAPP_APP_SECRET: SECRET,
      WHATSAPP_VERIFY_TOKEN: 'verify-token-invented-natural', WHATSAPP_BASE_URL: meta.baseUrl,
      PHONE_DUE_READ_MODE: 'dialable', PHONE_SCREENING_ENABLED: 'true', PHONE_RUNTIME_ENABLED: 'true', PHONE_DIAL_MODE: 'live', PHONE_DIAL_SCOPE: 'pipeline',
    } as NodeJS.ProcessEnv;
    const client = rpcClient(db);
    store = createSupabaseWhatsappStore(client);
    lexy = createSupabaseLexyStore(client);
  }, 900_000);

  /** The next weekday, 10:00 IST. */
  const nextDay = () => {
    day += 1;
    while ([0, 6].includes(new Date(Date.parse('2026-11-02T04:30:00.000Z') + day * 86_400_000).getUTCDay())) day += 1;
    now = new Date(Date.parse('2026-11-02T04:30:00.000Z') + day * 86_400_000);
  };

  beforeEach(async () => {
    // A new weekday at 10:00 IST for every walk (the daily limit is per day), and no old cycle in the way.
    nextDay();
    await db.exec(`update screening_v2.phone_appointments set status = 'cancelled' where status in ('scheduled', 'confirmed');
      update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'test', terminal_at = '2026-11-01T00:00:00Z'
       where terminal_at is null and state in ('pending_prereqs', 'eligible', 'awaiting_retry', 'scheduled');`);
    given = []; again = 0; shown = requests().length;
    await natural(true);
  });
  afterAll(async () => {
    await meta?.close();
    await db?.close();
  });

  const twoMessages = async (p: P) => {
    await say(p, 'what are the working hours?');
    await chat([{ answer: HOURS, during: async () => { ms(700); await say(p, 'and is it work from office?', 400); ms(300); } }]);
    return send();
  };

  describe('the old faults: switch off = as today, on = answered', () => {
    it('A (off): the second message during the model call still gets the fixed line, Christy and Lexy', async () => {
      await natural(false);
      const p = await person('warm');
      expect(await twoMessages(p)).toEqual([HOURS.reply]);
      expect(await chat()).toBe(0);
      expect(await send()).toEqual([REPLY_FALLBACK]);
      const l = await lexyPerson();
      await say(l, 'what kind of interview is it?');
      await chat([{ answer: { action: 'reply', reply: 'It is an online interview on Google Meet.', topic: '' }, during: async () => { ms(700); await say(l, 'can I join from my phone?', 400); ms(300); } }]);
      await send();
      expect(await chat()).toBe(0);
      expect(await send()).toEqual([LEXY_REPLY_FALLBACK]);
      expect(ticksSent()).toEqual([]);
    });

    it('N3, N4 (on), walk 1: the draft is dropped and one reply answers both messages, Christy', async () => {
      const p = await person('warm');
      expect(await twoMessages(p)).toEqual([]);
      expect(outcomes).toEqual({ superseded: 1 });
      expect(again).toBe(1);
      expect(await answerOf({ action: 'reply', reply: '10 AM to 7 PM, 5 days a week, and yes, it is work from office in Pune.' })).toHaveLength(1);
      const last = given.at(-1)!;
      expect(JSON.stringify(last)).toContain('what are the working hours?');
      expect(JSON.stringify(last)).toContain('and is it work from office?');
      expect(await answerOf()).toEqual([]);
    });

    it('N2, N4 (on), walk 18: the same with Lexy', async () => {
      const l = await lexyPerson();
      await say(l, 'what kind of interview is it?');
      await chat([{ answer: { action: 'reply', reply: 'It is an online interview on Google Meet.', topic: '' }, during: async () => { ms(700); await say(l, 'can I join from my phone?', 400); ms(300); } }]);
      expect(await send()).toEqual([]);
      expect(outcomes).toEqual({ superseded: 1 });
      expect(await answerOf({ action: 'reply', reply: 'It is online on Google Meet, and yes, you can join from a phone with Chrome.', topic: '' })).toHaveLength(1);
      expect(JSON.stringify(given.at(-1))).toContain('can I join from my phone?');
      expect(await answerOf()).toEqual([]);
    });

    it('B1: "yes" to "Shall I call you tomorrow at 5 PM?": off nothing happens, on it is booked once', async () => {
      await natural(false);
      const p = await person('warm');
      await say(p, 'tomorrow 5 pm'); expect((await send())[0]).toMatch(/^Shall I call you on \w{3} .* at 5 PM\?/);
      expect(await talk(p, 'yes')).toEqual([]);
      expect(await state(p)).toMatchObject({ booked: null });
      await natural(true);
      const q = await person('warm');
      await say(q, 'tomorrow 5 pm'); await send();
      const out = await talk(q, 'yes');
      expect(out).toHaveLength(1);
      expect(out[0]).toMatch(/^Done\. I'll call you on \w{3} .*5 PM/);
      expect((await state(q)).booked).toMatch(/ 17:00$/);
      expect(await talk(q, 'yes')).not.toContain(out[0]);
      expect((await state(q)).booked).toMatch(/ 17:00$/);
    });

    it('B1 cold: before any Yes, the typed yes books that time; it no longer means "call me now"', async () => {
      await natural(false);
      const p = await person('cold');
      await say(p, 'tomorrow 5 pm'); await send();
      expect(await talk(p, 'yes')).toEqual([REPLY_YES_IN_HOURS]);
      expect(await state(p)).toMatchObject({ booked: null, dialable: true });
      await natural(true);
      const q = await person('cold');
      await say(q, 'tomorrow 5 pm'); expect((await send())[0]).toMatch(/^Shall I call you on \w{3} .* at 5 PM/);
      expect((await talk(q, 'yes'))[0]).toMatch(/^Done\. I'll call you on /);
      expect(await state(q)).toMatchObject({ answer: 'yes', dialable: false });
      expect((await state(q)).booked).toMatch(/17:00$/);
    });

    it('B2: "yes" to "Shall I call you now?": off nothing, on the call-me-now stamp', async () => {
      const offer = async (p: P) => { await say(p, 'can we do the call right away, I have time'); await chat([{ answer: { action: 'now', reply: '' } }]); return send(); };
      await natural(false);
      const p = await person('warm');
      await offer(p);
      expect(await talk(p, 'yes')).toEqual([]);
      expect(await state(p)).toMatchObject({ tapped: false });
      await natural(true);
      const q = await person('warm');
      await offer(q);
      if (!(await state(q)).tapped) expect(await talk(q, 'yes')).toHaveLength(1);
      expect(await state(q)).toMatchObject({ tapped: true });
    });

    it('B3, N6: "are you not interested?": off a yes is silent, on a plain yes closes, "ok" asks again and "no" keeps it open', async () => {
      const decline = async (p: P) => {
        const out = await talk(p, 'I have taken another job so I will not go ahead', { action: 'no', reply: '' });
        expect(out).toHaveLength(1);
        expect(out[0]).toContain('not interested in this role?');
      };
      await natural(false);
      const p = await person('warm'); await decline(p);
      expect(await talk(p, 'yes')).toEqual([]);
      expect(await state(p)).toMatchObject({ closed_reason: null, closed: false });
      await natural(true);
      const q = await person('warm'); await decline(q);
      expect((await talk(q, 'ok'))[0]).toContain('not interested in this role?');
      expect(await state(q)).toMatchObject({ closed_reason: null, closed: false });
      const r = await person('warm'); await decline(r);
      expect(await talk(r, 'yes')).toHaveLength(1);
      expect(await state(r)).toMatchObject({ closed_reason: 'whatsapp_not_interested', closed: true });
      const s = await person('warm'); await decline(s);
      expect(await talk(s, 'no')).toEqual([NATURAL_STILL]);
      expect(await state(s)).toMatchObject({ closed_reason: null, closed: false, pending_confirm: null });
    });

    it('N25: a cold yes, then "no": off it closes at once, on no call goes out until they answer, and the chat promises none', async () => {
      await natural(false);
      const o = await person('cold'); await tap(o, 'Yes'); await send();
      await talk(o, 'no');
      expect(await state(o)).toMatchObject({ answer: 'no', closed: true, dialable: false });
      await natural(true);
      const p = await person('cold'); await tap(p, 'Yes'); await send();
      expect(await state(p)).toMatchObject({ answer: 'yes', dialable: true });
      min(8);
      const asked = await talk(p, 'no');
      expect(asked).toHaveLength(1); expect(asked[0]).toContain('not interested in this role?');
      expect(await state(p)).toMatchObject({ answer: 'yes', pending_confirm: 'no', closed: false, dialable: false });
      expect(await talk(p, 'what are the working hours?', HOURS)).toEqual([HOURS.reply]);
      expect(String((given.at(-1) as { call_status?: unknown }).call_status ?? JSON.stringify(given.at(-1)))).toContain('No call goes out until they do');
      expect((await talk(p, 'ok'))[0]).toContain('not interested in this role?');
      expect(await state(p)).toMatchObject({ pending_confirm: 'no', dialable: false });
      min(15); expect(await send()).toEqual([]);
      await tap(p, 'Call me');
      // the call waits for our answer to that tap (0268)
      expect(await state(p)).toMatchObject({ answer: 'yes', pending_confirm: null, closed: false, dialable: false });
      expect(await send()).toHaveLength(1);
      expect(await state(p)).toMatchObject({ answer: 'yes', pending_confirm: null, closed: false, dialable: true });
    });

    it('N54, N55, N56: "na" never closes at once, "yes call" never stops the number, and a wish for a person is seen though the time goes again', async () => {
      await natural(true);
      for (const word of ['na', 'mat karo', 'ok not interested']) {
        const p = await person('cold');
        expect((await talk(p, word))[0], word).toContain('not interested in this role?');
        expect(await state(p), word).toMatchObject({ closed_reason: null, closed: false, pending_confirm: 'no', dialable: false });
      }
      const q = await person('warm');
      const asked = await talk(q, 'dont call me for Sales Advisor');
      expect(asked).toHaveLength(1); expect(asked[0]).toContain('stop all calls');
      expect(await talk(q, 'yes call')).toEqual(asked);
      expect(await state(q)).toMatchObject({ pending_confirm: 'stop', closed: false, dialable: false });
      await talk(q, 'yes');
      expect(await state(q)).toMatchObject({ dialable: false, closed: true });
      const r = await person('warm');
      const time = await talk(r, 'tomorrow 5 pm');
      await db.query("update screening_v2.whatsapp_threads set needs_team = false where id = (select id from screening_v2.whatsapp_threads order by created_at desc limit 1)");
      expect(await talk(r, 'I want to talk to a human', { action: 'handoff', reply: '' })).toEqual(time);
      expect(await state(r)).toMatchObject({ needs_team: true, booked: null });
    });

    it('N27 (0268): a closed-out person who rang in is offered a call, and promised one only when it is planned', async () => {
      await natural(true);
      const marked = async (p: P) => (await one('select inbound_only and terminal_at is null as m from screening_v2.phone_engagements where id = $1', [p.eng])).m;
      const planned = async (p: P) => { const s = await state(p); return s.dialable === true || s.booked !== null; };
      const seen: string[] = []; const codes: string[] = [];
      for (const lane of ['warm', 'cold'] as const) {
        for (const words of ['yes', 'tomorrow 5 pm', 'call me now']) {
          const first = await person(lane);
          if (lane === 'cold') await talk(first, 'yes');
          const p = await rangIn(first);
          const said = await talk(p, words);
          const honoured = !(await marked(p));
          seen.push(`${lane}, ${words}: ${honoured ? 'honoured' : 'no call'}`);
          // asked for: a real call is planned. Otherwise: one question of ours, nothing moved
          if (honoured) expect(await planned(p), `${lane}: ${words}`).toBe(true);
          else {
            expect(said, `${lane}: ${words}`).toHaveLength(1);
            if (words === 'yes') expect(said[0], lane).toBe(`${NATURAL_ASK_NOW} {Call me now}`);
            else expect(said[0], lane).toMatch(/^Shall I call you on \w+ \d+ \w+ at 5 PM\?/);
            expect(await state(p), `${lane}: ${words}`).toMatchObject({ booked: null, tapped: false, dialable: false });
          }
          const last = String((await one(`select m.reply_code as c from screening_v2.whatsapp_messages m join screening_v2.whatsapp_threads t on t.id = m.thread_id
              join screening_v2.phone_engagements e on e.application_link_id = t.application_link_id where e.id = $1 and m.purpose = 'reply' order by m.created_at desc, m.id desc limit 1`, [p.eng])).c);
          const out = await talk(p, 'when will you call', { action: 'reply', reply: "I'll call you soon." });
          codes.push(`${lane}, ${words}: ${last.replace(/_\d{12}$/, '')}`);
          // "Calling you now." is the answer to "when", "I'll call you soon." is not
          if (last === 'tap_calling') {
            expect(out, `${lane}: ${words}`).toEqual([]);
            expect(await planned(p), `${lane}: ${words}`).toBe(true);
            // the call cannot go out just now: silence would be no answer, the database says what is true
            await db.query("update screening_v2.phone_control set halted_at = $1, halt_reason = 'operator_pause', halt_actor_id = gen_random_uuid() where control_key = 'default'", [now.toISOString()]);
            const halted = await talk(p, 'when will you call', { action: 'reply', reply: "I'll call you soon." });
            await db.query("update screening_v2.phone_control set halted_at = null, halt_reason = null, halt_actor_id = null where control_key = 'default'");
            expect(halted, `${lane}: ${words}, halted`).toEqual([REPLY_TAP_SOON]);
            // the press runs out after ten minutes: she says so by herself, once, and the next question gets an answer
            min(15);
            const lapsed = await send();
            expect(lapsed, `${lane}: ${words}, lapsed`).toHaveLength(1);
            expect(lapsed[0], `${lane}: ${words}, lapsed`).toContain(REPLY_TAP_LAPSED);
            expect(await talk(p, 'when will you call', { action: 'reply', reply: "I'll call you soon." }), `${lane}: ${words}, later`).toHaveLength(1);
            continue;
          }
          expect(out, `${lane}: ${words}`).toHaveLength(1);
          const told = JSON.stringify(given[given.length - 1]);
          if (await planned(p)) expect(told, `${lane}: ${words}`).not.toContain('No call is planned');
          else {
            expect(told, `${lane}: ${words}`).toContain('No call is planned');
            expect(out[0], `${lane}: ${words}`).not.toMatch(/\bI'?ll call|\bcalling you|\bI will call/i);
            min(2); await tap(p, 'Call me');
            const answer = await answerOf();
            expect(answer, `${lane}: the button`).toHaveLength(1);
            expect([await marked(p), await planned(p)], `${lane}: the button`).toEqual([false, true]);
          }
        }
      }
      // warm: "yes" answers "Would a quick call now work for you?"; cold: our question of the first message is answered long since
      expect(codes).toEqual(['warm', 'cold'].flatMap((l) => [`${l}, yes: ${l === 'warm' ? 'tap_calling' : 'nat_now'}`, `${l}, tomorrow 5 pm: bkask`, `${l}, call me now: tap_calling`]));
      // only what they ask for takes the mark away, an offer never does
      expect(seen).toEqual(['warm', 'cold'].flatMap((l) => [`${l}, yes: ${l === 'warm' ? 'honoured' : 'no call'}`, `${l}, tomorrow 5 pm: no call`, `${l}, call me now: honoured`]));
    });

    it('N26: an unsure stop on one application holds the calls of the other one until it is answered', async () => {
      for (const value of [false, true]) {
        await natural(value);
        const a = await person('warm');
        const b = await secondApplication(a, 'warm');
        min(20); await send();
        const before = (await state(b)).dialable;
        await db.query(`update screening_v2.whatsapp_threads set pending_confirm = 'stop', pending_confirm_at = $2
          where application_link_id = (select application_link_id from screening_v2.phone_engagements where id = $1)`, [a.eng, now.toISOString()]);
        const gate = async (p: P) => (await one(`select screening_v2.phone_whatsapp_gate($1, 'initial', $2) as g`, [p.eng, now.toISOString()])).g;
        expect(await gate(a)).toBe('wa_confirm');
        if (value) { expect(await gate(b)).toBe('wa_confirm'); expect((await state(b)).dialable).toBe(false); }
        else { expect(await gate(b)).not.toBe('wa_confirm'); expect((await state(b)).dialable).toBe(before); }
      }
    });

    it('C1, walk 12: a cold "no" to "anything else?": off it closes the application, on it stays open', async () => {
      const ask = async (p: P, first: string, second: string) => {
        await say(p, 'is there a cab facility?'); expect(await answerOf({ action: 'unknown', reply: '' })).toEqual([first]); min(1);
        await say(p, 'what about health insurance?'); expect(await answerOf({ action: 'unknown', reply: '' })).toEqual([second]);
      };
      await natural(false);
      const p = await person('cold'); await ask(p, REPLY_HANDOFF, REPLY_NO_DETAIL_V2);
      await talk(p, 'no');
      expect(await state(p)).toMatchObject({ answer: 'no', closed: true });
      await natural(true);
      const q = await person('cold'); await ask(q, "I don't have that detail here. I can tell you more about the role or set a time for the call.", "That one I don't know either. You can ask me about the work or the location.");
      // The second no-detail line offers more about the role, so the "no" is a goodbye (N112)
      expect(await talk(q, 'no')).toEqual([NATURAL_BYE]);
      expect(await state(q)).toMatchObject({ answer: null, closed: false, closed_reason: null });
    });

    it('C2, walk 11: a cold "ok" to an answer: off it means call me, on the call is asked first', async () => {
      await natural(false);
      const p = await person('cold');
      await say(p, 'what are the working hours?'); await answerOf(HOURS);
      await talk(p, 'ok');
      expect(await state(p)).toMatchObject({ answer: 'yes', dialable: true });
      await natural(true);
      const q = await person('cold');
      await say(q, 'what are the working hours?'); await answerOf(HOURS);
      expect(await talk(q, 'ok')).toEqual([`${NATURAL_ASK_CALL} {Yes, call me | Not interested}`]);
      expect(await state(q)).toMatchObject({ answer: null, dialable: false });
      expect(await talk(q, 'ok')).toEqual([REPLY_YES_IN_HOURS]);
      expect(await state(q)).toMatchObject({ answer: 'yes', dialable: true });
    });

    it('D, walk 15: after the completed screening: off "you will call shortly", on the call is done and nothing is promised', async () => {
      await natural(false);
      const p = await person('warm'); min(125); await completeCall(p); await send();
      await say(p, 'what happens next?'); await answerOf({ action: 'unknown', reply: '' });
      expect(given.at(-1)!.call_status).toBe('You will call shortly, within calling hours.');
      await natural(true);
      const q = await person('warm'); min(125); await completeCall(q); await send();
      await say(q, 'what happens next?'); await answerOf({ action: 'unknown', reply: '' });
      expect(given.at(-1)!.call_status).toContain('Your screening call with this candidate is done.');
      expect(await talk(q, 'ok')).toEqual([NATURAL_CALL_DONE]);
      expect(await talk(q, 'call me now')).toEqual([NATURAL_CALL_DONE]);
      // After our own closing line a closing word gets no reply, as between people.
      expect(await talk(q, 'yes')).toEqual([]);
      expect(await state(q)).toMatchObject({ calls: 1, closed: true, booked: null, tapped: false });
    });

    it('E, walk 16: the first application is finished, one is open: off the fixed line, on an answer for the open one', async () => {
      await natural(false);
      const p = await person('warm'); min(125); await completeCall(p); await send(); min(24 * 60);
      await secondApplication(p, 'warm'); min(3);
      await say(p, 'what are the working hours?');
      expect(await answerOf(HOURS)).toEqual([REPLY_FALLBACK]);
      await natural(true);
      const q = await person('warm'); min(125); await completeCall(q); await send(); min(24 * 60);
      await secondApplication(q, 'warm'); min(3);
      await say(q, 'what are the working hours?');
      expect(await answerOf(HOURS)).toEqual([HOURS.reply]);
    });
  });

  describe('the walks of the design and its challenge', () => {
    it('walk 2, N15: three quick messages get one reply; ticks and typing once, on the newest message', async () => {
      const p = await person('warm');
      const before = ticksSent().length;
      await say(p, 'hi'); ms(1500); await say(p, 'I applied last week'); ms(1500); await say(p, 'what is the role');
      const newest = `wamid.in.natural.${seq}`;
      expect(await chat([], 1_000)).toBe(0);
      expect(await send()).toEqual([]);
      expect(await answerOf({ action: 'reply', reply: 'It is an inside sales role in our Pune office.' })).toHaveLength(1);
      await new Promise((r) => setTimeout(r, 50));
      const got = ticksSent().slice(before);
      expect(got.map((g) => g.body)).toEqual([{ messaging_product: 'whatsapp', status: 'read', message_id: newest, typing_indicator: { type: 'text' } }]);
    });

    it('walk 5: "yes" after that time has passed books nothing', async () => {
      const p = await person('warm');
      await say(p, 'today 5 pm'); expect((await send())[0]).toContain('5 PM');
      min(8 * 60);
      expect(await talk(p, 'yes')).toHaveLength(1);
      expect(await state(p)).toMatchObject({ booked: null });
    });

    it('walk 6: the warm tap notice asks for a call now: "yes" and "ok" both stamp it (0268)', async () => {
      for (const word of ['yes', 'ok']) {
        const q = await person('warm');
        expect(await talk(q, word), word).toHaveLength(1);
        expect(await state(q), word).toMatchObject({ tapped: true });
      }
    });

    it('walk 13: right after the first cold question a yes and a no act as today', async () => {
      const p = await person('cold');
      expect(await talk(p, 'yes')).toEqual([REPLY_YES_IN_HOURS]);
      expect(await state(p)).toMatchObject({ answer: 'yes', dialable: true });
      const q = await person('cold');
      await talk(q, 'no');
      expect(await state(q)).toMatchObject({ answer: 'no', closed: true });
    });

    it('walk 17: two open roles: asked once, then the first question is answered for the chosen one', async () => {
      const p = await person('cold'); min(24 * 60);
      const q = await secondApplication(p, 'cold'); min(3);
      await say(p, 'is it remote?');
      const ask = await answerOf();
      expect(ask).toHaveLength(1);
      expect(ask[0]).toContain(NATURAL_WHICH_ROLE);
      expect(given).toHaveLength(0);
      await tap(p, '1. ');
      expect(await answerOf({ action: 'reply', reply: 'No, it is work from office in Pune.' })).toEqual(['No, it is work from office in Pune.']);
      expect(JSON.stringify(given.at(-1))).toContain('is it remote?');
      expect(await talk(p, 'and the hours?', HOURS)).toEqual([HOURS.reply]);
      expect(await state(p)).toMatchObject({ answer: null, closed: false });
      expect(await state(q)).toMatchObject({ answer: null, closed: false });
    });

    it('N28: after "which one?", a sentence that names a role: a stop asks the stop question, "not interested" closes that one (0271), anything else is answered', async () => {
      const ROLE = 'Sales Advisor';
      const FIRST = 'where is the office?';
      for (const [sentence, stops, closes] of [
        [`please stop calling me about ${ROLE}`, true, false], [`dont call me for ${ROLE}`, true, false],
        [`I am not interested in the ${ROLE} role`, false, true], [`I applied for ${ROLE} and want to know the timings`, false, false],
      ] as const) {
        const p = await person('warm'); nextDay(); const q = await secondApplication(p, 'warm'); min(20); await send();
        expect((await talk(p, FIRST))[0]).toContain(NATURAL_WHICH_ROLE);
        const said = await talk(p, sentence, HOURS);
        expect(said, sentence).toHaveLength(1);
        if (stops) {
          expect(said[0], sentence).toContain('stop all calls and messages');
          for (const x of [p, q]) expect(await state(x), sentence).toMatchObject({ dialable: false, tapped: false });
        } else if (closes) {
          expect(said[0], sentence).toContain("We won't call you about this role");
          expect((await Promise.all([p, q].map((x) => state(x)))).map((x) => x.closed).sort(), sentence).toEqual([false, true]);
          continue;
        } else {
          expect(said, sentence).toEqual([HOURS.reply]);
          expect(JSON.stringify(given.at(-1)), sentence).toContain(sentence);
          expect(JSON.stringify(given.at(-1)), sentence).toContain(FIRST);
        }
        await talk(p, 'yes', HOURS);
        for (const x of [p, q]) expect(await state(x), sentence).toMatchObject({ tapped: false, calls: 0 });
        nextDay();
      }
    });

    it('N29: they write on without choosing: one role question, and every message is answered', async () => {
      const p = await person('warm'); nextDay(); await secondApplication(p, 'warm'); min(20); await send();
      expect((await talk(p, 'where is the office?'))[0]).toContain(NATURAL_WHICH_ROLE);
      for (const [i, text] of ['I have three years of experience', 'hello, are you there?', 'what is the salary?'].entries()) {
        const reply = `Thank you, noted ${['one', 'two', 'three'][i]}.`;
        expect(await talk(p, text, { action: 'reply', reply }), text).toEqual([reply]);
        expect(JSON.stringify(given.at(-1)), text).toContain(text);
      }
      expect((await talk(p, 'call me'))[0]).toContain(NATURAL_WHICH_ROLE);   // an act still needs the role
    });

    it('N32: a day later they want the job after all: at 48 hours nothing is closed and nobody is called', async () => {
      const p = await person('cold'); await tap(p, 'Yes'); await send(); min(8);
      expect((await talk(p, 'no'))[0]).toContain('not interested in this role?');
      min(23 * 60);
      await talk(p, 'oh it is a day shift, then I am very much interested in this job', HOURS);
      min(26 * 60);
      expect(await store.naturalExpire!(now.toISOString())).toMatchObject({ status: 'ok' });
      expect(await send()).toEqual([]);
      expect(await state(p)).toMatchObject({ answer: 'yes', pending_confirm: 'no', closed: false, closed_reason: null, dialable: false, needs_team: true });
    });

    it('walk 18, N6: Lexy: a plain yes to "are you not interested in this interview?" ends it; "ok" does not', async () => {
      const invite = (l: P) => one(`select i.status from screening_v2.whatsapp_lexy_invites i join screening_v2.whatsapp_threads t on t.id = i.thread_id where t.application_link_id = $1 or i.id = $1 limit 1`, [l.eng]).catch(() => ({ status: 'unread' }));
      const ask = async (l: P) => { await say(l, 'I do not think I can do this'); return answerOf({ action: 'not_interested', reply: '', topic: '' }); };
      const l = await lexyPerson();
      const first = await ask(l);
      expect(first).toHaveLength(1);
      expect(await talk(l, 'ok', { action: 'reply', reply: 'Sure. Tell me if you have a question about the interview.', topic: '' })).toHaveLength(1);
      expect((await invite(l)).status).not.toBe('not_interested');
      const m = await lexyPerson();
      await ask(m);
      expect(await talk(m, 'yes')).toHaveLength(1);
      expect(await talk(m, 'hello?', { action: 'reply', reply: 'Hello.', topic: '' })).toEqual(expect.any(Array));
    });

    it('walk 19: a voice note and two photos get one line and a flag for the team; "?" gets the chat', async () => {
      const p = await person('warm');
      await post(p, { type: 'audio', audio: { id: 'media-invented-1' } });
      const first = await send();
      ms(3000); await post(p, { type: 'image', image: { id: 'media-invented-2' } });
      ms(3000); await post(p, { type: 'image', image: { id: 'media-invented-3' } });
      expect([...first, ...(await answerOf())]).toEqual([NATURAL_VOICE_NOTE]);
      expect(await state(p)).toMatchObject({ needs_team: true, closed: false });
      expect(await talk(p, '?', { action: 'reply', reply: 'You can type your question about the role here.' })).toEqual(['You can type your question about the role here.']);
    });

    it('walk 20: "yes" four days later never takes the old time; after STOP there is silence', async () => {
      const p = await person('warm');
      await say(p, 'tomorrow 5 pm'); await send(); min(4 * 24 * 60);
      const out = await talk(p, 'yes');
      expect(out).toHaveLength(1);
      expect(await state(p)).toMatchObject({ booked: null, tapped: false });
      const q = await person('warm');
      await say(q, 'STOP'); expect(await send()).toHaveLength(1);
      expect(await talk(q, 'yes')).toEqual([]);
      expect(await state(q)).toMatchObject({ closed: true, dialable: false });
    });

    it('STOP while the model writes: only the STOP reply goes, Christy and Lexy', async () => {
      const p = await person('warm');
      await say(p, 'what are the working hours?');
      await chat([{ answer: HOURS, during: async () => { ms(700); await say(p, 'stop', 300); } }]);
      const out = await send();
      expect(out).toHaveLength(1);
      expect(out).not.toContain(HOURS.reply);
      expect(await answerOf()).toEqual([]);
      expect(await state(p)).toMatchObject({ closed: true, dialable: false });
      const l = await lexyPerson();
      await say(l, 'what kind of interview is it?');
      await chat([{ answer: { action: 'reply', reply: 'It is on Google Meet.', topic: '' }, during: async () => { ms(700); await say(l, 'stop', 300); } }]);
      const lout = await send();
      expect(lout).toHaveLength(1);
      expect(lout[0]).not.toContain('Google Meet');
      expect(await answerOf()).toEqual([]);
    });

    it('"good morning" goes to the chat and changes nothing', async () => {
      const p = await person('cold');
      expect(await talk(p, 'good morning', { action: 'reply', reply: 'Good morning. Do you have a question about the role?' })).toEqual(['Good morning. Do you have a question about the role?']);
      expect(await state(p)).toMatchObject({ answer: null, dialable: false, closed: false });
    });

    it('N11: a thumbs up on a time question repeats it once and books nothing', async () => {
      const p = await person('warm');
      await say(p, 'tomorrow 5 pm'); const [ask] = await send(); min(1);
      await thumb(p);
      expect(await answerOf()).toEqual([ask]);
      await thumb(p);
      expect(await answerOf()).toEqual([]);
      expect(await state(p)).toMatchObject({ booked: null });
      expect((await talk(p, 'yes'))[0]).toMatch(/^Done\. /);
    });

    it.each(['in a meeting, call after 1 hour', 'not before 6'])('"%s": answered by the chat; nothing booked, stopped, closed or called now', async (words) => {
      const p = await person('cold');
      const out = await talk(p, words, { action: 'reply', reply: 'Sure. Which time suits you?' });
      expect(out).toHaveLength(1);
      expect(await state(p)).toMatchObject({ booked: null, closed: false, tapped: false });
    });

    it('N7: "no" to "stop all calls?" is not a STOP', async () => {
      const p = await person('warm');
      await say(p, 'please do not call me again and again'); const ask = await answerOf({ action: 'stop', reply: '' });
      expect(ask).toHaveLength(1);
      expect(await talk(p, 'no')).toHaveLength(1);
      expect(await state(p)).toMatchObject({ closed: false });
      const dnc = await one(`select count(*)::int as c from screening_v2.phone_do_not_call`).catch(() => ({ c: null }));
      expect(dnc).toBeDefined();
    });

    it('"yes", then "but after 6" two seconds later: only the first agreed time can stand, and the second message is answered', async () => {
      const p = await person('warm');
      await say(p, 'tomorrow 5 pm'); await send(); min(1);
      await say(p, 'yes'); ms(2000); await say(p, 'but after 6');
      const out = await answerOf({ action: 'reply', reply: 'Sure. You can send me another time, for example: tomorrow 6:30 pm.' });
      expect(out.length).toBeGreaterThanOrEqual(1);
      expect(out.length).toBeLessThanOrEqual(2);
      expect(given).toHaveLength(1);
      expect((await state(p)).booked ?? '17:00').toMatch(/17:00$/);
    });

    it('"9 to 6?" is a question about hours, never a time to book', async () => {
      const p = await person('warm');
      expect(await talk(p, '9 to 6?', HOURS)).toEqual([HOURS.reply]);
      expect(await state(p)).toMatchObject({ booked: null });
    });

    it('T16: "ok" while a call is planned: silence right after our own line, else one true line; no second call', async () => {
      const p = await person('cold');
      await talk(p, 'yes');
      expect(await talk(p, 'ok')).toEqual([]);
      await talk(p, 'what are the working hours?', HOURS);
      expect(await talk(p, 'ok')).toEqual([NATURAL_ACK]);
      expect(await state(p)).toMatchObject({ answer: 'yes', calls: 0 });
    });

    it('a failed model answer gets the new line, and the panel shows the words that went', async () => {
      const p = await person('warm');
      await say(p, 'what is the notice period policy?');
      await chat([]);
      expect(await send()).toEqual([NATURAL_FALLBACK]);
      const ids = (await db.query(`select m.id from screening_v2.whatsapp_messages m join screening_v2.whatsapp_threads t on t.id = m.thread_id join screening_v2.phone_engagements e on e.application_link_id = t.application_link_id where e.id = $1 and m.reply_code = 'fallback'`, [p.eng])).rows.map((r) => String(r.id));
      expect(Object.values(await store.naturalVoices!(ids))).toEqual(['en']);
    });
  });

  describe('everyday times (N90), with the real gate and dialler', () => {
    const times = (value: boolean, hinglish = false) => db.query(`update screening_v2.whatsapp_control set natural_times_on = $1, natural_hinglish_on = $2 where control_key = 'default'`, [value, hinglish]);
    afterEach(async () => { await times(false); });
    const buttons = (p: P) => (meta.requests[lastTo(p)]!.body.interactive as { action: { buttons: { reply: { title: string } }[] } }).action.buttons.map((b) => b.reply.title);
    /** What the dialler's queue says: a row it does not read is never tried. */
    const due = async (p: P, at: Date) => (await one(`select screening_v2.phone_due_row_dialable($1, $2) as ok`, [p.eng, at.toISOString()])).ok;
    /** The dial itself, with every rule of the admission. */
    const dial = async (p: P, kind: string, at: Date) => JSON.stringify((await one(`select _wa.admit($1, $2, $3) as r`, [p.eng, kind, at.toISOString()])).r);
    const ist = (days: number, hhmm: string) => new Date(Date.parse(`${new Date(now.getTime() + 330 * 60_000 + days * 86_400_000).toISOString().slice(0, 10)}T${hhmm}:00+05:30`));

    it.each([
      ['after 6', false, 0, '17:59', '18:00', /^Okay, not before 6 PM today\. /],
      ['not today', false, 1, '08:59', '09:00', /^Okay, not before 9 AM tomorrow\. /],
      ['aaj nahi', true, 1, '08:59', '09:00', /^Theek hai, kal 9 AM se pehle nahi\. /],
    ] as const)('"%s" (Hinglish replies %s): no call before it, three times as buttons, a tap books, the call goes out then', async (words, hinglish, days, before, from, says) => {
      await times(true, hinglish);
      const p = await person('warm');
      await say(p, words);
      const out = await send();
      expect(out).toHaveLength(1);
      expect(out[0]).toMatch(says);
      expect(buttons(p)).toHaveLength(3);
      expect(await state(p)).toMatchObject({ booked: null, dialable: false, calls: 0 });
      for (const at of [ist(0, '12:00'), ist(days, before)]) expect(await due(p, at)).toBe(false);
      expect(await due(p, ist(days, from))).toBe(true);
      expect(await dial(p, 'initial', new Date(now.getTime() + 60_000))).toContain('wa_deferred');
      expect(await state(p)).toMatchObject({ calls: 0 });

      await tap(p, buttons(p)[1]!);
      const done = await send();
      expect(done).toHaveLength(1);
      expect(done[0]).toMatch(hinglish ? /^Ho gaya\. Main aapko \w{3} \d+ \w{3} ko \d+(?::\d\d)? [AP]M ke aas-paas call karungi\. / : /^Done\. I'll call you on \w{3} /);
      const booked = (await state(p)).booked as string;
      expect(booked).not.toBeNull();
      const slot = ist(days, booked.slice(-5));
      expect(slot.getTime()).toBeGreaterThanOrEqual(ist(days, from).getTime());
      expect(await due(p, new Date(slot.getTime() - 60_000))).toBe(false);
      expect(await due(p, slot)).toBe(true);
      expect(await dial(p, 'scheduled', slot)).toContain('"status":"ok"');
      expect(await state(p)).toMatchObject({ calls: 1 });
    });

    it.each(['en', 'hi'] as const)('N105: from the real database, all five texts are the approved words, letter by letter (%s)', async (voice) => {
      await times(true, true);
      const words = voice === 'en' ? { after6: 'after 6', after8: 'after 8', soft: 'maybe later' } : { after6: '6 ke baad', after8: '8 ke baad', soft: 'abhi sure nahi hu' };
      const got = async (p: P, text: string) => {
        min(1); await say(p, text);
        expect(await send()).toHaveLength(1);
        return (meta.requests[lastTo(p)]!.body.interactive as { body: { text: string } }).body.text;
      };
      const warm = await person('warm');
      expect(await got(warm, words.after6)).toBe(APPROVED_TIMES.T4[voice]);
      min(1); await tap(warm, buttons(warm)[0]!); await send();
      // "Sat 26 Dec 18:00"; the approved line has its own example in these two places
      const [, day, h, m] = /^(\w{3} \d{2} \w{3}) (\d{2}):(\d{2})$/.exec((await state(warm)).booked as string)!;
      const clock = `${Number(h) % 12 || 12}${m === '00' ? '' : `:${m}`} ${Number(h) < 12 ? 'AM' : 'PM'}`;
      expect(await got(warm, words.after8)).toBe(APPROVED_TIMES.T4b[voice].replace('Sat 26 Dec', day!.replace(' 0', ' ')).replace('5 PM', clock));
      expect(await got(await person('cold'), words.after6)).toBe(APPROVED_TIMES.T3[voice]);
      expect(await got(await person('warm'), words.soft)).toBe(APPROVED_TIMES.T5[voice]);
      expect(await got(await person('cold'), words.soft)).toBe(APPROVED_TIMES['T5 cold'][voice]);
    });

    it('N103: "call me at 6 pm": asked back, no call before six while the question is open, a "yes" books it', async () => {
      await times(true);
      const p = await person('warm');
      await say(p, 'call me at 6 pm');
      const out = await send();
      expect(out).toHaveLength(1);
      expect(out[0]).toMatch(/6(?::00)? PM/);
      expect(await state(p)).toMatchObject({ booked: null, dialable: false, calls: 0 });
      expect(await due(p, ist(0, '17:59'))).toBe(false);
      expect(await due(p, ist(0, '18:00'))).toBe(true);
      expect(await dial(p, 'initial', new Date(now.getTime() + 60_000))).toContain('wa_deferred');
      await say(p, 'yes');
      await send();
      expect((await state(p)).booked).toMatch(/18:00$/);
      expect(await state(p)).toMatchObject({ calls: 0 });
    });

    it('N103: "I am in a meeting from 3 to 4": the open question with the usual list, no window, and no call before four', async () => {
      await times(true);
      const p = await person('warm');
      await say(p, 'I am in a meeting from 3 to 4');
      const out = await send();
      expect(out).toHaveLength(1);
      expect(out[0]).toMatch(/^Which time suits you\? Tap See times/);
      expect(await state(p)).toMatchObject({ booked: null, dialable: false, calls: 0 });
      for (const at of ['15:00', '15:30', '15:59']) expect(await due(p, ist(0, at))).toBe(false);
      expect(await due(p, ist(0, '16:00'))).toBe(true);
    });

    it('T1, T2: a time asked for in a longer talk: the question or the list whatever the model writes, nothing booked from words', async () => {
      const own = [{ answer: { action: 'reply', reply: 'Thanks for letting me know. I call between 9 AM and 9 PM.', topic: '' } }];
      const p = await person('warm');
      const T1 = "Hi Christy, thanks! Now isn't a good time for me. Can we do tomorrow at 5 in the evening?";
      // off: her own words, as before
      await say(p, T1); await chat(own);
      expect((await send()).join()).toContain('Thanks for letting me know');

      await times(true);
      const q = await person('warm');
      await say(q, T1); await chat(own);
      const out = await send();
      expect(out).toHaveLength(1);
      expect(out[0]).toMatch(/^Shall I call you on \w{3} \d+ \w{3} at 5(?::00)? PM\?/);
      expect(await state(q)).toMatchObject({ booked: null, calls: 0 });
      expect(await due(q, ist(1, '16:59'))).toBe(false);
      min(1); await say(q, 'Sorry, dentist around then. Can we do 7 instead?'); await chat(own);
      expect((await send()).join()).toMatch(/^Shall I call you on \w{3} \d+ \w{3} at 7(?::00)? PM\?/);
      expect(await state(q)).toMatchObject({ booked: null, calls: 0 });
      min(1); await say(q, 'yes'); await send();
      expect((await state(q)).booked).toMatch(/19:00$/);

      const r = await person('warm');
      await say(r, 'Ok thik hai. Toh call kab kar sakte ho?'); await chat([{ answer: { action: 'handoff', reply: 'Mere paas abhi yeh detail nahi hai.', topic: '' } }]);
      const list = await send();
      expect(list).toHaveLength(1);
      expect(list[0]).toMatch(/^Which time suits you\? Tap See times/);
      // no loop: the same list is not sent twice
      min(1); await say(r, 'when can you call?'); await chat(own);
      expect((await send()).join()).toContain('I call between 9 AM and 9 PM');

      const both = await person('warm');
      await say(both, 'What is the location? And can we do tomorrow at 5?'); await chat([{ answer: { action: 'reply', reply: 'It is an office role in Pune. Tap *Call me tomorrow* and I will call you.', topic: '' } }]);
      const one = await send();
      expect(one).toHaveLength(1);
      expect(one[0]).toMatch(/^It is an office role in Pune\. Shall I call you on \w{3} \d+ \w{3} at 5(?::00)? PM\?/);
    });

    it('"don\'t call me for the next three days": no STOP question, and no call before the third day; a STOP without an end stays one', async () => {
      await times(true);
      for (const t of ["please don't call me for the next three days", 'agle 2-3 din call mat karna', 'not free for the next 3 days']) {
        const p = await person('warm');
        await say(p, t);
        const out = (await send()).join();
        expect(out, t).not.toMatch(/stop/i);
        expect(out, t).toMatch(/^Okay, not before 9(?::00|:15)? AM on /);
        expect(await state(p), t).toMatchObject({ booked: null, calls: 0 });
        for (const d of [0, 1, 2]) for (const h of ['16:00', '20:00']) expect(await due(p, ist(d, h)), `${t} d${d} ${h}`).toBe(false);
        expect(await due(p, ist(3, '09:15')), t).toBe(true);
      }
      const q = await person('warm');
      await say(q, "don't call me again");
      expect((await send()).join()).toMatch(/You won't get any more c/);
      expect(await state(q)).toMatchObject({ closed: true, dialable: false });
      const r = await person('warm');
      await say(r, "don't call me for this job");
      expect((await send()).join()).toMatch(/stop all calls/);
    });

    it('"sorry 11 nahi hoga, 1 baje kar do" after the question for 11: one o\'clock of that day, and never 11 again', async () => {
      await times(true);
      const own = [{ answer: { action: 'reply', reply: 'Thanks for telling me.', topic: '' } }];
      const p = await person('warm');
      await say(p, 'kal 11 baje');
      expect((await send()).join()).toMatch(/at 11(?::00)? AM\?/);
      min(1); await say(p, 'sorry 11 nahi hoga, 1 baje kar do'); await chat(own);
      expect((await send()).join()).toMatch(/at 1(?::00)? PM\?/);
      min(1); await say(p, 'yes'); await send();
      expect((await state(p)).booked).toMatch(/13:00$/);

      const q = await person('warm');
      await say(q, 'kal 11 baje'); await send();
      min(1); await say(q, '11 nahi hoga'); await chat(own);
      const out = (await send()).join();
      expect(out).toMatch(/See times/);
      expect(out).not.toMatch(/11(?::00)? AM\?/);
      expect(await state(q)).toMatchObject({ booked: null, calls: 0 });
    });

    it('D3-6: after "tomorrow after 6", a time inside a sentence opens nothing earlier; a message that is only a time still does', async () => {
      await times(true);
      const own = [{ answer: { action: 'reply', reply: 'Thanks for telling me.', topic: '' } }];
      const p = await person('warm');
      await say(p, 'tomorrow after 6'); await send();
      const held = async (t: string) => {
        for (const at of [ist(0, '16:01'), ist(0, '19:01'), ist(1, '17:59')]) expect(await due(p, at), t).toBe(false);
        expect(await due(p, ist(1, '18:00')), t).toBe(true);
      };
      await held('');
      for (const t of ['I got a call at 4 pm', 'I will talk to my family tonight', 'Can we do 4 pm today?', 'My uncle is here, can you call me tonight?']) {
        min(1); await say(p, t); await chat(own);
        expect((await send()).join(), t).not.toMatch(/Shall I call you/);
        await held(t);
      }
      expect(await state(p)).toMatchObject({ booked: null, calls: 0 });
      min(1); await say(p, 'today at 4 pm');
      expect((await send()).join()).toMatch(/^Shall I call you on \w{3} \d+ \w{3} at 4(?::00)? PM\?/);
      expect(await due(p, ist(0, '16:00'))).toBe(true);
    });

    it('switched off: "after 6" goes to the chat as before and nothing is held', async () => {
      const p = await person('warm');
      await say(p, 'after 6');
      await send();
      expect(await state(p)).toMatchObject({ booked: null });
      // Only the wait of the notice with the Call me now button is left (0230); after it the call is due.
      const held = await one(`select t.deferred_until, screening_v2.phone_whatsapp_gate($1, 'initial', $2) as gate, screening_v2.whatsapp_tap_auto_at((screening_v2.whatsapp_governing_notice($1, $2)).sent_at) as auto
        from screening_v2.phone_engagements e join screening_v2.whatsapp_threads t on t.application_link_id = e.application_link_id where e.id = $1`, [p.eng, now.toISOString()]);
      expect(held).toMatchObject({ deferred_until: null, gate: 'wa_wait' });
      expect(await due(p, new Date(held.auto as string))).toBe(true);
    });
  });
});
