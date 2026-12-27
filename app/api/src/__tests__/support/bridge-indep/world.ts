/**
 * A small world for the independent tests of the inbound bridge: a database that behaves like the SQL
 * functions of the inbound migration, a voice platform, the sleeping server, and an HTTP client that signs
 * like the phone provider. Everything runs on the fake clock; every part can be slow, hang, fail or lie.
 * All numbers, keys and passwords are made up.
 */
import { createHash } from 'node:crypto';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { vi } from 'vitest';
import { createInboundRooms } from '../../../integrations/livekit-phone-inbound/bridge/room.js';
import type { PhoneInboundServer, WaitOutcome } from '../../../integrations/livekit-phone-inbound/server/index.js';
import { loadPhoneInboundConfig, loadPlivoCallbackConfig } from '../../../integrations/plivo-callback/config.js';
import { createInboundCallStore } from '../../../integrations/plivo-callback/inbound-store.js';
import { createInboundCalls } from '../../../integrations/plivo-callback/inbound.js';
import { createPlivoCallbackRouter } from '../../../integrations/plivo-callback/router.js';
import { createPlivoCallbackStore } from '../../../integrations/plivo-callback/stores.js';
import { plivoV3Signature } from '../../../integrations/plivo-phone/verify.js';
import { createLogger } from '../../../lib/logger.js';

export const KEY = 'indep_key_0123456789_abcdefghijklmnopqrstuvwxyz';
export const BASE = 'https://hooks.example.test/api/integrations/plivo-callback';
export const TOKEN = 'indep-auth-token-0123456789';
export const SIP_USER = 'indepuser7';
export const SIP_PASSWORD = 'IndepPassword0123456789';
export const SIP_SUB = 'indepsub42';
export const CALLER = '919000000001';
export const OUR_LINE = '918000000009';
/** 11:00 in India. */
export const DAY = Date.parse('2026-12-28T05:30:00.000Z');
export const digestOf = (plus: string): string => createHash('sha256').update(plus).digest('hex');
let serial = 0;
export const newId = (): string => {
  serial += 1;
  return createHash('sha256').update(`id-${serial}`).digest('hex')
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5');
};

export const goodEnv = (over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
  PLIVO_CALLBACK_ENABLED: 'on', PLIVO_CALLBACK_URL_KEY: KEY, PLIVO_CALLBACK_BASE_URL: BASE, PLIVO_AUTH_TOKEN: TOKEN,
  LIVEKIT_URL: 'wss://voice.example.test', LIVEKIT_API_KEY: 'indep-lk-key', LIVEKIT_API_SECRET: 'indep-lk-secret',
  PHONE_INBOUND_BOT_ENABLED: 'on', PHONE_INBOUND_AUDIENCE: 'pilot', PHONE_INBOUND_ALLOW_DIGESTS: digestOf(`+${CALLER}`),
  PHONE_INBOUND_SIP_USER: SIP_USER, PHONE_INBOUND_SIP_PASSWORD: SIP_PASSWORD, LIVEKIT_SIP_SUBDOMAIN: SIP_SUB,
  ...over,
});

// ── faults ───────────────────────────────────────────────────────────────────────────────────
/** What a dependency does: `hang` never settles; `late` does its work after that many ms; `give` lies. */
export interface Fault { hang?: boolean; late?: number; replyLate?: number; fail?: boolean; throws?: boolean; give?: unknown }
export class Faults {
  private readonly on = new Map<string, Fault>();
  readonly calls: Array<{ name: string; args: unknown; at: number }> = [];
  set(name: string, fault: Fault): void { this.on.set(name, fault); }
  clear(name?: string): void { if (name === undefined) this.on.clear(); else this.on.delete(name); }
  count(name: string): number { return this.calls.filter((c) => c.name === name).length; }
  async run<T>(name: string, args: unknown, work: () => T): Promise<T> {
    this.calls.push({ name, args, at: Date.now() });
    const f = this.on.get(name) ?? {};
    if (f.throws) throw new Error(`secret detail of ${name} ${JSON.stringify(args)}`);
    if (f.hang) return new Promise<T>(() => {});
    if (f.late !== undefined) await new Promise((r) => { setTimeout(r, f.late); });
    if (f.fail) throw new Error(`secret detail of ${name} ${JSON.stringify(args)}`);
    if ('give' in f) return f.give as T;
    const out = work();
    if (f.replyLate !== undefined) await new Promise((r) => { setTimeout(r, f.replyLate); });
    return out;
  }
}

// ── the voice platform ───────────────────────────────────────────────────────────────────────
export interface Person { identity: string; kind: number; attributes?: Record<string, string> }
export class Voice {
  readonly rooms = new Map<string, { createdAt: number; people: Person[]; metadata: string }>();
  readonly dispatches: Array<{ room: string; agent: string; metadata: string; at: number }> = [];
  readonly deleted: Array<{ room: string; at: number }> = [];
  /** How long after the dispatch the bot is in the room; null: it never comes. */
  joinMs: number | null = 1_000;
  private bots = 0;
  constructor(readonly f: Faults) {}
  private make(name: string, metadata = ''): { createdAt: number; people: Person[]; metadata: string } {
    let room = this.rooms.get(name);
    if (!room) this.rooms.set(name, room = { createdAt: Date.now(), people: [], metadata });
    return room;
  }
  add(name: string, person: Person): void { this.make(name).people.push(person); }
  leave(name: string, kind: number): void {
    const room = this.rooms.get(name);
    if (room) room.people = room.people.filter((p) => p.kind !== kind);
  }
  bot(name: string, agent = 'phone-inbound'): void {
    this.bots += 1;
    this.add(name, { identity: `agent-${this.bots}`, kind: 4, attributes: { 'lk.agent.name': agent } });
  }
  readonly client = {
    createRoom: (o: { name: string; metadata: string }) => this.f.run('room.create', o, () => { this.make(o.name, o.metadata); }),
    updateRoomMetadata: (name: string, metadata: string) => this.f.run('room.metadata', { name, metadata }, () => { this.make(name).metadata = metadata; }),
    listParticipants: (name: string) => this.f.run('room.list', { name }, () => {
      const room = this.rooms.get(name);
      if (!room) throw Object.assign(new Error('gone'), { code: 'not_found' });
      return room.people.map((p) => ({ ...p }));
    }),
  };
  readonly dispatch = {
    createDispatch: (room: string, agent: string, o?: { metadata?: string }) => this.f.run('room.dispatch', { room, agent, metadata: o?.metadata }, () => {
      this.make(room);
      this.dispatches.push({ room, agent, metadata: o?.metadata ?? '', at: Date.now() });
      if (this.joinMs !== null) setTimeout(() => { if (this.rooms.has(room)) this.bot(room, agent); }, this.joinMs);
    }),
  };
  readonly admin = {
    listRooms: () => this.f.run('room.listAll', {}, () => [...this.rooms].map(([name, r]) => ({ name, createdAtMs: r.createdAt, participants: r.people.length }))),
    deleteRoom: (name: string) => this.f.run('room.delete', { name }, () => {
      if (!this.rooms.delete(name)) throw Object.assign(new Error('gone'), { code: 'not_found' });
      this.deleted.push({ room: name, at: Date.now() });
    }),
  };
}

// ── the server that sleeps until a call comes ────────────────────────────────────────────────
export class Sleeper {
  holder: string | null = null;
  registeredFor: string | null = null;
  registerMs: number | null = 1_200;
  digests: string[] = [];
  configured = true;
  readonly claims: string[] = [];
  readonly returned: string[] = [];
  constructor(readonly f: Faults) {}
  claim(call: string): boolean {
    if (this.holder === call) return true;
    if (this.holder !== null) return false;
    this.holder = call;
    this.claims.push(call);
    if (this.registerMs !== null) setTimeout(() => { if (this.holder === call) this.registeredFor = call; }, this.registerMs);
    return true;
  }
  free(call: string): void {
    if (this.holder !== call) return;
    this.holder = null;
    this.registeredFor = null;
    this.returned.push(call);
  }
  readonly port: PhoneInboundServer = Object.defineProperty({
    configured: true,
    take: (call: string, from: string | null) => this.f.run('server.take', { call, from }, () =>
      (this.claim(call) ? { claimed: true as const } : { claimed: false as const, reason: 'busy' as const })),
    waitRegistered: (call: string, untilMs: number) => this.f.run('server.wait', { call, untilMs }, () => null).then(async (given) => {
      if (given !== null) return given as WaitOutcome;
      for (;;) {
        if (this.holder !== call) return 'lost' as const;
        if (this.registeredFor === call) return 'registered' as const;
        const left = untilMs - Date.now();
        if (left <= 0) return 'timeout' as const;
        await new Promise((r) => { setTimeout(r, Math.min(100, left)); });
      }
    }),
    release: (call: string) => this.f.run('server.release', { call }, () => { this.free(call); }),
    pilotDigests: () => this.digests,
  }, 'configured', { get: () => this.configured }) as PhoneInboundServer;
}

// ── the database ─────────────────────────────────────────────────────────────────────────────
interface Attempt { id: string; state: string; answeredAt: number | null; endedAt: number | null; ends: string[]; engagement: string; kind: string }
interface Call { uuid: string; route: string; greeting: string; attempt: Attempt | null; session: string | null; barrier: number | null; from: string | null }
const LIVE = ['admitted', 'ringing', 'answered_unclassified', 'human', 'machine'];
export class Database {
  readonly calls = new Map<string, Call>();
  readonly attempts: Attempt[] = [];
  /** `+91...` numbers with a screening that may be put through. */
  readonly known = new Set<string>([`+${CALLER}`]);
  botOn = true;
  maxLive = 1;
  existingSession: string | null = null;
  /** What the newest attempt of a session is when no call row names it (an outbound call). */
  readonly otherSessions = new Map<string, { kind: string; state: string; ended_at: string | null }>();
  constructor(readonly f: Faults, readonly server: Sleeper) {}

  private base(a: Record<string, unknown>): { row: Call; replay: boolean } {
    const uuid = a.p_call_uuid as string;
    const old = this.calls.get(uuid);
    if (old) return { row: old, replay: true };
    const row: Call = { uuid, route: 'recorded', greeting: 'open', attempt: null, session: null, barrier: null, from: a.p_from as string | null };
    this.calls.set(uuid, row);
    return { row, replay: false };
  }
  private end(attempt: Attempt, reason: string): { status: string; room_name: string | null } {
    if (attempt.answeredAt !== null) return { status: 'answered', room_name: null };
    const row = [...this.calls.values()].find((c) => c.attempt === attempt);
    const room = row?.session ? `phone-${row.session}` : null;
    if (attempt.state !== 'admitted') return { status: 'already_ended', room_name: room };
    attempt.state = 'abandoned';
    attempt.endedAt = Date.now();
    attempt.ends.push(reason);
    if (row) { row.route = 'recorded'; row.greeting = 'open'; }
    return { status: 'ended', room_name: room };
  }
  private readonly fns: Record<string, (a: Record<string, unknown>) => unknown> = {
    phone_callback_answer: (a) => {
      const { row, replay } = this.base(a);
      return { status: 'ok', greeting: row.greeting, replay };
    },
    phone_callback_digits: () => ({ status: 'ok', say: 'press1', outcome: 'stamped' }),
    phone_callback_hangup: () => 'ok',
    phone_inbound_answer: (a) => {
      const { row, replay } = this.base(a);
      const recorded = (extra: object = {}) => ({ status: 'ok', replay, route: 'recorded', greeting: row.greeting, bot_fallback: null, ...extra });
      const bot = (session: string | null) => ({ status: 'ok', replay, route: 'bot', greeting: 'open', attempt_id: row.attempt!.id, epoch: 1,
        engagement_id: row.attempt!.engagement, candidate_id: newId(), role_id: newId(), existing_session_id: session });
      if (replay) {
        if (row.route !== 'bot') return recorded();
        if (row.barrier === null) {
          const end = this.end(row.attempt!, 'replay');
          if (end.status !== 'answered') {
            this.server.free(row.uuid);
            return recorded({ bot_fallback: 'replay', room_name: end.room_name });
          }
        }
        if (!LIVE.includes(row.attempt!.state)) { this.server.free(row.uuid); return recorded(); }
        return bot(row.session);
      }
      const from = a.p_from as string | null;
      if (!this.botOn) return recorded({ bot_fallback: 'sql_stop' });
      if (a.p_audience !== 'all' && !(from !== null && (a.p_allow_digests as string[]).includes(digestOf(from)))) return recorded();
      if (from === null || !this.known.has(from)) return a.p_unknown_clips ? { status: 'ok', replay, route: 'unknown_clips', greeting: 'open' } : recorded();
      if (this.attempts.filter((t) => t.kind === 'inbound' && LIVE.includes(t.state)).length >= this.maxLive) return recorded({ bot_fallback: 'capacity' });
      if (!this.server.claim(row.uuid)) return recorded({ bot_fallback: 'server' });
      row.attempt = { id: newId(), state: 'admitted', answeredAt: null, endedAt: null, ends: [], engagement: newId(), kind: 'inbound' };
      this.attempts.push(row.attempt);
      row.route = 'bot';
      return bot(this.existingSession);
    },
    phone_inbound_set_session: (a) => {
      const row = this.calls.get(a.p_call_uuid as string);
      if (!row || row.route !== 'bot' || !LIVE.includes(row.attempt!.state)) return { status: 'not_live' };
      row.session = a.p_session_id as string;
      return { status: 'ok' };
    },
    phone_inbound_mark_barrier: (a) => {
      const row = this.calls.get(a.p_call_uuid as string);
      if (!row || row.route !== 'bot' || !LIVE.includes(row.attempt!.state)) return { status: 'not_live' };
      row.barrier ??= Date.now();
      return { status: 'ok' };
    },
    phone_inbound_mark_bridged: () => ({ status: 'ok' }),
    phone_inbound_bot_lost: (a) => ({ status: this.calls.get(a.p_call_uuid as string)?.attempt ? 'ok' : 'not_found' }),
    end_phone_inbound_attempt_for_call: (a) => {
      const row = this.calls.get(a.p_call_uuid as string);
      return row?.attempt ? this.end(row.attempt, a.p_reason as string) : { status: 'not_found', room_name: null };
    },
    phone_inbound_orphan_read: (a) => (a.p_session_ids as string[]).map((id) => {
      const mine = [...this.calls.values()].filter((c) => c.session === id && c.attempt).at(-1)?.attempt;
      const row = mine ? { kind: mine.kind, state: mine.state, ended_at: mine.endedAt === null ? null : new Date(mine.endedAt).toISOString() }
        : this.otherSessions.get(id);
      return { session_id: id, found: row !== undefined, kind: row?.kind ?? null, state: row?.state ?? null, ended_at: row?.ended_at ?? null };
    }),
  };
  readonly client = {
    rpc: (fn: string, args: Record<string, unknown>) => this.f.run(fn, args, () => ({ data: this.fns[fn]!(args), error: null }))
      .catch((e: unknown) => ({ data: null, error: { message: String(e) } })),
  };
  attemptOf(uuid: string): Attempt { return this.calls.get(uuid)!.attempt!; }
  sessionOf(uuid: string): string { return this.calls.get(uuid)!.session!; }
}

// ── everything together, behind real HTTP ────────────────────────────────────────────────────
const realTimeout = globalThis.setTimeout;
const realTick = (ms = 1): Promise<void> => new Promise((r) => { realTimeout(r, ms); });
export interface Reply { status: number; body: string; type: string; afterMs: number }
export interface Send { key?: string; sign?: 'good' | 'none' | 'wrong' | { address?: string; token?: string }; raw?: string; method?: string }

export class World {
  readonly faults: Faults;
  readonly voice: Voice;
  readonly server: Sleeper;
  readonly db: Database;
  readonly rooms;
  readonly calls;
  env: NodeJS.ProcessEnv;
  private http: Server | undefined;
  private requests = 0;
  private sent = 0;
  private readonly read = new Set<string>();

  constructor(env: Record<string, string | undefined> = {}, readonly audio: { usable: (key?: string) => boolean } = { usable: () => false }, shared?: World) {
    this.faults = shared?.faults ?? new Faults();
    this.voice = shared?.voice ?? new Voice(this.faults);
    this.server = shared?.server ?? new Sleeper(this.faults);
    this.db = shared?.db ?? new Database(this.faults, this.server);
    this.env = goodEnv(env);
    const inbound = loadPhoneInboundConfig(this.env);
    const logger = createLogger('phone-inbound');
    const note = (code: string): void => logger.info('unknown_event', { error_category: code });
    const step = (name: string, ms: number): void => logger.info('unknown_event', { error_type: 'phone_inbound_step', error_category: name, duration_sec: Math.round(ms) / 1_000 });
    const store = createInboundCallStore(this.db.client as never);
    this.rooms = createInboundRooms({
      sessions: { ensureSession: (i) => this.faults.run('session', i, () => i.existingSessionId ?? newId()) },
      calls: store, rooms: this.voice.client, dispatch: this.voice.dispatch, admin: this.voice.admin,
      agentName: inbound.agentName || 'phone-inbound', step, note,
    });
    this.calls = createInboundCalls({ server: this.server.port, store, rooms: this.rooms, note, step });
  }
  /** Another API machine: its own memory, the same database, voice platform and server. */
  twin(): World { return new World({}, this.audio, this); }
  app(inbound: { load?: () => Promise<never> } = {}): express.Express {
    const app = express();
    app.use((req, res, next) => {
      this.requests += 1;
      // Read to its end, or answered without being read.
      const read = (): void => { this.read.add(String(req.headers['x-test-request'])); };
      req.once('end', read);
      res.once('finish', read);
      const at = Date.now();
      const write = res.writeHead.bind(res) as (...a: unknown[]) => unknown;
      (res as { writeHead: unknown }).writeHead = (...a: unknown[]) => { res.setHeader('x-after-ms', String(Date.now() - at)); return write(...a); };
      next();
    });
    app.use('/api/integrations/plivo-callback', createPlivoCallbackRouter({
      config: loadPlivoCallbackConfig(this.env), store: createPlivoCallbackStore(this.db.client as never), clock: () => new Date(),
      audio: this.audio, inbound: { config: loadPhoneInboundConfig(this.env), ...(inbound.load ? inbound : { calls: this.calls }) },
    }));
    return app;
  }
  async start(app = this.app()): Promise<void> {
    this.http = app.listen(0, '127.0.0.1');
    await new Promise((r) => { this.http!.once('listening', r as never); });
  }
  async stop(): Promise<void> {
    this.http?.closeAllConnections();
    await new Promise((r) => { this.http ? this.http.close(r as never) : r(null); });
  }
  /** Waits in real time, however busy this computer is, at most ten seconds. */
  async until(what: () => boolean): Promise<void> {
    for (const from = performance.now(); !what();) {
      if (performance.now() - from > 10_000) throw new Error('it did not happen');
      await realTick();
    }
  }
  /**
   * Sends one signed request; resolves when THIS request is with the router, whatever else is on its way: only
   * then may the fake clock move, or be compared with anything. The clock must be moved on by `run`.
   */
  async post(route: string, fields: Record<string, string>, o: Send = {}): Promise<{ readonly reply: Promise<Reply>; readonly done: () => Reply | undefined }> {
    const key = o.key ?? KEY;
    const nonce = `n${this.requests}`;
    const sign = o.sign ?? 'good';
    const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', connection: 'close', 'x-test-request': String(this.sent += 1) };
    if (sign !== 'none') {
      const s = typeof sign === 'object' ? sign : {};
      headers['x-plivo-signature-v3-nonce'] = nonce;
      headers['x-plivo-signature-v3'] = sign === 'wrong' ? 'A'.repeat(43) + '='
        : plivoV3Signature(s.token ?? TOKEN, s.address ?? `${BASE}/${key}/${route}`, fields, nonce);
    }
    const body = o.raw ?? new URLSearchParams(fields).toString();
    let got: Reply | undefined;
    const reply = new Promise<Reply>((resolve, reject) => {
      const req = httpRequest({ port: (this.http!.address() as AddressInfo).port, host: '127.0.0.1', method: o.method ?? 'POST',
        path: `/api/integrations/plivo-callback/${key}/${route}`, headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) } }, (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => {
          got = { status: res.statusCode ?? 0, body: Buffer.concat(parts).toString(), type: String(res.headers['content-type'] ?? ''), afterMs: Number(res.headers['x-after-ms'] ?? 0) };
          resolve(got);
        });
      });
      req.on('error', reject);
      req.end(body);
    });
    reply.catch(() => {});
    await this.until(() => this.read.has(headers['x-test-request']!));
    await realTick(4);
    return { reply, done: () => got };
  }
  /** Moves the clock on in small steps, letting real sockets breathe between them. */
  async run(ms: number, stepMs = 50): Promise<void> {
    for (let t = 0; t < ms; t += stepMs) await vi.advanceTimersByTimeAsync(Math.min(stepMs, ms - t));
    await realTick(3);
  }
  /** Sends and runs the clock until the reply is there (at most `max` fake ms). */
  async ask(route: string, fields: Record<string, string>, o: Send = {}, max = 20_000): Promise<Reply> {
    const p = await this.post(route, fields, o);
    for (let t = 0; t < max && !p.done(); t += 100) {
      await vi.advanceTimersByTimeAsync(100);
      await realTick(0);
    }
    if (!p.done()) await realTick(20);
    if (!p.done()) throw new Error(`no reply within ${max} ms`);
    return p.reply;
  }
  /** The part of a hang-up where nothing is left to do. */
  async settle(ms = 30_000): Promise<void> { await this.run(ms, 250); }
}
export const answerFields = (callUuid: string, over: Record<string, string> = {}): Record<string, string> => ({
  CallUUID: callUuid, From: CALLER, To: OUR_LINE, Direction: 'inbound', CallStatus: 'ringing', Event: 'StartApp', ...over,
});

// ── a strict reader of XML: anything not well-formed throws ──────────────────────────────────
export interface Tag { name: string; attrs: Record<string, string>; children: Tag[]; text: string }
export function parseXml(xml: string): Tag {
  const unescape = (s: string): string => {
    if (/[<>]/.test(s) || /&(?!(?:amp|lt|gt|quot|apos);)/.test(s) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(s)) throw new Error('bad text in xml');
    return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  };
  const top: Tag = { name: '#', attrs: {}, children: [], text: '' };
  const stack = [top];
  const re = /<(\/?)([A-Za-z]+)((?:\s+[A-Za-z]+="[^"<]*")*)\s*(\/?)>|([^<]+)|(<)/g;
  for (const m of xml.matchAll(re)) {
    const here = stack.at(-1)!;
    if (m[6]) throw new Error('stray <');
    if (m[5] !== undefined) { here.text += unescape(m[5]); continue; }
    if (m[1]) {
      if (stack.length < 2 || here.name !== m[2]) throw new Error('bad nesting');
      stack.pop();
      continue;
    }
    const attrs: Record<string, string> = {};
    for (const a of m[3]!.matchAll(/([A-Za-z]+)="([^"]*)"/g)) {
      if (a[1]! in attrs) throw new Error('attribute twice');
      attrs[a[1]!] = unescape(a[2]!);
    }
    const tag: Tag = { name: m[2]!, attrs, children: [], text: '' };
    here.children.push(tag);
    if (!m[4]) stack.push(tag);
  }
  if (stack.length !== 1 || top.children.length !== 1 || top.text !== '' || top.children[0]!.name !== 'Response') throw new Error('not one Response');
  return top.children[0]!;
}
export const all = (t: Tag, name: string): Tag[] => [...(t.name === name ? [t] : []), ...t.children.flatMap((c) => all(c, name))];

/** What the caller hears. Throws for silence, for a page that is not XML, and for anything but 200. */
export function heard(r: Reply): 'bridge' | 'recorded' | 'goodbye' | 'busy' | 'clips' {
  if (r.status !== 200 || !r.type.startsWith('text/xml')) throw new Error(`not an XML answer: ${r.status} ${r.type}`);
  const x = parseXml(r.body);
  if (all(x, 'Dial').length > 0) return 'bridge';
  if (all(x, 'GetDigits').length > 0) return 'recorded';
  if (all(x, 'Wait').length > 0) return 'clips';
  const hang = all(x, 'Hangup');
  if (hang.length !== 1) throw new Error('neither a message nor an end');
  return hang[0]!.attrs.reason === 'busy' ? 'busy' : 'goodbye';
}
export const useClock = (at = DAY): void => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: at });
};
