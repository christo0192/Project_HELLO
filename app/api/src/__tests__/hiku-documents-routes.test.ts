/**
 * Ask Hiku documents through createApp with the runtime on: GET /api/hiku/documents/:id (owner only, the newest
 * version or a named one, the page the SERVER assembled with its policy first, as JSON and never as a page), a hidden
 * (archived) chat's documents answering "not found", the switch off, and that the step engine never offers the tools.
 */

import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import type { AuthUser, TokenVerifier } from '../lib/auth.js';
import { setAuditSink } from '../lib/audit.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { MemoryHikuChatStore } from '../lib/hiku/chat-store.js';
import { DOCUMENT_CSP } from '../lib/hiku/documents/assemble.js';
import { MemoryHikuDocumentStore } from '../lib/hiku/documents/store.js';
import { MemoryHikuStore } from '../lib/hiku/memory-store.js';
import { createHikuRuntime, type HikuRuntimeHandle } from '../lib/hiku/runtime.js';
import { ScriptedDriver } from '../lib/hiku/scripted-driver.js';

vi.mock('../lib/supabase.js', () => {
  const chain = (): unknown => {
    const value = { data: [], error: null, count: 0 };
    const fn: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'neq', 'in', 'is', 'gt', 'gte', 'lt', 'lte', 'not', 'or', 'order', 'limit', 'range', 'maybeSingle', 'single', 'insert', 'update', 'upsert', 'contains', 'filter', 'match']) {
      fn[m] = () => fn;
    }
    fn.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(value).then(resolve, reject);
    return fn;
  };
  return {
    supabase: { from: vi.fn(() => chain()), rpc: vi.fn(async () => ({ data: null, error: null })), auth: { getUser: vi.fn() }, storage: { from: vi.fn() } },
    RESUME_BUCKET: 'resumes_v2',
  };
});

const AT = String.fromCharCode(64);
const JWT_HEAD = ['hiku', 'document', 'test', 'bearer'].join('-') + '.' + ['plain', 'words'].join('-');
const ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const INT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const INT2_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const VIEW_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const users: Record<string, AuthUser> = {
  [`${JWT_HEAD}-admin`]: { id: ADMIN_ID, email: `dana.admin${AT}example.com`, aal: 'aal2', active: true, appRole: 'admin', orgId: null },
  [`${JWT_HEAD}-int`]: { id: INT_ID, email: `ravi.int${AT}example.com`, aal: 'aal2', active: true, appRole: 'interviewer', orgId: null },
  [`${JWT_HEAD}-int2`]: { id: INT2_ID, email: `mina.int${AT}example.com`, aal: 'aal2', active: true, appRole: 'interviewer', orgId: null },
  [`${JWT_HEAD}-view`]: { id: VIEW_ID, email: `view${AT}example.com`, aal: 'aal2', active: true, appRole: 'viewer', orgId: null },
};
const T = { admin: `${JWT_HEAD}-admin`, int: `${JWT_HEAD}-int`, int2: `${JWT_HEAD}-int2`, view: `${JWT_HEAD}-view` };
const getUser: TokenVerifier = async (token) => {
  const u = users[token];
  if (!u) return { data: { user: null }, error: { message: 'bad token' } };
  return { data: { user: { id: u.id, email: u.email, app_metadata: { app_role: u.appRole, org_id: u.orgId, active: u.active } } }, error: null };
};

const runtimes: HikuRuntimeHandle[] = [];

function build(env: Record<string, string> = {}) {
  const mem = new MemoryHikuStore();
  const docs = new MemoryHikuDocumentStore();
  const rt = createHikuRuntime({
    env: { HIKU_ENABLED: 'true', HIKU_PILOT_USER_IDS: `${ADMIN_ID},${INT_ID},${INT2_ID},${VIEW_ID}`, HIKU_DOCUMENTS_ENABLED: 'true', ...env },
    makeStore: () => mem,
    makeChatStore: () => new MemoryHikuChatStore(mem),
    makeDocumentStore: () => docs,
    makeDriver: () => new ScriptedDriver([]),
    fetchImpl: (async () => Response.json({})) as unknown as typeof fetch,
    port: 1,
    machineId: 'test-machine',
    log: () => undefined,
  })!;
  runtimes.push(rt);
  const app = createApp({ authDeps: { getUser }, hiku: rt }) as express.Express;
  return { app, rt, mem, docs };
}

const as = (r: request.Test, token: string) => r.set('Authorization', `Bearer ${token}`);

async function newChat(app: express.Express, token = T.int): Promise<string> {
  const res = await as(request(app).post('/api/hiku/conversations'), token).send({ kind: 'report', title: 'Numbers' });
  expect(res.status).toBe(201);
  return res.body.conversation.id as string;
}

const PAGE = '<h1>Funnel</h1><svg viewBox="0 0 10 10"><text>61</text></svg>';

async function makeDoc(b: ReturnType<typeof build>, chatId: string, owner = INT_ID, html = PAGE) {
  return b.docs.insert({ conversationId: chatId, ownerId: owner, title: 'Funnel one-pager', summary: 'A summary', page: 'a4-portrait', widthPx: null, heightPx: null, html, css: 'h1{color:#222}' });
}

beforeEach(() => {
  setRateLimitStore(new MemoryRateLimitStore(10_000));
  setAuditSink(() => undefined);
});

afterEach(async () => {
  while (runtimes.length) await runtimes.pop()!.stop();
  vi.restoreAllMocks();
});

describe('GET /api/hiku/documents/:id', () => {
  it('hands the owner the assembled page as JSON: the policy first, never as a page of its own', async () => {
    const b = build();
    const chat = await newChat(b.app);
    const doc = await makeDoc(b, chat);
    const res = await as(request(b.app).get(`/api/hiku/documents/${doc.documentId}`), T.int);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.body.document).toMatchObject({ id: doc.documentId, version: 1, latest_version: 1, title: 'Funnel one-pager', summary: 'A summary', page: 'a4-portrait', width_px: 794, height_px: 1123 });
    const html = res.body.document.html as string;
    expect(html.startsWith('<!doctype html>\n<html lang="en"><head>\n<meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(html).toContain(`content="${DOCUMENT_CSP}"`);
    expect(html).toContain(PAGE);
    expect(html.indexOf('Content-Security-Policy')).toBeLessThan(html.indexOf('<h1>Funnel</h1>'));
  });

  it('serves a named version or the newest, and a version that is not there is a 404', async () => {
    const b = build();
    const chat = await newChat(b.app);
    const first = await makeDoc(b, chat);
    await b.docs.insert({ documentId: first.documentId, conversationId: chat, ownerId: INT_ID, title: 'Second', summary: 's', page: 'image', widthPx: 900, heightPx: 500, html: '<svg></svg>', css: '' });
    const newest = await as(request(b.app).get(`/api/hiku/documents/${first.documentId}`), T.int);
    expect(newest.body.document).toMatchObject({ version: 2, latest_version: 2, title: 'Second', page: 'image', width_px: 900, height_px: 500 });
    const old = await as(request(b.app).get(`/api/hiku/documents/${first.documentId}?version=1`), T.int);
    expect(old.body.document).toMatchObject({ version: 1, latest_version: 2, title: 'Funnel one-pager' });
    expect((await as(request(b.app).get(`/api/hiku/documents/${first.documentId}?version=3`), T.int)).status).toBe(404);
    expect((await as(request(b.app).get(`/api/hiku/documents/${first.documentId}?version=abc`), T.int)).status).toBe(400);
    expect((await as(request(b.app).get(`/api/hiku/documents/${first.documentId}?version=0`), T.int)).status).toBe(400);
  });

  it('is the owner\'s alone: another interviewer, an admin, a viewer, a malformed id and a missing document all get the same 404', async () => {
    const b = build();
    const chat = await newChat(b.app);
    const doc = await makeDoc(b, chat);
    const path = `/api/hiku/documents/${doc.documentId}`;
    const miss = await as(request(b.app).get(`/api/hiku/documents/${randomUUID()}`), T.int);
    for (const token of [T.int2, T.admin, T.view]) {
      const res = await as(request(b.app).get(path), token);
      expect(res.status).toBe(404);
      expect(res.body).toEqual(miss.body);
    }
    expect((await as(request(b.app).get('/api/hiku/documents/not-a-uuid'), T.int)).status).toBe(404);
    expect(miss.status).toBe(404);
    expect((await request(b.app).get(path)).status).toBe(401);
    // A document row whose owner is not the chat's owner is not handed out either.
    const odd = await makeDoc(b, chat, INT2_ID);
    expect((await as(request(b.app).get(`/api/hiku/documents/${odd.documentId}`), T.int2)).status).toBe(404);
  });

  it('answers 404 for a hidden (archived) chat\'s documents, as if they were not there', async () => {
    const b = build();
    const chat = await newChat(b.app);
    const doc = await makeDoc(b, chat);
    expect((await as(request(b.app).get(`/api/hiku/documents/${doc.documentId}`), T.int)).status).toBe(200);
    expect((await as(request(b.app).post(`/api/hiku/conversations/${chat}/archive`), T.int)).status).toBe(200);
    const res = await as(request(b.app).get(`/api/hiku/documents/${doc.documentId}`), T.int);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { code: 'not_found' } });
  });

  it('is 404 while HIKU_DOCUMENTS_ENABLED is off, and the document tools are not enabled', async () => {
    const b = build({ HIKU_DOCUMENTS_ENABLED: 'false' });
    const chat = await newChat(b.app);
    const doc = await makeDoc(b, chat);
    expect((await as(request(b.app).get(`/api/hiku/documents/${doc.documentId}`), T.int)).status).toBe(404);
    expect(b.rt.registry.enabledFor({ role: 'admin', capabilities: b.rt.config.capabilities }).filter((n) => n.startsWith('doc.'))).toEqual([]);
  });

  it('the step engine never registers the document tools; the continuous engine does, behind the switch', async () => {
    const step = build();
    expect(step.rt.registry.list().filter((d) => d.name.startsWith('doc.'))).toEqual([]);
    const continuous = build({ HIKU_ENGINE: 'continuous' });
    expect(continuous.rt.registry.list().filter((d) => d.name.startsWith('doc.')).map((d) => d.name).sort()).toEqual(['doc.create', 'doc.get', 'doc.update']);
    expect(continuous.rt.registry.enabledFor({ role: 'interviewer', capabilities: continuous.rt.config.capabilities })).toEqual(expect.arrayContaining(['doc.create', 'doc.update', 'doc.get']));
    const off = build({ HIKU_ENGINE: 'continuous', HIKU_DOCUMENTS_ENABLED: 'false' });
    expect(off.rt.registry.enabledFor({ role: 'admin', capabilities: off.rt.config.capabilities }).filter((n) => n.startsWith('doc.'))).toEqual([]);
  });
});
