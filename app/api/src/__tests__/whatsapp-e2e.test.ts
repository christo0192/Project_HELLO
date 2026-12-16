/**
 * M050 end to end: the real migrations on a real Postgres (PGlite), the real sender, client and
 * webhook, and a fake Meta server on 127.0.0.1 (ruling W22). No real service, no real number.
 *
 * PGlite is not a dependency of this package, so this runs only when WHATSAPP_E2E_PGLITE names a
 * folder whose node_modules holds @electric-sql/pglite (locally: C:/tmp/m042/pgcheck); otherwise it
 * is skipped. It applies every migration, scripts/phone-canary/fixtures.sql and the fixture helpers
 * of app/supabase/tests/whatsapp_assert.sql, then walks one cold and one warm application:
 *   cold: the question goes out, the dialler is held, "Yes, call me" opens the call and the yes
 *         reply goes out;
 *   warm: the notice goes out, a typed STOP stops the calls (do-not-call, cycle closed) and the STOP
 *         reply goes out; Meta sending it again changes nothing;
 *   statuses, the panel, the dark webhook, and no number, name or Meta id in any stored row.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import request from 'supertest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWhatsappClient } from '../integrations/whatsapp/client.js';
import { loadWhatsappConfig, whatsappFirstMessagesActive, whatsappPlanScope } from '../integrations/whatsapp/config.js';
import { whatsappPanelThreads } from '../integrations/whatsapp/render.js';
import { runSenderTick } from '../integrations/whatsapp/sender.js';
import { createSupabaseWhatsappStore, type WhatsappStore } from '../integrations/whatsapp/store.js';
import { REPLY_STOP, REPLY_YES_IN_HOURS } from '../integrations/whatsapp/texts.js';
import { createWhatsappWebhookRouter } from '../routes/whatsapp-webhook.js';
import { metaInboundBody, metaStatusBody, signMetaWebhook, startFakeMetaServer, type FakeMetaServer } from './support/fake-meta-whatsapp.js';

const PGLITE_DIR = process.env.WHATSAPP_E2E_PGLITE;
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const SECRET = 'app-secret-invented-two';
const VERIFY = 'verify-token-invented-two';
const PHONE_ID = '1234500000';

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

/** The service-role client's one method these modules use, over PGlite. */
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

describe.skipIf(!PGLITE_DIR)('WhatsApp end to end (PGlite + fake Meta)', () => {
  let db: Db;
  let meta: FakeMetaServer;
  let store: WhatsappStore;
  let cold: { eng: string; phone: string };
  let warm: { eng: string; phone: string };
  const T = (min: number) => new Date(Date.parse('2026-11-03T03:35:00Z') + min * 60_000);
  let now = T(0);
  let env: NodeJS.ProcessEnv;

  const one = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0] ?? {};
  const gate = async (eng: string) => String((await one(`select screening_v2.phone_whatsapp_gate($1, 'initial', $2) as g`, [eng, now.toISOString()])).g);
  const tick = () =>
    runSenderTick({
      store,
      client: createWhatsappClient(loadWhatsappConfig(env)),
      config: () => loadWhatsappConfig(env),
      firstMessagesActive: () => whatsappFirstMessagesActive(loadWhatsappConfig(env), env),
      planScope: () => whatsappPlanScope(env),
      clock: () => now,
    });
  const hook = (cfgEnv: NodeJS.ProcessEnv) => {
    const app = express();
    app.use('/wa', createWhatsappWebhookRouter({ config: () => loadWhatsappConfig(cfgEnv), store: () => store, clock: () => now }));
    return app;
  };
  const post = (body: unknown, cfgEnv = env) => {
    const raw = JSON.stringify(body);
    return request(hook(cfgEnv)).post('/wa/webhook').set('content-type', 'application/json').set('x-hub-signature-256', signMetaWebhook(raw, SECRET)).send(raw);
  };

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
    await db.exec(stripPsql(readFileSync(path.join(REPO, 'scripts/phone-canary/fixtures.sql'), 'utf8')));
    const assertSql = readFileSync(path.join(REPO, 'app/supabase/tests/whatsapp_assert.sql'), 'utf8');
    const helpers = assertSql.slice(assertSql.indexOf('create schema if not exists _wa;'), assertSql.indexOf('\n-- ═'));
    await db.exec(helpers);
    await db.exec(`select _wa.route(true, false); select _wa.wa(true, true);`);
    cold = { eng: String((await one(`select _wa.fx('e2e-c', '09001', 'cold') as id`)).id), phone: '919999209001' };
    warm = { eng: String((await one(`select _wa.fx('e2e-w', '09002') as id`)).id), phone: '919999209002' };
    meta = await startFakeMetaServer();
    env = {
      WHATSAPP_ENABLED: 'true',
      WHATSAPP_ACCESS_TOKEN: 'token-invented-two',
      WHATSAPP_PHONE_NUMBER_ID: PHONE_ID,
      WHATSAPP_APP_SECRET: SECRET,
      WHATSAPP_VERIFY_TOKEN: VERIFY,
      WHATSAPP_BASE_URL: meta.baseUrl,
      PHONE_DUE_READ_MODE: 'dialable',
      // F12: first messages only while the dialler would really dial.
      PHONE_SCREENING_ENABLED: 'true',
      PHONE_RUNTIME_ENABLED: 'true',
      PHONE_DIAL_MODE: 'live',
      PHONE_DIAL_SCOPE: 'pipeline',
    };
    store = createSupabaseWhatsappStore(rpcClient(db));
  }, 900_000);

  afterAll(async () => {
    await meta?.close();
    await db?.close();
  });

  it('first messages: a cold question and a warm notice go to Meta; the dialler waits', async () => {
    now = T(0);
    expect(await gate(cold.eng)).toBe('wa_not_asked');
    const r = await tick();
    expect(r).toMatchObject({ planned: true, claimed: 2, sent: 2, failed: 0, heartbeat: true });
    const byTo = Object.fromEntries(meta.requests.map((q) => [String(q.body.to), q.body]));
    expect((byTo[cold.phone]!.template as { name: string }).name).toBe('christy_cold_interest_v1');
    expect((byTo[warm.phone]!.template as { name: string }).name).toBe('christy_warm_before_call_v1');
    expect(await gate(cold.eng)).toBe('wa_awaiting_yes');
    expect(await gate(warm.eng)).toBe('wa_wait');
    now = T(11);
    expect(await gate(warm.eng)).toBe('ok');
    // A second pass the same day sends nothing new (one first message per person per day).
    const again = await tick();
    expect(again.sent).toBe(0);
  });

  it('cold: "Yes, call me" opens the call and the yes reply goes out', async () => {
    now = T(12);
    const sentTo = meta.requests.findIndex((q) => q.body.to === cold.phone);
    const tpl = meta.requests[sentTo]!.body.template as { components: { parameters: { payload?: string }[] }[] };
    const yesPayload = tpl.components[1]!.parameters[0]!.payload!;
    const res = await post(metaInboundBody(PHONE_ID, cold.phone, {
      id: 'wamid.in.yes', timestamp: String(Math.floor(now.getTime() / 1000)), type: 'button',
      button: { payload: yesPayload, text: 'Yes, call me' }, context: { id: meta.ids[sentTo] },
    }));
    expect(res.status).toBe(200);
    expect(await gate(cold.eng)).toBe('ok');
    now = T(13);
    await tick();
    const last = meta.requests.at(-1)!;
    expect(last.body.to).toBe(cold.phone);
    expect(last.body.text).toEqual({ preview_url: false, body: REPLY_YES_IN_HOURS });
  });

  it('warm: a typed STOP stops the calls, while sending is switched off; a retry changes nothing', async () => {
    now = T(14);
    await db.exec(`select _wa.wa(false, false, false, true);`);
    const warmIdx = meta.requests.findIndex((q) => q.body.to === warm.phone);
    const body = metaInboundBody(PHONE_ID, warm.phone, {
      id: 'wamid.in.stop', timestamp: String(Math.floor(now.getTime() / 1000)), type: 'text', text: { body: 'STOP' },
      context: { id: meta.ids[warmIdx] },
    });
    expect((await post(body)).status).toBe(200);
    const eng = await one(`select state, state_reason from screening_v2.phone_engagements where id = $1`, [warm.eng]);
    expect(eng).toEqual({ state: 'cancelled', state_reason: 'whatsapp_opt_out' });
    const dnc = await one(`select count(*)::int as n from screening_v2.phone_suppressions s join screening_v2.phone_engagements e on e.candidate_id = s.candidate_id where e.id = $1`, [warm.eng]);
    expect(dnc.n).toBe(1);
    expect((await post(body)).status).toBe(200);
    now = T(15);
    await tick();
    const last = meta.requests.at(-1)!;
    expect(last.body.to).toBe(warm.phone);
    expect(last.body.text).toEqual({ preview_url: false, body: REPLY_STOP });
    expect(meta.requests.filter((q) => (q.body.text as { body?: string } | undefined)?.body === REPLY_STOP)).toHaveLength(1);
  });

  it('statuses move a message forward; the panel renders our words; the dark webhook reads nothing', async () => {
    const coldIdx = meta.requests.findIndex((q) => q.body.to === cold.phone);
    expect((await post(metaStatusBody(PHONE_ID, [{ id: meta.ids[coldIdx], status: 'read', recipient_id: cold.phone }]))).status).toBe(200);
    const st = await one(`select m.status from screening_v2.whatsapp_messages m where m.engagement_id = $1 and m.purpose = 'cold_question'`, [cold.eng]);
    expect(st.status).toBe('read');
    const cand = String((await one(`select candidate_id from screening_v2.phone_engagements where id = $1`, [warm.eng])).candidate_id);
    const view = await store.candidateView(cand);
    const threads = whatsappPanelThreads(view!, null);
    expect(threads[0]!.messages.map((m) => m.from)).toEqual(['christy', 'candidate', 'christy']);
    expect(threads[0]!.messages[0]!.text).toContain('Hi Asha,');
    expect(threads[0]!.messages[2]!.text).toBe(REPLY_STOP);
    const dark = await post({ anything: true }, {});
    expect(dark.body).toEqual({ status: 'disabled' });
  });

  it('no number, name or Meta id in any stored row (only the chat words table holds words)', async () => {
    const tables = ['whatsapp_threads', 'whatsapp_messages', 'whatsapp_inbound_receipts', 'whatsapp_control', 'whatsapp_control_events', 'whatsapp_chat_usage'];
    for (const t of tables) {
      const rows = (await db.query(`select coalesce(jsonb_agg(to_jsonb(x)), '[]')::text as j from screening_v2.${t} x`)).rows[0]!.j as string;
      for (const secret of [cold.phone, warm.phone, '99992090', 'wamid', 'Asha', 'STOP', 'Yes, call me']) {
        expect(rows, `${t} holds ${secret}`).not.toContain(secret);
      }
    }
  });
});
