/**
 * Ask Hiku pasted pictures (M047) through createApp: the upload route, the read route and the message route with
 * `picture_ids`, on the in-memory stores, the scripted drivers and a scanner double. No model, no database, no network.
 *
 * Covers: the real type read from the bytes (the declared type and the file name ignored); size, pixel and scanner
 * refusals that store nothing; the per-chat waiting cap; the owner-only read (another user, an admin who is not the
 * owner, another chat, a malformed id, an archived chat: the same 404) with the private headers; a message of
 * pictures only and one with text; a forged or foreign picture id; too many, duplicate and oversized sets; idempotent
 * repost; the picture limits on a choices answer; the older step engine's plain sentence; and the continuous engine
 * handing the stored bytes to the run driver.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import { crc32, deflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import type { AuthUser, TokenVerifier } from '../lib/auth.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { setAuditSink } from '../lib/audit.js';
import type { Scanner } from '../lib/malware-scanner.js';
import { MemoryHikuChatStore } from '../lib/hiku/chat-store.js';
import { MemoryHikuStore } from '../lib/hiku/memory-store.js';
import { MemoryHikuPictureStore } from '../lib/hiku/picture-store.js';
import { HIKU_PICTURE_NOTICE, HIKU_PICTURE_TEXT, HIKU_PICTURES_ONLY_BODY } from '../lib/hiku/picture-messages.js';
import { HIKU_PICTURE_MAX_BYTES } from '../lib/hiku/pictures.js';
import { createHikuRuntime, type HikuRuntimeHandle } from '../lib/hiku/runtime.js';
import { ScriptedDriver } from '../lib/hiku/scripted-driver.js';
import { ScriptedTurnDriver } from '../lib/hiku/scripted-turn-driver.js';
import { MemoryHikuSessionStore } from '../lib/hiku/session-store.js';
import { noteWithOrder, tableThreeRows } from '../../scripts/hiku-eval/fixture-pictures.js';

vi.mock('../lib/supabase.js', () => {
  const chain = (): unknown => {
    const value = { data: [], error: null, count: 0 };
    const fn: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'neq', 'in', 'is', 'gt', 'gte', 'lt', 'lte', 'not', 'or', 'order', 'limit', 'range', 'maybeSingle', 'single', 'insert', 'update', 'upsert', 'contains', 'filter', 'match']) fn[m] = () => fn;
    fn.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(value).then(resolve, reject);
    return fn;
  };
  return {
    supabase: { from: vi.fn(() => chain()), rpc: vi.fn(async () => ({ data: null, error: null })), auth: { getUser: vi.fn() }, storage: { from: vi.fn() } },
    RESUME_BUCKET: 'resumes_v2',
  };
});

const AT = String.fromCharCode(64);
const JWT_HEAD = ['hiku', 'picture', 'test', 'bearer'].join('-') + '.' + ['plain', 'words'].join('-');
const ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const INT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const INT2_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const users: Record<string, AuthUser> = {
  [`${JWT_HEAD}-admin`]: { id: ADMIN_ID, email: `dana.admin${AT}example.com`, aal: 'aal2', active: true, appRole: 'admin', orgId: null },
  [`${JWT_HEAD}-int`]: { id: INT_ID, email: `ravi.int${AT}example.com`, aal: 'aal2', active: true, appRole: 'interviewer', orgId: null },
  [`${JWT_HEAD}-int2`]: { id: INT2_ID, email: `mina.int${AT}example.com`, aal: 'aal2', active: true, appRole: 'interviewer', orgId: null },
};
const T = { admin: `${JWT_HEAD}-admin`, int: `${JWT_HEAD}-int`, int2: `${JWT_HEAD}-int2` };
const getUser: TokenVerifier = async (token) => {
  const u = users[token];
  if (!u) return { data: { user: null }, error: { message: 'bad token' } };
  return { data: { user: { id: u.id, email: u.email, app_metadata: { app_role: u.appRole, org_id: u.orgId, active: u.active } } }, error: null };
};

const scanner: Scanner = {
  name: 'test-double',
  async scan(buffer) {
    const text = buffer.toString('latin1');
    if (text.includes('HIKU-TEST-INFECTED')) return { safe: false, status: 'infected', detail: '' };
    if (text.includes('HIKU-TEST-STALE')) return { safe: false, status: 'scanner_signatures_stale', detail: 'clamav db is 9 days old' };
    return { safe: true, status: 'clean', detail: '' };
  },
};

const TABLE = tableThreeRows();
/** A structurally whole PNG whose compressed pixel data (a stored deflate block) holds `marker`, for the scanner double. */
function stampedPng(marker: string): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(8, 0);
  ihdr.writeUInt32BE(8, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.from(marker), { level: 0 })), chunk('IEND', Buffer.alloc(0))]);
}
const stalePicture = (): Buffer => stampedPng('HIKU-TEST-STALE');
const NOTE = noteWithOrder();

interface Built {
  app: express.Express;
  rt: HikuRuntimeHandle;
  mem: MemoryHikuStore;
  pictures: MemoryHikuPictureStore;
  turnDriver: ScriptedTurnDriver;
}
const runtimes: HikuRuntimeHandle[] = [];
const servers: http.Server[] = [];

async function build(opts: { engine?: 'step' | 'continuous'; imageSupport?: boolean; switchOff?: boolean; script?: ConstructorParameters<typeof ScriptedTurnDriver>[0] } = {}): Promise<Built> {
  const mem = new MemoryHikuStore();
  const pictures = new MemoryHikuPictureStore(mem);
  const turnDriver = new ScriptedTurnDriver(opts.script ?? []);
  turnDriver.imageSupport = opts.imageSupport !== false;
  let port = 0;
  const rt = createHikuRuntime({
    env: { HIKU_ENABLED: 'true', HIKU_PILOT_USER_IDS: `${ADMIN_ID},${INT_ID},${INT2_ID}`, ...(opts.switchOff ? {} : { HIKU_PICTURES_ENABLED: 'true' }), ...(opts.engine === 'continuous' ? { HIKU_ENGINE: 'continuous' } : {}) },
    makeStore: () => mem,
    makeChatStore: () => new MemoryHikuChatStore(mem),
    makePictureStore: () => pictures,
    makeDriver: () => new ScriptedDriver([`Reading.\n\n\`\`\`hiku-actions\n${JSON.stringify({ ask: [], tool_calls: [], end_turn: true })}\n\`\`\`\n`]),
    makeTurnDriver: () => turnDriver,
    makeSessionStore: () => new MemoryHikuSessionStore(),
    fetchImpl: (async () => Response.json({ error: 'nope' }, { status: 500 })) as unknown as typeof fetch,
    port: () => port,
    machineId: 'test-machine',
    engineTiming: { renewEveryMs: 1_000, claimRetryMs: 10, cancelPollMs: 0 },
    scanner,
    log: () => undefined,
  })!;
  runtimes.push(rt);
  const app = createApp({ authDeps: { getUser }, hiku: rt }) as express.Express;
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
  servers.push(server);
  return { app, rt, mem, pictures, turnDriver };
}

const as = (r: request.Test, token: string) => r.set('Authorization', `Bearer ${token}`);
const cid = () => crypto.randomUUID();

async function newChat(app: express.Express, token = T.int): Promise<string> {
  const res = await as(request(app).post('/api/hiku/conversations'), token).send({ kind: 'other', title: 'Pictures' });
  expect(res.status).toBe(201);
  return res.body.conversation.id as string;
}

function uploadOnce(app: express.Express, id: string, file: { name?: string; type?: string; body: Buffer | string }, token = T.int) {
  return as(request(app).post(`/api/hiku/conversations/${id}/pictures`), token)
    .attach('file', Buffer.isBuffer(file.body) ? file.body : Buffer.from(file.body, 'utf8'), { filename: file.name ?? 'picture.png', contentType: file.type ?? 'image/png' });
}

/** Many uploads in one test: a fresh limiter store per upload keeps the hourly bucket out of it. */
function upload(...a: Parameters<typeof uploadOnce>) {
  setRateLimitStore(new MemoryRateLimitStore(10_000));
  return uploadOnce(...a);
}

async function waitTurn(b: Built, turnId: string): Promise<string> {
  const end = Date.now() + 10_000;
  for (;;) {
    const state = (await b.mem.getTurn(turnId))?.state;
    if (state && !['queued', 'running'].includes(state)) return state;
    if (Date.now() > end) throw new Error('turn did not finish');
    await new Promise((r) => setTimeout(r, 10));
  }
}

beforeEach(() => {
  setRateLimitStore(new MemoryRateLimitStore(10_000));
  setAuditSink(() => undefined);
});

afterEach(async () => {
  while (runtimes.length) await runtimes.pop()!.stop();
  while (servers.length) {
    const s = servers.pop()!;
    await new Promise<void>((r) => s.close(() => r()));
  }
  vi.restoreAllMocks();
});

describe('POST /api/hiku/conversations/:id/pictures', () => {
  it('reads the real type from the bytes: the declared type and the file name are ignored, a non-picture is refused', async () => {
    const b = await build();
    const id = await newChat(b.app);
    const ok = await upload(b.app, id, { name: 'budget.pdf', type: 'application/pdf', body: TABLE });
    expect(ok.status).toBe(201);
    expect(ok.body.picture).toEqual({ id: expect.any(String), mime: 'image/png', width: 640, height: 280, bytes: TABLE.length });
    const stored = [...b.pictures.pictures.values()][0];
    expect(stored).toMatchObject({ ownerId: INT_ID, conversationId: id, mime: 'image/png', claimedBy: null });
    expect(stored.data.equals(TABLE)).toBe(true);
    for (const body of [
      Buffer.from('just some text, named like a picture'),
      Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n'),
      Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00\xff\xff\xff\x00\x00\x00;'),
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      Buffer.concat([TABLE, Buffer.from('<?php system($_GET[1]); ?>')]),
    ]) {
      const res = await upload(b.app, id, { name: 'screenshot.png', type: 'image/png', body });
      expect(res.status).toBe(422);
      expect(res.body.error).toMatchObject({ code: 'unsupported_picture', message: HIKU_PICTURE_TEXT.unsupported });
    }
    expect(b.pictures.pictures.size).toBe(1);
  });

  it('caps the size, refuses a non-clean scan and stores nothing for any refusal', async () => {
    const b = await build();
    const id = await newChat(b.app);
    const big = await upload(b.app, id, { body: Buffer.concat([TABLE.subarray(0, 33), Buffer.alloc(HIKU_PICTURE_MAX_BYTES + 1)]) });
    expect(big.status).toBe(413);
    expect(big.body.error).toEqual({ code: 'picture_too_large', message: HIKU_PICTURE_TEXT.tooLarge });
    const infected = await upload(b.app, id, { body: stampedPng('HIKU-TEST-INFECTED') });
    expect(infected.status).toBe(422);
    expect(infected.body.error).toEqual({ code: 'not_clean', reason: 'infected', message: HIKU_PICTURE_TEXT.infected });
    expect(b.pictures.pictures.size).toBe(0);
    const twoFiles = await as(request(b.app).post(`/api/hiku/conversations/${id}/pictures`), T.int)
      .attach('file', TABLE, { filename: 'a.png', contentType: 'image/png' }).attach('file', NOTE, { filename: 'b.png', contentType: 'image/png' });
    expect(twoFiles.status).toBe(400);
    const extraField = await as(request(b.app).post(`/api/hiku/conversations/${id}/pictures`), T.int).field('note', 'x').attach('file', TABLE, { filename: 'a.png', contentType: 'image/png' });
    expect(extraField.status).toBe(400);
    const none = await as(request(b.app).post(`/api/hiku/conversations/${id}/pictures`), T.int).send({});
    expect(none.status).toBe(400);
    expect(b.pictures.pictures.size).toBe(0);
  });

  it('at most 8 pictures wait in a chat; the next is refused before its body is read', async () => {
    const b = await build();
    const id = await newChat(b.app);
    for (let i = 0; i < 8; i += 1) expect((await upload(b.app, id, { body: TABLE })).status).toBe(201);
    const ninth = await upload(b.app, id, { body: TABLE });
    expect(ninth.status).toBe(409);
    expect(ninth.body.error).toEqual({ code: 'picture_limit', message: HIKU_PICTURE_TEXT.tooManyWaiting });
  });

  it("another user's chat, a malformed id, an archived chat and a missing runtime", async () => {
    const b = await build();
    const theirs = await newChat(b.app, T.int2);
    expect((await upload(b.app, theirs, { body: TABLE })).status).toBe(404);
    expect((await upload(b.app, theirs, { body: TABLE }, T.admin)).status).toBe(404);
    expect((await upload(b.app, 'not-a-uuid', { body: TABLE })).status).toBe(404);
    const mine = await newChat(b.app);
    await as(request(b.app).post(`/api/hiku/conversations/${mine}/archive`), T.int);
    const archived = await upload(b.app, mine, { body: TABLE });
    expect(archived.status).toBe(409);
    expect(archived.body.error.code).toBe('conversation_archived');
    expect(b.pictures.pictures.size).toBe(0);
    const off = createApp({ authDeps: { getUser } }) as express.Express;
    const res = await uploadOnce(off, cid(), { body: TABLE });
    expect(res.status).toBe(404);
  });

  it('a store that cannot be written (the migration has not run) answers one plain 503 and keeps nothing', async () => {
    const b = await build();
    const id = await newChat(b.app);
    b.pictures.failOn.add('picture_insert');
    const res = await upload(b.app, id, { body: TABLE });
    expect(res.status).toBe(503);
    expect(res.body.error).toEqual({ code: 'pictures_unavailable', message: HIKU_PICTURE_TEXT.unavailable });
  });
});

describe('the switch, the generic scanner answer, expiry and taking a picture back', () => {
  it('S7: off (the default), the page is not offered pictures, uploads and reads answer 404, a message naming pictures is "not available", text works', async () => {
    const b = await build({ switchOff: true });
    const id = await newChat(b.app);
    expect((await upload(b.app, id, { body: TABLE })).status).toBe(404);
    expect((await as(request(b.app).get(`/api/hiku/conversations/${id}/pictures/${cid()}`), T.int)).status).toBe(404);
    expect((await as(request(b.app).delete(`/api/hiku/conversations/${id}/pictures/${cid()}`), T.int)).status).toBe(404);
    const named = await as(request(b.app).post(`/api/hiku/conversations/${id}/messages`), T.int).send({ client_message_id: cid(), picture_ids: [cid()] });
    expect(named.status).toBe(503);
    expect(named.body.error).toEqual({ code: 'pictures_unavailable', message: HIKU_PICTURE_TEXT.unavailable });
    expect(b.mem.messagesOf(id)).toHaveLength(0);
    expect((await as(request(b.app).get('/api/hiku/health'), T.int)).body.pictures_available).toBe(false);
    const text = await as(request(b.app).post(`/api/hiku/conversations/${id}/messages`), T.int).send({ client_message_id: cid(), text: 'hello' });
    expect(text.status).toBe(202);
    await waitTurn(b, text.body.turn_id);
    const on = await build();
    expect((await as(request(on.app).get('/api/hiku/health'), T.int)).body.pictures_available).toBe(true);
  });

  it('a scanner problem is told to the user as one generic answer; what the scanner said stays out of the response', async () => {
    const b = await build();
    const id = await newChat(b.app);
    const res = await upload(b.app, id, { body: stalePicture() });
    expect(res.status).toBe(422);
    expect(res.body.error).toEqual({ code: 'not_clean', reason: 'scanner_error', message: HIKU_PICTURE_TEXT.notScanned });
    expect(JSON.stringify(res.body)).not.toMatch(/signature|clamav|stale/i);
    expect(b.pictures.pictures.size).toBe(0);
  });

  it('S3: pictures nobody sent for an hour are dropped when the chat counts its waiting ones, so they cannot lock it', async () => {
    const b = await build();
    const id = await newChat(b.app);
    for (let i = 0; i < 8; i += 1) expect((await upload(b.app, id, { body: TABLE })).status).toBe(201);
    expect((await upload(b.app, id, { body: TABLE })).status).toBe(409);
    for (const p of b.pictures.pictures.values()) p.createdAtMs -= 61 * 60 * 1000;
    const after = await upload(b.app, id, { body: TABLE });
    expect(after.status).toBe(201);
    expect(b.pictures.pictures.size).toBe(1);
  });

  it('S3: the owner takes back an unsent picture (204); a sent one, another user\'s, another chat\'s and a missing one are the same 404', async () => {
    const b = await build();
    const id = await newChat(b.app);
    const other = await newChat(b.app);
    const unsent = (await upload(b.app, id, { body: TABLE })).body.picture.id as string;
    const sent = (await upload(b.app, id, { body: NOTE })).body.picture.id as string;
    await as(request(b.app).post(`/api/hiku/conversations/${id}/messages`), T.int).send({ client_message_id: cid(), picture_ids: [sent] });
    const del = (cid_: string, pid: string, token = T.int) => as(request(b.app).delete(`/api/hiku/conversations/${cid_}/pictures/${pid}`), token);
    expect((await del(id, sent)).status).toBe(404);
    expect((await del(id, unsent, T.int2)).status).toBe(404);
    expect((await del(id, unsent, T.admin)).status).toBe(404);
    expect((await del(other, unsent)).status).toBe(404);
    expect((await del(id, cid())).status).toBe(404);
    expect((await del(id, 'not-a-uuid')).status).toBe(404);
    expect(b.pictures.pictures.has(unsent)).toBe(true);
    const ok = await del(id, unsent);
    expect(ok.status).toBe(204);
    expect(b.pictures.pictures.has(unsent)).toBe(false);
    expect(b.pictures.pictures.has(sent)).toBe(true);
    expect((await del(id, unsent)).status).toBe(404);
  });

  it('S3: a message whose append failed after the claim lets go of its pictures, but one that WAS stored keeps them', async () => {
    const b = await build();
    const id = await newChat(b.app);
    const a = (await upload(b.app, id, { body: TABLE })).body.picture.id as string;
    const client = cid();
    b.mem.failOn.add('append_message');
    const failed = await as(request(b.app).post(`/api/hiku/conversations/${id}/messages`), T.int).send({ client_message_id: client, picture_ids: [a] });
    expect(failed.status).toBe(500);
    expect(b.pictures.pictures.get(a)?.claimedBy).toBeNull();
    b.mem.failOn.delete('append_message');
    // Retry-then-refused: sent once, then another message names the same picture: refused, and nothing it does can free it.
    const first = await as(request(b.app).post(`/api/hiku/conversations/${id}/messages`), T.int).send({ client_message_id: cid(), picture_ids: [a] });
    expect(first.status).toBe(202);
    await waitTurn(b, first.body.turn_id);
    const second = await as(request(b.app).post(`/api/hiku/conversations/${id}/messages`), T.int).send({ client_message_id: cid(), picture_ids: [a] });
    expect(second.status).toBe(422);
    expect(second.body.error.code).toBe('picture_not_found');
    expect(b.pictures.pictures.get(a)?.claimedBy).not.toBeNull();
  });
});

describe('the pictures router must not touch any other /api/hiku path (Round 3: a router-wide gate took the whole of Ask Hiku down while the switch was off)', () => {
  async function everythingElse(b: Built) {
    const id = await newChat(b.app);
    const get = (path: string, token = T.int) => as(request(b.app).get(`/api/hiku${path}`), token);
    const mine = await get('/mine');
    const attention = await get('/attention');
    const memories = await get('/memories');
    const agents = await get('/my-agents');
    const list = await get('/conversations');
    const one = await get(`/conversations/${id}`);
    const agentOfChat = await get(`/conversations/${id}/agent`);
    const reads = await as(request(b.app).post('/api/hiku/reads/db-query'), T.admin).send({});
    const report = await get('/reports/does-not-exist');
    const health = await get('/health');
    const sent = await as(request(b.app).post(`/api/hiku/conversations/${id}/messages`), T.int).send({ client_message_id: cid(), text: 'hello' });
    const bad = await as(request(b.app).post(`/api/hiku/conversations/${id}/messages`), T.int).send({ client_message_id: cid() });
    if (sent.status === 202) await waitTurn(b, sent.body.turn_id);
    return { mine, attention, memories, agents, list, one, agentOfChat, reads, report, health, sent, bad };
  }

  it.each([['OFF', true], ['ON', false]])('pictures %s: mine, reads, the chat list, a chat and a message send all answer as they always did', async (_name, switchOff) => {
    const b = await build({ switchOff });
    const r = await everythingElse(b);
    expect(r.mine.status).toBe(200);
    expect(r.attention.status).toBe(200);
    expect(r.memories.status).toBe(200);
    expect(r.agents.status).toBe(200);
    expect(r.list.status).toBe(200);
    expect(r.one.status).toBe(200);
    expect(r.agentOfChat.status).toBe(200);
    expect(r.health.status).toBe(200);
    expect(r.sent.status).toBe(202);
    expect(r.bad.status).toBe(422);
    // The reads route has its own switches; what it answers must not depend on the pictures switch (compared below), and
    // an unknown report id is the reports router's own answer, not the pictures gate's bare 404.
    expect(r.report.body).not.toEqual({ error: { code: 'not_found' } });
    expect(r.health.body.pictures_available).toBe(!switchOff);
    // Only the picture paths are gated.
    const id = await newChat(b.app);
    const pic = await as(request(b.app).post(`/api/hiku/conversations/${id}/pictures`), T.int).attach('file', TABLE, { filename: 'a.png' });
    expect(pic.status).toBe(switchOff ? 404 : 201);
  });

  it('the answers of the other routes are the same with the switch on and off', async () => {
    const off = await everythingElse(await build({ switchOff: true }));
    const on = await everythingElse(await build());
    for (const key of ['mine', 'attention', 'memories', 'agents', 'list', 'agentOfChat', 'reads', 'report', 'bad'] as const) {
      expect(off[key].status, key).toBe(on[key].status);
    }
  });
});

describe('GET /api/hiku/conversations/:id/pictures/:pictureId', () => {
  it('answers the owner the stored bytes with private headers, and everyone else the same 404', async () => {
    const b = await build();
    const id = await newChat(b.app);
    const up = await upload(b.app, id, { body: TABLE });
    const pid = up.body.picture.id as string;
    const mine = await as(request(b.app).get(`/api/hiku/conversations/${id}/pictures/${pid}`), T.int).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(mine.status).toBe(200);
    expect((mine.body as Buffer).equals(TABLE)).toBe(true);
    expect(mine.headers['content-type']).toBe('image/png');
    expect(mine.headers['cache-control']).toBe('private, no-store');
    expect(mine.headers['x-content-type-options']).toBe('nosniff');
    expect(mine.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(mine.headers['content-security-policy']).toContain("default-src 'none'");
    expect(mine.headers['content-disposition']).toBe('inline; filename="picture"');
    // Everyone else, and every wrong address, gets the same answer as a picture that does not exist.
    const other = await newChat(b.app);
    const stranger = cid();
    for (const [token, url] of [
      [T.int2, `/api/hiku/conversations/${id}/pictures/${pid}`],
      [T.admin, `/api/hiku/conversations/${id}/pictures/${pid}`],
      [T.int, `/api/hiku/conversations/${other}/pictures/${pid}`],
      [T.int, `/api/hiku/conversations/${id}/pictures/${stranger}`],
      [T.int, `/api/hiku/conversations/${id}/pictures/not-a-uuid`],
      [T.int, `/api/hiku/conversations/not-a-uuid/pictures/${pid}`],
    ] as const) {
      const res = await as(request(b.app).get(url), token);
      expect(res.status, url).toBe(404);
      expect(res.body).toEqual({ error: { code: 'not_found' } });
    }
    // No sign-in: the global check answers first.
    expect((await request(b.app).get(`/api/hiku/conversations/${id}/pictures/${pid}`)).status).toBe(401);
  });

  it('an archived chat hides its pictures', async () => {
    const b = await build();
    const id = await newChat(b.app);
    const up = await upload(b.app, id, { body: TABLE });
    await as(request(b.app).post(`/api/hiku/conversations/${id}/archive`), T.int);
    expect((await as(request(b.app).get(`/api/hiku/conversations/${id}/pictures/${up.body.picture.id}`), T.int)).status).toBe(404);
  });
});

describe('POST /api/hiku/conversations/:id/messages with picture_ids', () => {
  async function pic(b: Built, id: string, body: Buffer = TABLE, token = T.int): Promise<string> {
    const up = await upload(b.app, id, { body }, token);
    expect(up.status).toBe(201);
    return up.body.picture.id as string;
  }

  it('a message of pictures only is stored with its fixed line and a pictures card, in the order given; the page reads it back', async () => {
    const b = await build();
    const id = await newChat(b.app);
    const a = await pic(b, id, TABLE);
    const c = await pic(b, id, NOTE);
    const client = cid();
    const post = await as(request(b.app).post(`/api/hiku/conversations/${id}/messages`), T.int).send({ client_message_id: client, picture_ids: [c, a] });
    expect(post.status).toBe(202);
    expect(post.body.message).toMatchObject({ body: HIKU_PICTURES_ONLY_BODY, card: { type: 'pictures', pictures: [{ id: c, mime: 'image/png', width: 760, height: 240 }, { id: a, mime: 'image/png', width: 640, height: 280 }] } });
    expect(b.pictures.pictures.get(a)?.claimedBy).toBe(client);
    // Old chats show their pictures on reload: the card comes back with the chat.
    const read = await as(request(b.app).get(`/api/hiku/conversations/${id}`), T.int);
    const mine = read.body.messages.find((m: { author: string }) => m.author === 'user');
    expect(mine.body).toBe(HIKU_PICTURES_ONLY_BODY);
    expect(mine.card.pictures.map((p: { id: string }) => p.id)).toEqual([c, a]);
    expect(JSON.stringify(read.body)).not.toContain(TABLE.toString('base64').slice(0, 30));
    await waitTurn(b, post.body.turn_id);
  });

  it('text with pictures; an idempotent repost stores nothing twice', async () => {
    const b = await build();
    const id = await newChat(b.app);
    const a = await pic(b, id);
    const client = cid();
    const body = { client_message_id: client, text: 'what is in this?', picture_ids: [a] };
    const first = await as(request(b.app).post(`/api/hiku/conversations/${id}/messages`), T.int).send(body);
    expect(first.status).toBe(202);
    expect(first.body.message).toMatchObject({ body: 'what is in this?', card: { type: 'pictures' } });
    await waitTurn(b, first.body.turn_id);
    const again = await as(request(b.app).post(`/api/hiku/conversations/${id}/messages`), T.int).send(body);
    expect(again.status).toBe(200);
    expect(again.body.duplicate).toBe(true);
    expect(b.mem.messagesOf(id).filter((m) => m.author === 'user')).toHaveLength(1);
  });

  it('refuses a picture that is not the sender\'s, not this chat\'s or not there, and sets of the wrong size, with nothing stored', async () => {
    const b = await build();
    const id = await newChat(b.app);
    const theirChat = await newChat(b.app, T.int2);
    const theirs = await pic(b, theirChat, TABLE, T.int2);
    const otherOfMine = await newChat(b.app);
    const inOtherChat = await pic(b, otherOfMine);
    const send = (extra: Record<string, unknown>) => as(request(b.app).post(`/api/hiku/conversations/${id}/messages`), T.int).send({ client_message_id: cid(), ...extra });
    for (const ids of [[theirs], [inOtherChat], [cid()]]) {
      const res = await send({ picture_ids: ids });
      expect(res.status, JSON.stringify(ids)).toBe(422);
      expect(res.body.error).toEqual({ code: 'picture_not_found', message: HIKU_PICTURE_TEXT.notFound });
    }
    const a = await pic(b, id);
    expect((await send({ picture_ids: [a, a] })).status).toBe(400);
    expect((await send({ picture_ids: [cid(), cid(), cid(), cid(), cid()] })).status).toBe(400);
    expect((await send({ picture_ids: ['not-a-uuid'] })).status).toBe(400);
    expect((await send({ picture_ids: [] })).status).toBe(400);
    expect((await send({ picture_ids: [a], choices_answer: { message_id: cid(), answers: [] } })).status).toBe(400);
    expect(b.mem.messagesOf(id)).toHaveLength(0);
    expect(b.pictures.pictures.get(a)?.claimedBy).toBeNull();
    // Together over 16 MiB: refused, the pictures wait again.
    const heavy = [0, 1, 2, 3].map(() => Buffer.alloc(3.2 * 1024 * 1024, 1)); // each under the 3.5 MiB cap, together over 12 MiB
    const ids: string[] = [];
    for (const h of heavy) {
      const stored = await b.pictures.insert({ conversationId: id, ownerId: INT_ID, mime: 'image/png', bytes: h.length, width: 100, height: 100, sha256: 'b'.repeat(64), data: h });
      ids.push(stored.id);
    }
    const tooMuch = await send({ picture_ids: ids });
    expect(tooMuch.status).toBe(413);
    expect(tooMuch.body.error).toEqual({ code: 'pictures_too_large', message: HIKU_PICTURE_TEXT.tooMuch });
    expect(b.pictures.pictures.get(ids[0])?.claimedBy).toBeNull();
    expect(b.mem.messagesOf(id)).toHaveLength(0);
  });

  it('text alone still works exactly as before', async () => {
    const b = await build();
    const id = await newChat(b.app);
    const post = await as(request(b.app).post(`/api/hiku/conversations/${id}/messages`), T.int).send({ client_message_id: cid(), text: 'hello' });
    expect(post.status).toBe(202);
    expect(post.body.message).toEqual({ id: expect.any(String), seq: expect.any(Number) });
    await waitTurn(b, post.body.turn_id);
  });

  it('the older step engine: the message is stored with its pictures and one plain sentence follows; nothing is dropped silently', async () => {
    const b = await build({ engine: 'step' });
    const id = await newChat(b.app);
    const a = await pic(b, id);
    const post = await as(request(b.app).post(`/api/hiku/conversations/${id}/messages`), T.int).send({ client_message_id: cid(), text: 'read this', picture_ids: [a] });
    expect(post.status).toBe(202);
    await waitTurn(b, post.body.turn_id);
    const notices = b.mem.messagesOf(id).filter((m) => m.kind === 'notice').map((m) => m.body);
    expect(notices).toEqual([HIKU_PICTURE_NOTICE.engine]);
  });

  it('the continuous engine hands the stored bytes to the run driver; an older brain gets text and the user one sentence', async () => {
    const b = await build({ engine: 'continuous', script: [{ reply: 'A table of three people.', costCumulative: 0.2 }] });
    const id = await newChat(b.app);
    const a = await pic(b, id, TABLE);
    const post = await as(request(b.app).post(`/api/hiku/conversations/${id}/messages`), T.int).send({ client_message_id: cid(), text: 'what is in this?', picture_ids: [a] });
    expect(post.status).toBe(202);
    expect(await waitTurn(b, post.body.turn_id)).toBe('done');
    expect(b.turnDriver.runs[0].input.images).toEqual([{ mediaType: 'image/png', data: TABLE.toString('base64') }]);
    expect(b.mem.messagesOf(id).filter((m) => m.kind === 'notice')).toEqual([]);

    const old = await build({ engine: 'continuous', imageSupport: false, script: [{ reply: 'Reading your words.' }] });
    const oid = await newChat(old.app);
    const oa = await pic(old, oid, TABLE);
    const op = await as(request(old.app).post(`/api/hiku/conversations/${oid}/messages`), T.int).send({ client_message_id: cid(), text: 'what is in this?', picture_ids: [oa] });
    expect(await waitTurn(old, op.body.turn_id)).toBe('done');
    expect('images' in old.turnDriver.runs[0].input).toBe(false);
    expect(old.mem.messagesOf(oid).filter((m) => m.kind === 'notice').map((m) => m.body)).toEqual([HIKU_PICTURE_NOTICE.brainNotReady]);
    expect(old.mem.messagesOf(oid).some((m) => m.author === 'hiku' && m.body === 'Reading your words.')).toBe(true);
  });
});
