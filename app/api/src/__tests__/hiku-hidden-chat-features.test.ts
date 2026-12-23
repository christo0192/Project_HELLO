/**
 * A deleted (hidden) chat is not found by the routes that read a chat for a feature of their own: the
 * morning digest, its opt-in, the chat's agent (GET, PUT, DELETE) and the JD upload. Each feature is
 * switched ON in this build and shown working on an active chat first, so the 404 after the delete can
 * only come from the status check and not from a feature that is off.
 */

import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import type { AuthUser, TokenVerifier } from '../lib/auth.js';
import { setAuditSink } from '../lib/audit.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import type { Scanner } from '../lib/malware-scanner.js';
import { MemoryHikuChatStore } from '../lib/hiku/chat-store.js';
import { MemoryHikuStore } from '../lib/hiku/memory-store.js';
import { MemoryHikuMineStore } from '../lib/hiku/mine/store.js';
import { MemoryHikuReportStore } from '../lib/hiku/report-store.js';
import { createHikuRuntime, type HikuRuntimeHandle } from '../lib/hiku/runtime.js';
import { ScriptedDriver } from '../lib/hiku/scripted-driver.js';
import { MemoryHikuSetupStore } from '../lib/hiku/setup-store.js';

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
const JWT_HEAD = ['hiku', 'hidden', 'test', 'bearer'].join('-') + '.' + ['plain', 'words'].join('-');
const INT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const users: Record<string, AuthUser> = {
  [`${JWT_HEAD}-int`]: { id: INT_ID, email: `ravi.int${AT}example.com`, aal: 'aal2', active: true, appRole: 'interviewer', orgId: null },
};
const T = { int: `${JWT_HEAD}-int` };
const getUser: TokenVerifier = async (token) => {
  const u = users[token];
  if (!u) return { data: { user: null }, error: { message: 'bad token' } };
  return { data: { user: { id: u.id, email: u.email, app_metadata: { app_role: u.appRole, org_id: u.orgId, active: u.active } } }, error: null };
};

const scanner: Scanner = { name: 'test-double', async scan() { return { safe: true, status: 'clean', detail: '' }; } };
const parseAttachment = async (buffer: Buffer) => ({ text: buffer.toString('utf8'), totalLength: buffer.length });

const runtimes: HikuRuntimeHandle[] = [];
function build() {
  const mem = new MemoryHikuStore();
  const mine = new MemoryHikuMineStore((c) => mem.conversations.get(c)?.ownerId ?? null);
  const rt = createHikuRuntime({
    env: {
      HIKU_ENABLED: 'true',
      HIKU_PILOT_USER_IDS: INT_ID,
      HIKU_REPORTS_ENABLED: 'true',
      HIKU_DIGEST_ENABLED: 'true',
      HIKU_MEMORY_ENABLED: 'true',
      HIKU_USER_AGENTS_ENABLED: 'true',
    },
    makeStore: () => mem,
    makeChatStore: () => new MemoryHikuChatStore(mem),
    makeReportStore: () => new MemoryHikuReportStore(mem),
    makeMineStore: () => mine,
    makeSetupStore: () => new MemoryHikuSetupStore(mem),
    makeDriver: () => new ScriptedDriver([]),
    fetchImpl: (async () => Response.json({ error: 'no' }, { status: 404 })) as unknown as typeof fetch,
    port: 1,
    machineId: 'test-machine',
    engineTiming: { renewEveryMs: 1_000, claimRetryMs: 10, cancelPollMs: 0 },
    scanner,
    parseAttachment,
    log: () => undefined,
  })!;
  runtimes.push(rt);
  return { app: createApp({ authDeps: { getUser }, hiku: rt }) as express.Express, mem };
}

const as = (r: request.Test, token = T.int) => r.set('Authorization', `Bearer ${token}`);

beforeEach(() => {
  setRateLimitStore(new MemoryRateLimitStore(10_000));
  setAuditSink(() => undefined);
});
afterEach(async () => {
  while (runtimes.length) await runtimes.pop()!.stop();
  vi.restoreAllMocks();
});

describe('a deleted chat is not found by the feature routes', () => {
  it('each feature works on an active chat, and answers 404 once the chat is deleted', async () => {
    const { app, mem } = build();
    const made = await as(request(app).post('/api/hiku/conversations')).send({ kind: 'question', title: 'Mine' });
    const id = made.body.conversation.id as string;
    const agent = await as(request(app).post('/api/hiku/my-agents')).send({ name: 'Weekly brief', instructions: 'Keep it short.' });
    expect(agent.status).toBe(201);
    const agentId = agent.body.agent.id as string;

    const calls: Array<[string, () => request.Test, number]> = [
      ['digest', () => as(request(app).post(`/api/hiku/conversations/${id}/digest`)), 200],
      ['digest opt-in', () => as(request(app).put(`/api/hiku/conversations/${id}/digest-opt-in`)).send({ opt_in: true }), 200],
      ['agent read', () => as(request(app).get(`/api/hiku/conversations/${id}/agent`)), 200],
      ['agent set', () => as(request(app).put(`/api/hiku/conversations/${id}/agent`)).send({ agent_id: agentId }), 200],
      ['agent clear', () => as(request(app).delete(`/api/hiku/conversations/${id}/agent`)), 204],
      ['upload', () => as(request(app).post(`/api/hiku/conversations/${id}/attachments`)).attach('file', Buffer.from('Senior Sales Advisor. '.repeat(10)), { filename: 'jd.txt', contentType: 'text/plain' }), 201],
    ];
    // Working first (the status each answers on an active chat): not a 404 from a feature that is off.
    for (const [name, call, expected] of calls) expect((await call()).status, `${name} on an active chat`).toBe(expected);

    expect((await as(request(app).delete(`/api/hiku/conversations/${id}`))).status).toBe(204);
    expect(mem.conversations.get(id)?.status).toBe('archived');
    for (const [name, call] of calls) expect((await call()).status, `${name} on a deleted chat`).toBe(404);
  });
});
