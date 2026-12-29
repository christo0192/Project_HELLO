/**
 * The world of the independent WhatsApp conversation tests (M066 release A).
 *
 * Everything real but the outside: every migration on a real Postgres (PGlite), the real webhook route, the real
 * runtime loops (sender, chat, reconcile) with the real prompt and filter code, a fake Meta server and a fake model
 * server on 127.0.0.1. A scene is one conversation inside one transaction that is rolled back.
 *
 * PGlite is no dependency of this package: WHATSAPP_E2E_PGLITE names a folder that has it (as whatsapp-e2e.test.ts).
 * WHATSAPP_INDEP_CACHE (optional) names a folder where the migrated database is kept between runs.
 *
 * It imports only what exists before 0260 too, so the same file drives the code of before (the golden transcript of
 * whatsapp-indep-off.test.ts). All people, numbers and ids are invented.
 */
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import request from 'supertest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { resetWhatsappChatRunnerForTests } from '../../integrations/whatsapp/chat.js';
import { loadWhatsappConfig } from '../../integrations/whatsapp/config.js';
import { createWhatsappRuntime } from '../../integrations/whatsapp/runtime.js';
import { createSupabaseLexyStore, createSupabaseWhatsappStore } from '../../integrations/whatsapp/store.js';
import { createWhatsappWebhookRouter } from '../../routes/whatsapp-webhook.js';
import { metaInboundBody, signMetaWebhook, startFakeMetaServer, type FakeMetaServer } from './fake-meta-whatsapp.js';

export const PGLITE_DIR = process.env.WHATSAPP_E2E_PGLITE;
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const SECRET = 'app-secret-invented-indep';
const PHONE_ID = '1234500066';
export const BOOK_URL = 'https://hiku.example.test/book';

type Row = Record<string, unknown>;
type Db = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Row[] }>;
  exec: (sql: string) => Promise<unknown>;
  close: () => Promise<void>;
  dumpDataDir: (c?: string) => Promise<Blob>;
};

const stripPsql = (sql: string) => sql.split('\n').filter((l) => !/^\s*\\/.test(l)).join('\n');
const read = (p: string) => readFileSync(path.join(REPO, p), 'utf8');

/** The Supabase stand-ins, taken from the older end-to-end test so there is one copy of them. */
function bootstrapSql(): string {
  const src = read('app/api/src/__tests__/whatsapp-e2e.test.ts');
  const m = /const BOOTSTRAP = `([\s\S]*?)`;/.exec(src);
  if (m === null) throw new Error('bootstrap not found');
  return m[1]!;
}

/** The fixture helpers of an older assert file (schema `name`), without its scenarios. */
function helpersOf(file: string, schema: string): string {
  const src = read(`app/supabase/tests/${file}`);
  return stripPsql(src.slice(src.indexOf(`create schema if not exists ${schema};`), src.indexOf('\n-- ═', src.indexOf(`create schema if not exists ${schema};`))));
}

const OWN_SQL = `
create schema _wi;
create table _wi.n (n integer);
-- One application: its own job (title p_title), the person p_cand or a new one, one phone cycle.
create function _wi.app(p_tag text, p_title text, p_phone text, p_lane text, p_cand uuid, p_state text)
returns table (eng uuid, link uuid, cand uuid) language plpgsql as $$
declare r uuid; rc uuid; m uuid; c uuid; l uuid; e uuid;
begin
  r := _wb.role(p_title, null);
  if p_lane = 'cold' then rc := _wb.role(p_title || ' ', 'cold'); end if;
  m := _wb.mapping(p_tag, r, rc);
  c := p_cand;
  if c is null then
    c := _wb.candidate(p_tag, right(p_phone, 5), coalesce(rc, r));
    update screening_v2.candidates set phone_e164 = '+' || p_phone where id = c;
  end if;
  l := _wb.link(p_tag, '', m, c, case when p_lane = 'cold' then 'cold' end);
  e := null;
  if p_state is not null then e := _wb.eng(l, p_state); end if;
  return query select e, l, c;
end;
$$;
`;

async function newPglite(loadDataDir?: Blob): Promise<Db> {
  const base = path.join(PGLITE_DIR!, 'node_modules', '@electric-sql', 'pglite', 'dist');
  const { PGlite } = await import(pathToFileURL(path.join(base, 'index.js')).href);
  const { pgcrypto } = await import(pathToFileURL(path.join(base, 'contrib', 'pgcrypto.js')).href);
  const { pg_trgm } = await import(pathToFileURL(path.join(base, 'contrib', 'pg_trgm.js')).href);
  const { unaccent } = await import(pathToFileURL(path.join(base, 'contrib', 'unaccent.js')).href);
  return new PGlite({ extensions: { pgcrypto, pg_trgm, unaccent }, ...(loadDataDir ? { loadDataDir } : {}) }) as Db;
}

async function migratedDb(): Promise<Db> {
  const dir = path.join(REPO, 'app/supabase/migrations');
  const files = readdirSync(dir).filter((x) => x.endsWith('.sql')).sort();
  const parts = [bootstrapSql(), ...files.map((f) => stripPsql(readFileSync(path.join(dir, f), 'utf8'))),
    stripPsql(read('scripts/phone-canary/fixtures.sql')), helpersOf('whatsapp_book_assert.sql', '_wb'),
    helpersOf('whatsapp_lexy_assert.sql', '_wl'), OWN_SQL];
  const cache = process.env.WHATSAPP_INDEP_CACHE;
  const key = createHash('sha256').update(parts.join('\n--\n')).digest('hex').slice(0, 24);
  const file = cache ? path.join(cache, `${key}.tar`) : null;
  if (file !== null && existsSync(file)) {
    const db = await newPglite(new Blob([readFileSync(file)]));
    await db.exec('set search_path = "$user", public, extensions;');
    return db;
  }
  const db = await newPglite();
  for (const p of parts) await db.exec(p);
  if (file !== null) {
    mkdirSync(cache!, { recursive: true });
    writeFileSync(file, Buffer.from(await (await db.dumpDataDir('none')).arrayBuffer()));
  }
  return db;
}

/** The service-role client over PGlite. A failed call never breaks the scene's transaction. */
function rpcClient(db: Db, calls: string[]): SupabaseClient {
  let n = 0;
  return {
    async rpc(fn: string, args: Record<string, unknown>) {
      calls.push(fn);
      const keys = Object.keys(args);
      const uuids = (v: unknown) => Array.isArray(v) && fn === 'whatsapp_natural_voices';
      const params = keys.map((k) => {
        const v = args[k];
        if (uuids(v)) return `{${(v as string[]).join(',')}}`;
        return v !== null && typeof v === 'object' ? JSON.stringify(v) : v;
      });
      const list = keys.map((k, i) => {
        const v = args[k];
        return `${k} => $${i + 1}${uuids(v) ? '::uuid[]' : v !== null && typeof v === 'object' ? '::jsonb' : ''}`;
      });
      const sp = `sp_${(n += 1)}`;
      await db.exec(`savepoint ${sp}`);
      try {
        const r = await db.query(`select screening_v2.${fn}(${list.join(', ')}) as r`, params);
        await db.exec(`release savepoint ${sp}`);
        return { data: r.rows[0]?.r ?? null, error: null };
      } catch (e) {
        await db.exec(`rollback to savepoint ${sp}`);
        const m = (e as Error).message;
        const missing = /function .* does not exist/.test(m);
        if (!missing) errors.push(`${fn}: ${m}`);
        return { data: null, error: { message: m, ...(missing ? { code: 'PGRST202' } : {}) } };
      }
    },
  } as unknown as SupabaseClient;
}
/** Database errors seen by the service since the scene began (a scene must end with none). */
const errors: string[] = [];

export interface ModelAnswer { action: string; reply: string; topic?: string }
/** What the model server was asked: the user JSON, parsed, and the candidate's words since the bot's last message. */
export interface ModelTurn { user: Row; raw: string; bot: 'christy' | 'lexy'; unanswered: string[]; state: string }
export type Model = ModelAnswer | ((t: ModelTurn) => ModelAnswer | Promise<ModelAnswer>);

export interface Switches { env: boolean; db: boolean }
export interface PersonOptions { lane?: 'warm' | 'cold'; title?: string; same?: Person; state?: string | null }
export interface Person { eng: string; link: string; cand: string; phone: string; lane: 'warm' | 'cold' | 'lexy'; title: string }

/** One thing the candidate's phone showed: the words, and the buttons under them. */
export interface Shown { to: string; text: string; buttons: string[]; payloads: string[]; id: string; template?: string; raw: Row }

export interface Call {
  /** The due list the dialler would find this cycle in at that moment, or null. */
  list: 'due' | 'tap' | 'book' | null;
  /** What the WhatsApp gate says to that kind of call. */
  gate: string;
  /** Admission's answer to that dial (tried and rolled back); 'ok' = the phone would ring. */
  admit: string;
  /** The phone would ring. */
  rings: boolean;
}

export class World {
  /** Numbers of the invented people; a comparison starts it again at 0. */
  people = 0;
  private constructor(
    readonly db: Db,
    readonly meta: FakeMetaServer,
    private readonly llm: http.Server,
    private readonly llmUrl: string,
    private readonly llmState: { model: Model; turns: ModelTurn[]; fail: number },
  ) {}

  static async open(): Promise<World> {
    const db = await migratedDb();
    const meta = await startFakeMetaServer();
    const state = { model: { action: 'reply', reply: 'The role is based in the Pune office.' } as Model, turns: [] as ModelTurn[], fail: 0 };
    // The second and third try of a call (same body, straight after a 500 or while the first is still thinking) are the same turn.
    let failed: { body: string; tries: number } | null = null;
    let thinking: { body: string; answer: Promise<unknown> } | null = null;
    const llm = http.createServer((req, res) => {
      res.setHeader('connection', 'close'); // as the fake Meta server: no idle connection that dies while the database works
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        void (async () => {
          const sent = Buffer.concat(chunks).toString('utf8');
          const body = JSON.parse(sent) as { messages: { role: string; content: string }[] };
          const raw = body.messages.find((m) => m.role === 'user')!.content;
          const system = body.messages.find((m) => m.role === 'system')?.content ?? '';
          const user = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)) as Row;
          const chat = (Array.isArray(user.chat) ? user.chat : []) as { from: string; text: string }[];
          const unanswered: string[] = [];
          for (let i = chat.length - 1; i >= 0 && chat[i]!.from === 'candidate'; i -= 1) unanswered.unshift(chat[i]!.text);
          const turn: ModelTurn = { user, raw, bot: /\bLexy\b/.test(system) ? 'lexy' : 'christy', unanswered, state: String(user.call_status ?? user.invite_status ?? '') };
          const same = thinking?.body === sent ? thinking : null;
          const tries = failed !== null && failed.body === sent && failed.tries < 3 ? failed.tries : 0;
          if (same === null && tries === 0) state.turns.push(turn);
          failed = null;
          if (state.fail > 0) {
            state.fail -= 1;
            failed = { body: sent, tries: tries + 1 };
            res.statusCode = 500;
            res.end('{}');
            return;
          }
          const now = same ?? { body: sent, answer: (async () => (typeof state.model === 'function' ? state.model(turn) : state.model))() };
          thinking = now;
          const a = await now.answer.finally(() => { if (thinking === now) thinking = null; });
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(a) } }] }));
        })().catch((e: unknown) => {
          errors.push(`model server: ${(e as Error).message}`);
          res.statusCode = 500;
          res.end('{}');
        });
      });
    });
    llm.listen(0, '127.0.0.1');
    await once(llm, 'listening');
    const url = `http://127.0.0.1:${(llm.address() as AddressInfo).port}/chat`;
    return new World(db, meta, llm, url, state);
  }

  async close(): Promise<void> {
    await this.meta.close();
    this.llm.close();
    await this.db.close();
  }

  /** One conversation. Everything it does is rolled back. */
  async scene(sw: Switches, start: string, run: (s: Scene) => Promise<void>): Promise<Scene> {
    process.env.DEEPSEEK_API_KEY = 'invented';
    process.env.DEEPSEEK_BASE_URL = this.llmUrl;
    resetWhatsappChatRunnerForTests();
    this.llmState.model = { action: 'reply', reply: 'The role is based in the Pune office.' };
    this.llmState.turns.length = 0;
    this.llmState.fail = 0;
    this.meta.requests.length = 0;
    errors.length = 0;
    let current: Scene | null = null as Scene | null;
    await this.db.exec('begin');
    try {
      const s = new Scene(this, sw, start);
      current = s;
      await s.setUp();
      await run(s);
      if (errors.length > 0) throw new Error(`database errors: ${errors.join(' | ')}`);
      return s;
    } catch (e) {
      // The conversation, for the reader of a failure (invented people only).
      if (process.env.WHATSAPP_INDEP_TRACE === 'true' && e instanceof Error && current !== null) {
        current.fresh();
        e.message = `${e.message}\n--- conversation ---\n${current.trace.join('\n')}\n---`;
      }
      throw e;
    } finally {
      await this.db.exec('rollback');
    }
  }
  nextPerson(): number { this.people += 1; return this.people; }
  get model(): { model: Model; turns: ModelTurn[]; fail: number } { return this.llmState; }
}

/** "2026-11-03 15:00" in India as an instant. */
export function ist(v: string): Date {
  return new Date(`${v.replace(' ', 'T')}${v.length === 16 ? ':00' : ''}+05:30`);
}

const clock = (d: Date): string => new Date(d.getTime() + 330 * 60_000).toISOString().slice(5, 19).replace('T', ' ');

export class Scene {
  now: Date;
  env: NodeJS.ProcessEnv = {};
  readonly rpcs: string[] = [];
  private seen = 0;
  /** Who said what and when, for a failure message. */
  readonly trace: string[] = [];
  private seq = 0;
  private lastPost: Row[] = [];
  private readonly runtime: NonNullable<ReturnType<typeof createWhatsappRuntime>>;
  private readonly store: ReturnType<typeof createSupabaseWhatsappStore>;
  private readonly client: SupabaseClient;
  /** How often the phone's due pass was woken. */
  dialWakes = 0;

  constructor(readonly w: World, private readonly sw: Switches, start: string) {
    this.now = ist(start);
    this.client = rpcClient(w.db, this.rpcs);
    this.store = createSupabaseWhatsappStore(this.client);
    const lexyStore = createSupabaseLexyStore(this.client);
    this.env = {
      WHATSAPP_ENABLED: 'true', WHATSAPP_CHAT_ENABLED: 'true', WHATSAPP_ACCESS_TOKEN: 'token-invented-indep',
      WHATSAPP_PHONE_NUMBER_ID: PHONE_ID, WHATSAPP_APP_SECRET: SECRET, WHATSAPP_VERIFY_TOKEN: 'verify-invented-indep',
      WHATSAPP_BASE_URL: w.meta.baseUrl, WHATSAPP_KNOWLEDGE_ENABLED: 'false',
      WHATSAPP_TAP_ENABLED: 'true', WHATSAPP_TEMPLATE_WARM_TAP: 'christy_warm_tap_v1', WHATSAPP_BOOK_ENABLED: 'true',
      PHONE_DUE_READ_MODE: 'dialable', PHONE_SCREENING_ENABLED: 'true', PHONE_RUNTIME_ENABLED: 'true',
      PHONE_DIAL_MODE: 'live', PHONE_DIAL_SCOPE: 'pipeline',
      ...(sw.env ? { WHATSAPP_NATURAL_ENABLED: 'true' } : {}),
    };
    this.runtime = createWhatsappRuntime({
      env: this.env,
      store: this.store,
      lexyStore,
      clock: () => this.now,
      lexyBooking: () => ({ publicOn: true, bookUrl: BOOK_URL, requireR1Stage: false }),
      lexyPreflight: async () => ({ ok: true }) as never,
      wakeSender: () => undefined,
      ...({ wakeChatLater: () => undefined } as Row),
    })!;
  }

  async one(sql: string, params: unknown[] = []): Promise<Row> { return (await this.w.db.query(sql, params)).rows[0] ?? {}; }
  async all(sql: string, params: unknown[] = []): Promise<Row[]> { return (await this.w.db.query(sql, params)).rows; }

  async setUp(): Promise<void> {
    await this.w.db.exec(`select _wb.quiet(); select _wb.route(true, false); select _wb.wa(true, true); select _wb.tap(true); select _wb.book(true);`);
    await this.w.db.query('select _wb.beat($1)', [this.now.toISOString()]);
    await this.setNatural(this.sw.db);
  }

  /** The owner's database switch. A database from before 0260 has no such column: nothing to do. */
  async setNatural(on: boolean): Promise<void> {
    const has = await this.one(`select 1 as y from information_schema.columns where table_schema = 'screening_v2' and table_name = 'whatsapp_control' and column_name = 'natural_on'`);
    if (has.y === 1) await this.w.db.query(`update screening_v2.whatsapp_control set natural_on = $1 where control_key = 'default'`, [on]);
  }
  /** The switch as the owner presses it, through its own function. */
  async pressNatural(on: boolean): Promise<void> {
    const st = await this.one(`select screening_v2.whatsapp_natural_switch_state() as s`);
    const r = await this.one(`select screening_v2.set_whatsapp_natural_switch($1, $2, _wb.actor(), $3) as r`, [on, Number((st.s as Row).version), this.now.toISOString()]);
    if ((r.r as Row).status !== 'ok') throw new Error(`switch: ${JSON.stringify(r.r)}`);
  }
  setTap(on: boolean) { return this.w.db.query(`select _wb.tap($1)`, [on]); }
  setBook(on: boolean) { return this.w.db.query(`select _wb.book($1)`, [on]); }

  // ── People ───────────────────────────────────────────────────────────────────────────────────

  /** A candidate with one application; nothing sent yet. */
  async person(o: PersonOptions = {}): Promise<Person> {
    const n = this.w.nextPerson();
    const lane = o.lane ?? 'warm';
    const title = o.title ?? 'Sales Advisor';
    const phone = o.same?.phone ?? `9199993${String(n).padStart(5, '0')}`;
    const r = await this.one(`select * from _wi.app($1, $2, $3, $4, $5, $6)`,
      [`wi${n}`, title, phone, lane, o.same?.cand ?? null, o.state === undefined ? 'eligible' : o.state]);
    // As old as the scene, not as the wall clock (N53 compares the cycle with the time of our question).
    if (r.eng) await this.w.db.query('update screening_v2.phone_engagements set created_at = $2 where id = $1', [r.eng, this.now.toISOString()]);
    return { eng: String(r.eng), link: String(r.link), cand: String(r.cand), phone, lane, title };
  }

  /** The person after Christy's first message went out (the real planner and sender). */
  async asked(o: PersonOptions = {}): Promise<Person> {
    // One first message per number and day: the second application is asked the next morning at 11.
    if (o.same) this.at(`${new Date(this.now.getTime() + 330 * 60_000 + 86_400_000).toISOString().slice(0, 10)} 11:00`);
    const p = await this.person(o);
    await this.tick();
    const sent = await this.one(`select count(*)::int as n from screening_v2.whatsapp_messages where engagement_id = $1 and status = 'sent'`, [p.eng]);
    if (sent.n !== 1) {
      const why: Row[] = [await this.one(`select screening_v2.whatsapp_warm_in_force($2, $3) as in_force, screening_v2.whatsapp_warm_hold($3) as hold, screening_v2.whatsapp_row_ready($1, $3, false) as ready,
        screening_v2.phone_route_verdict($1, 'initial', $3) as route, screening_v2.phone_whatsapp_gate($1, 'initial', $3) as gate`, [p.eng, p.link, this.now.toISOString()]), ...await this.all(`select purpose, status, reply_code, to_jsonb(m) ->> 'error_code' as err from screening_v2.whatsapp_messages m where engagement_id = $1`, [p.eng])];
      throw new Error(`no first message sent: ${JSON.stringify(why)}`);
    }
    this.fresh();
    return p;
  }

  /** The person invited by Lexy for the AI interview (the real request, planner and sender). */
  async invited(o: { same?: Person; title?: string } = {}): Promise<Person> {
    // One first message per number and day.
    if (o.same) this.at(`${new Date(this.now.getTime() + 330 * 60_000 + 86_400_000).toISOString().slice(0, 10)} 11:00`);
    const p = await this.person({ ...(o.same ? { same: o.same } : {}), title: o.title ?? 'Account Executive', state: null });
    const n = this.w.nextPerson();
    await this.w.db.query(`update screening_v2.ashby_application_links set external_application_id = _wl.uid(71, $2::int)::text, external_candidate_id = _wl.uid(72, $2::int)::text where id = $1`, [p.link, n]);
    await this.w.db.query(`update screening_v2.whatsapp_control set lexy_manual_on = true, lexy_ever_on_at = coalesce(lexy_ever_on_at, $1::timestamptz) where control_key = 'default'`, [this.now.toISOString()]);
    const r = await this.one(`select _wl.req($1::uuid, $2::timestamptz) as r`, [p.link, this.now.toISOString()]);
    if (r.r !== 'queued') throw new Error(`invite not queued: ${String(r.r)}`);
    this.advance(2);
    await this.tick();
    const inv = await this.one(`select status from screening_v2.whatsapp_messages m join screening_v2.whatsapp_lexy_invites i on i.thread_id = m.thread_id where i.application_link_id = $1 and m.purpose = 'lexy_invite'`, [p.link]);
    if (inv.status !== 'sent') throw new Error(`invite not sent: ${JSON.stringify(await this.invite(p))}`);
    this.fresh();
    return { ...p, lane: 'lexy' };
  }

  // ── The candidate ────────────────────────────────────────────────────────────────────────────

  private async post(from: string, messages: Row[]): Promise<void> {
    this.lastPost = messages;
    this.trace.push(`${clock(this.now)} THEY ${JSON.stringify(messages.map((m) => (m.text as { body?: string } | undefined)?.body ?? m.interactive ?? m.button ?? m.reaction ?? m.type))}`);
    const body = metaInboundBody(PHONE_ID, from, {}) as { entry: { changes: { value: { messages: Row[] } }[] }[] };
    body.entry[0]!.changes[0]!.value.messages = messages.map((m) => ({ from, ...m }));
    const raw = JSON.stringify(body);
    const app = express();
    app.use('/wa', createWhatsappWebhookRouter({
      config: () => loadWhatsappConfig(this.env), store: () => this.store, clock: () => this.now,
      wakeDue: () => { this.dialWakes += 1; }, wakeChat: () => undefined, wakeSender: () => undefined,
      ...({ wakeChatLater: () => undefined } as Row),
    }));
    const r = await request(app).post('/wa/webhook').set('content-type', 'application/json').set('x-hub-signature-256', signMetaWebhook(raw, SECRET)).send(raw);
    if (r.status !== 200) throw new Error(`webhook ${r.status}: ${errors.join(' | ')}`);
  }
  private msg(m: Row, at: Date = this.now): Row {
    this.seq += 1;
    return { id: `wamid.in.${this.seq}`, timestamp: String(Math.floor(at.getTime() / 1000)), ...m };
  }
  /** Type a message now (`at`: Meta's own time when it was typed earlier than it arrives). */
  async says(p: Person, text: string, o: { at?: Date; quote?: Shown } = {}): Promise<void> {
    await this.post(p.phone, [this.msg({ type: 'text', text: { body: text }, ...(o.quote ? { context: { id: o.quote.id } } : {}) }, o.at)]);
  }
  /** Several messages in one delivery from Meta. */
  async saysTogether(p: Person, texts: string[]): Promise<void> {
    await this.post(p.phone, texts.map((t) => this.msg({ type: 'text', text: { body: t } })));
  }
  /** Meta delivers the last webhook once more, the same bytes. */
  async again(p: Person): Promise<void> { await this.post(p.phone, this.lastPost); }
  /** Tap a button of a message on the phone, by its label. */
  // A tap, a file and a reaction come 3 seconds after what they answer: with the same instant, two rows tie on time.
  async taps(p: Person, shown: Shown, label: string): Promise<void> {
    const i = shown.buttons.indexOf(label);
    if (i < 0) throw new Error(`no button "${label}" on: ${shown.text} [${shown.buttons.join(' | ')}]`);
    const inter = shown.raw.type === 'template'
      ? { type: 'button', button: { payload: shown.payloads[i], text: label } }
      : (shown.raw.interactive as Row).type === 'list'
        ? { type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: shown.payloads[i], title: label } } }
        : { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: shown.payloads[i], title: label } } };
    this.advance(3);
    await this.post(p.phone, [this.msg({ ...inter, context: { id: shown.id } })]);
  }
  async sendsMedia(p: Person, type: 'audio' | 'image' | 'document' | 'video' | 'sticker' | 'location' | 'contacts' | 'unsupported' | 'edit'): Promise<void> {
    this.advance(3);
    await this.post(p.phone, [this.msg({ type, [type]: { id: 'media-invented' } })]);
  }
  async reacts(p: Person, shown: Shown, emoji: string): Promise<void> {
    this.advance(3);
    await this.post(p.phone, [this.msg({ type: 'reaction', reaction: { message_id: shown.id, emoji } })]);
  }

  // ── Time and the loops ───────────────────────────────────────────────────────────────────────

  advance(seconds: number): void { this.now = new Date(this.now.getTime() + seconds * 1000); }
  at(v: string): void {
    const t = ist(v);
    if (t.getTime() < this.now.getTime()) throw new Error('time goes forward only');
    this.now = t;
  }
  /** One pass of every loop: the sender, the chat, the reconcile. */
  async tick(): Promise<void> { await this.runtime.tickAll(); }
  /** Some seconds pass with the loops running (every 5 seconds, and at the end); then what the phone showed. */
  async wait(seconds = 12): Promise<Shown[]> {
    let left = seconds;
    while (left > 0) {
      const step = Math.min(5, left);
      this.advance(step);
      left -= step;
      await this.tick();
    }
    this.advance(0.4);
    await this.tick();
    return this.fresh();
  }
  /** What the phone showed since the last look (blue ticks are left out, see `ticks`). */
  fresh(): Shown[] {
    const out = this.shown().slice(this.seen);
    this.seen += out.length;
    for (const o of out) this.trace.push(`${clock(this.now)} WE   ${o.text} ${o.buttons.length > 0 ? `[${o.buttons.slice(0, 4).join(' | ')}]` : ''}`);
    return out;
  }
  shown(): Shown[] {
    let id = 0;
    const out: Shown[] = [];
    for (const q of this.w.meta.requests) {
      const b = q.body as Row;
      id += 1;
      if (b.status === 'read') continue;
      const s: Shown = { to: String(b.to), text: '', buttons: [], payloads: [], id: this.w.meta.ids[this.w.meta.ids.length - this.w.meta.requests.length + id - 1] ?? '', raw: b };
      if (b.type === 'text') s.text = (b.text as { body: string }).body;
      else if (b.type === 'template') {
        const t = b.template as { name: string; components: { type: string; parameters: { payload?: string }[] }[] };
        s.template = t.name;
        s.text = `[${t.name}]`;
        const labels: Record<string, string> = { yes: 'Yes, call me', no: 'Not interested', now: 'Call me now', tomorrow: 'Call me tomorrow', stop: "Don't call me" };
        for (const c of t.components.filter((x) => x.type === 'button')) {
          const pl = c.parameters[0]?.payload;
          if (typeof pl !== 'string') continue;
          s.payloads.push(pl);
          s.buttons.push(labels[pl.split(':')[1]!] ?? pl.split(':')[1]!);
        }
      } else {
        const i = b.interactive as { type: string; body: { text: string }; action: { buttons?: { reply: { id: string; title: string } }[]; sections?: { title: string; rows: { id: string; title: string }[] }[] } };
        s.text = i.body.text;
        for (const x of i.action.buttons ?? []) { s.buttons.push(x.reply.title); s.payloads.push(x.reply.id); }
        for (const sec of i.action.sections ?? []) for (const r of sec.rows) { s.buttons.push(`${sec.title} ${r.title}`); s.payloads.push(r.id); }
      }
      out.push(s);
    }
    return out;
  }
  /** The blue ticks and typing calls. */
  ticks(): Row[] { return this.w.meta.requests.map((q) => q.body as Row).filter((b) => b.status === 'read'); }

  // ── The model ────────────────────────────────────────────────────────────────────────────────

  model(m: Model): void { this.w.model.model = m; }
  /** The next n model calls fail; a call that gets a 500 is asked up to three times, so three requests each. */
  modelFails(n: number): void { this.w.model.fail = n * 3; }
  get turns(): ModelTurn[] { return this.w.model.turns; }

  // ── The database ─────────────────────────────────────────────────────────────────────────────

  async thread(p: Person): Promise<Row> {
    return p.lane === 'lexy'
      ? this.one(`select t.* from screening_v2.whatsapp_threads t join screening_v2.whatsapp_lexy_invites i on i.thread_id = t.id where i.application_link_id = $1`, [p.link])
      : this.one(`select * from screening_v2.whatsapp_threads where application_link_id = $1 and lane <> 'lexy'`, [p.link]);
  }
  async invite(p: Person): Promise<Row> { return this.one(`select * from screening_v2.whatsapp_lexy_invites where application_link_id = $1`, [p.link]); }
  async cycle(p: Person): Promise<Row> { return this.one(`select * from screening_v2.phone_engagements where application_link_id = $1 order by cycle_number desc limit 1`, [p.link]); }
  async booking(p: Person): Promise<string | null> {
    const r = await this.one(`select to_char(starts_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') as at from screening_v2.phone_appointments where engagement_id = $1 and status in ('scheduled','confirmed')`, [p.eng]);
    return typeof r.at === 'string' ? r.at : null;
  }
  async codes(p: Person): Promise<string[]> {
    const t = await this.thread(p);
    return (await this.all(`select coalesce(reply_code, purpose) as c from screening_v2.whatsapp_messages where thread_id = $1 order by created_at, id`, [t.id])).map((r) => String(r.c));
  }
  async waiting(p: Person): Promise<number> {
    const t = await this.thread(p);
    return Number((await this.one(`select count(*)::int as n from screening_v2.whatsapp_chat_messages where thread_id = $1 and awaiting`, [t.id])).n);
  }
  async flagged(p: Person): Promise<boolean> { return (await this.thread(p)).needs_team === true; }
  async suppressed(p: Person): Promise<boolean> {
    return Number((await this.one(`select count(*)::int as n from screening_v2.phone_suppressions where candidate_id = $1`, [p.cand])).n) > 0;
  }

  /** Would the phone ring at `at` (default now)? Asked of the dialler's own reads, gate and admission. */
  async call(p: Person, at: Date = this.now): Promise<Call> {
    const t = at.toISOString();
    const in_ = async (fn: string, extra = '') => (await this.one(`select exists (select 1 from screening_v2.${fn}($1, 200, 30${extra}) d where d.id = $2) as y`, [t, p.eng])).y === true;
    const list = (await in_('list_phone_wa_tap_due')) ? 'tap' as const
      : (await in_('list_phone_wa_book_due')) ? 'book' as const
        : (await in_('list_phone_due')) ? 'due' as const : null;
    const kind = list === 'book' ? 'scheduled' : 'initial';
    const gate = String((await this.one(`select screening_v2.phone_whatsapp_gate($1, $2, $3) as g`, [p.eng, kind, t])).g);
    await this.w.db.exec('savepoint dial');
    let admit: string;
    try {
      const a = (await this.one(`select screening_v2.admit_phone_attempt($1, $2, 'wi', 5, $3) as a`, [p.eng, kind, t])).a as Row;
      admit = String(a.reason ?? a.status);
    } catch (e) {
      admit = `error ${(e as Error).message}`;
    }
    await this.w.db.exec('rollback to savepoint dial');
    return { list, gate, admit, rings: list !== null && admit === 'ok' };
  }
  /** The first quarter hour from now to `until` at which the phone would ring; null = never. */
  async ringsBefore(p: Person, until: string, stepMinutes = 30): Promise<string | null> {
    for (let t = this.now.getTime(); t <= ist(until).getTime(); t += stepMinutes * 60_000) {
      const c = await this.call(p, new Date(t));
      if (c.rings) return new Date(t + 330 * 60_000).toISOString().slice(0, 16).replace('T', ' ');
    }
    return null;
  }

  /** The dialler places the call now: admitted, ringing (a live attempt with a lease). */
  async rings(p: Person, kind = 'initial', leaseSeconds = 3600): Promise<string> {
    const a = (await this.one(`select screening_v2.admit_phone_attempt($1, $2, 'wi', $4, $3) as a`, [p.eng, kind, this.now.toISOString(), leaseSeconds])).a as Row;
    if (a.status !== 'ok') throw new Error(`dial refused: ${JSON.stringify(a)}`);
    return String(a.attempt_id);
  }
  /** The screening call took place: the cycle is completed. */
  async screened(p: Person, state = 'completed'): Promise<void> {
    await this.w.db.query(`update screening_v2.phone_call_attempts set state = 'ended', outcome_class = 'completed_call', ended_at = $2, lease_owner = null, lease_expires_at = null where engagement_id = $1 and state not in ('ended','abandoned')`, [p.eng, this.now.toISOString()]).catch(async () => undefined);
    if (state === 'abandoned_no_answer') await this.w.db.query(`update screening_v2.phone_engagements set state = 'dialing' where id = $1`, [p.eng]);
    await this.w.db.query(`update screening_v2.phone_engagements set state = $2, terminal_at = $3, updated_at = $3 where id = $1`, [p.eng, state, this.now.toISOString()]);
  }
  /** The same person on the newest round of the application (a message after the calls are over opens one, 0268). */
  async newRound(p: Person): Promise<Person> {
    const r = await this.one('select id from screening_v2.phone_engagements where application_link_id = $1 order by cycle_number desc limit 1', [p.link]);
    return { ...p, eng: String(r.id) };
  }
  /** A call that nobody answered, `minutesAgo` ago. */
  async missedCall(p: Person, minutesAgo = 5): Promise<void> {
    const at = new Date(this.now.getTime() - minutesAgo * 60_000).toISOString();
    await this.w.db.query(`select _wb.attempt($1::uuid, $2::timestamptz, 'ended', 'no_answer', false)`, [p.eng, at]);
  }
  /** A TA types a reply to this chat from HIKU (stored and sent like the real one). */
  async staffWrites(p: Person, text: string): Promise<void> {
    const t = await this.thread(p);
    const now = this.now.toISOString();
    const c = await this.one(`insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at) values ($1, 'out', 'text', $2, $3) returning id`, [t.id, text, now]);
    await this.w.db.query(`insert into screening_v2.whatsapp_messages (thread_id, purpose, reply_code, status, chat_message_id, recipient_sha256, ist_date, created_at, status_at) values ($1, 'reply', 'staff', 'queued', $2, $4, ($3::timestamptz at time zone 'Asia/Kolkata')::date, $3, $3)`, [t.id, c.id, now, t.recipient_sha256]);
    await this.tick();
  }
}
