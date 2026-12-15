/**
 * M047 S7: the loopback route client's query support. A route spec lists the query keys it accepts
 * and each key's kind; any other key, a value that does not match its kind, a query on a write
 * method or on a route that lists none is refused before a request; the URL carries exactly the
 * query built (sorted keys), and a route listed twice merges its keys.
 */

import { describe, expect, it, vi } from 'vitest';
import { HikuRouteClient, type HikuRouteSpec } from '../route-client.js';

const MARKER = ['query', 'marker', 'for', 'this', 'test'].join('-');
const TOKEN = ['header', 'payload', MARKER].join('.');
const USER = '11111111-1111-4111-8111-111111111111';
const JOB = '66666666-6666-4666-8666-666666666666';
const ctx = { turnId: 'turn-q', userId: USER, callId: '55555555-5555-4555-8555-555555555555' };

const ROUTES: HikuRouteSpec[] = [
  { method: 'GET', template: '/api/funnel/summary', params: {}, query: { from: 'day', to: 'day', job_id: 'uuid' } },
  { method: 'GET', template: '/api/funnel/summary', params: {}, query: { role_id: 'uuid' } },
  { method: 'GET', template: '/api/phone/calendar', params: {}, query: { from: 'instant', to: 'instant' } },
  { method: 'GET', template: '/api/admin/audit', params: {}, query: { limit: 'int' } },
  { method: 'GET', template: '/api/interview-rounds', params: {}, query: { view: 'code' } },
  { method: 'GET', template: '/api/phone/health', params: {} },
];

function build() {
  const seen: string[] = [];
  const impl = vi.fn(async (url: string | URL | Request) => {
    seen.push(String(url));
    return Response.json({ ok: true });
  });
  const c = new HikuRouteClient({ port: 4321, maxPerTurn: 12, fetchImpl: impl as unknown as typeof fetch, routes: ROUTES });
  c.openTurn('turn-q', { token: TOKEN, userId: USER, clientIp: null });
  return { c, seen };
}

describe('HikuRouteClient query (S7)', () => {
  it('sends listed keys in sorted order, encoded, with the path unchanged', async () => {
    const { c, seen } = build();
    expect(await c.call('GET', '/api/funnel/summary', {}, undefined, ctx, { to: '2026-12-07', from: '2026-12-01', job_id: JOB }))
      .toEqual({ status: 'ok', raw: { ok: true }, httpStatus: 200 });
    expect(seen[0]).toBe(`http://127.0.0.1:4321/api/funnel/summary?from=2026-12-01&job_id=${JOB}&to=2026-12-07`);
    await c.call('GET', '/api/phone/calendar', {}, undefined, ctx, { from: '2026-12-01T18:30:00.000Z', to: '2026-12-02T18:30:00.000Z' });
    expect(seen[1]).toBe('http://127.0.0.1:4321/api/phone/calendar?from=2026-12-01T18%3A30%3A00.000Z&to=2026-12-02T18%3A30%3A00.000Z');
    // No query: no question mark at all.
    await c.call('GET', '/api/phone/health', {}, undefined, ctx);
    expect(seen[2]).toBe('http://127.0.0.1:4321/api/phone/health');
  });

  it('merges the keys of a route listed twice', async () => {
    const { c, seen } = build();
    await c.call('GET', '/api/funnel/summary', {}, undefined, ctx, { role_id: JOB, from: '2026-12-01' });
    expect(seen[0]).toBe(`http://127.0.0.1:4321/api/funnel/summary?from=2026-12-01&role_id=${JOB}`);
  });

  it('refuses an unlisted key, a value of the wrong kind and an injection attempt, without a request', async () => {
    const { c, seen } = build();
    const bad: Array<[string, Record<string, string>]> = [
      ['/api/funnel/summary', { breakdown: 'role' }],
      ['/api/funnel/summary', { from: '2026-12-01&role_id=x' }],
      ['/api/funnel/summary', { from: '01-12-2026' }],
      ['/api/funnel/summary', { job_id: '../admin' }],
      ['/api/phone/calendar', { from: '2026-12-01' }],
      ['/api/admin/audit', { limit: '1000000' }],
      ['/api/admin/audit', { limit: '-1' }],
      ['/api/interview-rounds', { view: 'All Rounds' }],
      ['/api/interview-rounds', { view: 'x'.repeat(40) }],
      ['/api/phone/health', { anything: 'x' }],
    ];
    for (const [template, query] of bad) {
      expect(await c.call('GET', template, {}, undefined, ctx, query), `${template} ${JSON.stringify(query)}`).toEqual({ status: 'failed', code: 'invalid_route_param' });
    }
    expect(await c.call('GET', '/api/admin/audit', {}, undefined, ctx, { limit: 5 as unknown as string })).toEqual({ status: 'failed', code: 'invalid_route_param' });
    expect(seen).toHaveLength(0);
  });

  it('refuses a spec with a query on a write method or a malformed key or kind', () => {
    const make = (spec: HikuRouteSpec) => () => new HikuRouteClient({ port: 1, maxPerTurn: 1, routes: [spec] });
    expect(make({ method: 'POST', template: '/api/roles', params: {}, query: { from: 'day' } })).toThrow(/hiku_route_spec_invalid/);
    expect(make({ method: 'GET', template: '/api/roles', params: {}, query: { 'From-X': 'day' } })).toThrow(/hiku_route_spec_invalid/);
    expect(make({ method: 'GET', template: '/api/roles', params: {}, query: { from: 'free' as never } })).toThrow(/hiku_route_spec_invalid/);
    expect(() => new HikuRouteClient({ port: 1, maxPerTurn: 1, routes: [
      { method: 'GET', template: '/api/roles', params: {}, query: { from: 'day' } },
      { method: 'GET', template: '/api/roles', params: {}, query: { from: 'instant' } },
    ] })).toThrow(/hiku_route_spec_invalid/);
  });
});
