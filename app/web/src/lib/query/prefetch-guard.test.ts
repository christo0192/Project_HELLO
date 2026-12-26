/**
 * M045 S14 (design 4c, 3m): the prefetch guard — bounded to four in flight, never on a touch device or
 * under saveData, after 100 ms of intent — and the registry, which never lets a prefetch reach an audited
 * read. The last block re-reads the API's own route handlers: a read on the prefetch list must not write
 * an audit row (or any row) when it is read.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PREFETCH_DELAY_MS,
  PREFETCH_MAX_IN_FLIGHT,
  ROW_PREFETCH_DELAY_MS,
  prefetchAllowed,
  prefetchesInFlight,
  resetPrefetchGuardForTests,
  runBoundedPrefetch,
  usePrefetchIntent,
} from './intent';
import {
  AUDITED_READS,
  HEAVY_READS,
  NEVER_PREFETCH_READS,
  PREFETCHABLE_READS,
  WRITE_ON_READ_READS,
  prefetchRoute,
  registerRoutePrefetch,
  routePrefetchFor,
  routePrefetchTask,
} from './route-registry';
import { createAppQueryClient } from './client';
import { queryPrefix } from './keys';

const DESKTOP = { noHover: false, saveData: false };

beforeEach(() => resetPrefetchGuardForTests());
afterEach(() => {
  vi.useRealTimers();
  resetPrefetchGuardForTests();
});

describe('the guard', () => {
  it('lets at most four prefetches run at once and drops the rest', async () => {
    const releases: Array<() => void> = [];
    const task = vi.fn(() => new Promise<void>((resolve) => releases.push(resolve)));
    const started = Array.from({ length: 6 }, () => runBoundedPrefetch(task, DESKTOP));
    expect(PREFETCH_MAX_IN_FLIGHT).toBe(4);
    expect(started).toEqual([true, true, true, true, false, false]);
    expect(task).toHaveBeenCalledTimes(4);
    expect(prefetchesInFlight()).toBe(4);
    releases[0]();
    await Promise.resolve();
    await Promise.resolve();
    expect(prefetchesInFlight()).toBe(3);
    expect(runBoundedPrefetch(task, DESKTOP)).toBe(true);
  });

  it('counts READS in flight: a prefetch holds one place per read it may make', async () => {
    const releases: Array<() => void> = [];
    const pending = () => new Promise<void>((resolve) => releases.push(resolve));
    // A route that makes three reads, then one that makes two: 3 + 2 > 4, so the second is dropped.
    const three = Object.assign(vi.fn(pending), { requests: 3 });
    const two = Object.assign(vi.fn(pending), { requests: 2 });
    expect(runBoundedPrefetch(three, DESKTOP)).toBe(true);
    expect(prefetchesInFlight()).toBe(3);
    expect(runBoundedPrefetch(two, DESKTOP)).toBe(false);
    expect(two).not.toHaveBeenCalled();
    // A one-read prefetch (a candidate row) still fits.
    expect(runBoundedPrefetch(vi.fn(pending), DESKTOP)).toBe(true);
    expect(prefetchesInFlight()).toBe(4);
    releases[0]();
    await Promise.resolve();
    await Promise.resolve();
    expect(prefetchesInFlight()).toBe(1);
    expect(runBoundedPrefetch(two, DESKTOP)).toBe(true);
    expect(prefetchesInFlight()).toBe(3);
  });

  it('four route prefetches of four reads each never put more than four reads in flight', () => {
    const tasks = Array.from({ length: 4 }, () => Object.assign(vi.fn(() => new Promise<void>(() => {})), { requests: 4 }));
    expect(tasks.map((task) => runBoundedPrefetch(task, DESKTOP))).toEqual([true, false, false, false]);
    expect(prefetchesInFlight()).toBe(4);
  });

  it('a task naming more reads than the bound takes the whole bound; none or a bad count is one', async () => {
    const releases: Array<() => void> = [];
    const pending = () => new Promise<void>((resolve) => releases.push(resolve));
    expect(runBoundedPrefetch(Object.assign(pending, { requests: 9 }), DESKTOP)).toBe(true);
    expect(prefetchesInFlight()).toBe(PREFETCH_MAX_IN_FLIGHT);
    releases[0]();
    await Promise.resolve();
    await Promise.resolve();
    expect(prefetchesInFlight()).toBe(0);
    expect(runBoundedPrefetch(Object.assign(() => new Promise<void>(() => {}), { requests: 0 }), DESKTOP)).toBe(true);
    expect(runBoundedPrefetch(Object.assign(() => new Promise<void>(() => {}), { requests: Number.NaN }), DESKTOP)).toBe(true);
    expect(prefetchesInFlight()).toBe(2);
  });

  it('frees its place when a prefetch fails or throws', async () => {
    expect(runBoundedPrefetch(() => Promise.reject(new Error('x')), DESKTOP)).toBe(true);
    expect(
      runBoundedPrefetch(() => {
        throw new Error('sync');
      }, DESKTOP),
    ).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(prefetchesInFlight()).toBe(0);
  });

  it('never prefetches on a touch device or under saveData', () => {
    const task = vi.fn();
    expect(prefetchAllowed({ noHover: true, saveData: false })).toBe(false);
    expect(prefetchAllowed({ noHover: false, saveData: true })).toBe(false);
    expect(runBoundedPrefetch(task, { noHover: true, saveData: false })).toBe(false);
    expect(runBoundedPrefetch(task, { noHover: false, saveData: true })).toBe(false);
    expect(task).not.toHaveBeenCalled();
  });

  it('waits 100 ms of hover or focus, and a leave before then cancels it', () => {
    vi.useFakeTimers();
    const prefetch = vi.fn();
    const { result } = renderHook(() => usePrefetchIntent(prefetch));
    act(() => result.current.onPointerEnter({ pointerType: 'mouse' }));
    act(() => vi.advanceTimersByTime(PREFETCH_DELAY_MS - 1));
    act(() => result.current.onPointerLeave());
    act(() => vi.advanceTimersByTime(PREFETCH_DELAY_MS));
    expect(prefetch).not.toHaveBeenCalled();
    act(() => result.current.onFocus());
    act(() => vi.advanceTimersByTime(PREFETCH_DELAY_MS));
    expect(prefetch).toHaveBeenCalledTimes(1);
  });

  it('a candidate row waits 300 ms (its own delay), a sidebar link 100 ms', () => {
    vi.useFakeTimers();
    expect(PREFETCH_DELAY_MS).toBe(100);
    expect(ROW_PREFETCH_DELAY_MS).toBe(300);
    const row = vi.fn();
    const { result } = renderHook(() => usePrefetchIntent(row, ROW_PREFETCH_DELAY_MS));
    act(() => result.current.onPointerEnter({ pointerType: 'mouse' }));
    act(() => vi.advanceTimersByTime(ROW_PREFETCH_DELAY_MS - 1));
    expect(row).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(row).toHaveBeenCalledTimes(1);
  });

  it('ignores a touch pointer', () => {
    vi.useFakeTimers();
    const prefetch = vi.fn();
    const { result } = renderHook(() => usePrefetchIntent(prefetch));
    act(() => result.current.onPointerEnter({ pointerType: 'touch' }));
    act(() => vi.advanceTimersByTime(PREFETCH_DELAY_MS * 2));
    expect(prefetch).not.toHaveBeenCalled();
  });

  it('does nothing on a device without hover, even on focus', () => {
    vi.useFakeTimers();
    // jsdom has no matchMedia: a touch-first device answers `(hover: none)`.
    const had = Object.getOwnPropertyDescriptor(window, 'matchMedia');
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: (query: string) => ({ matches: query === '(hover: none)', media: query }) as unknown as MediaQueryList,
    });
    const prefetch = vi.fn();
    const { result } = renderHook(() => usePrefetchIntent(prefetch));
    act(() => result.current.onFocus());
    act(() => vi.advanceTimersByTime(PREFETCH_DELAY_MS * 2));
    expect(prefetch).not.toHaveBeenCalled();
    if (had) Object.defineProperty(window, 'matchMedia', had);
    else delete (window as { matchMedia?: unknown }).matchMedia;
  });
});

describe('the registry', () => {
  it('refuses a read that may not be prefetched', () => {
    for (const audited of NEVER_PREFETCH_READS) {
      expect(() =>
        registerRoutePrefetch('/test-audited', { reads: [audited as never], data: () => undefined }),
      ).toThrow(/may not be prefetched/);
    }
    expect(() => registerRoutePrefetch('/test-unnamed', { data: () => undefined })).toThrow(/without naming its reads/);
    expect(routePrefetchFor('/test-audited')).toBeUndefined();
  });

  it('never lists an audited or write-on-read read as prefetchable', () => {
    for (const audited of NEVER_PREFETCH_READS) expect(PREFETCHABLE_READS as readonly string[]).not.toContain(audited);
  });

  it('refuses the legacy whole list: it pages through the whole candidates table', () => {
    expect(HEAVY_READS).toEqual(['GET /api/candidates']);
    for (const heavy of HEAVY_READS) {
      expect(PREFETCHABLE_READS as readonly string[]).not.toContain(heavy);
      expect(() => registerRoutePrefetch('/test-heavy', { reads: [heavy as never], data: () => undefined })).toThrow(
        /may not be prefetched/,
      );
    }
    expect(routePrefetchFor('/test-heavy')).toBeUndefined();
  });

  it('a route task holds as many places as the reads its entry names', () => {
    registerRoutePrefetch('/test-two-reads', {
      reads: ['GET /api/roles', 'GET /api/candidates/ashby-jobs'],
      data: () => undefined,
    });
    registerRoutePrefetch('/test-chunk-places', { chunk: () => Promise.resolve({}) });
    const client = createAppQueryClient();
    const context = { client, prefix: queryPrefix('u1', 'admin'), me: null };
    expect(routePrefetchTask('/test-two-reads', context)?.requests).toBe(2);
    expect(routePrefetchTask('/test-chunk-places', context)?.requests).toBe(0);
    expect(routePrefetchTask('/nowhere', context)).toBeUndefined();
  });

  it('runs a chunk-only entry (no data, no reads), signed in or not', async () => {
    const chunk = vi.fn().mockResolvedValue({});
    registerRoutePrefetch('/test-chunk-only', { chunk });
    const client = createAppQueryClient();
    const prefix = queryPrefix('u1', 'viewer');
    expect(prefetchRoute('/test-chunk-only', { client, prefix, me: null }, DESKTOP)).toBe(true);
    await Promise.resolve();
    expect(chunk).toHaveBeenCalledTimes(1);
    expect(client.getQueryCache().getAll()).toHaveLength(0);
  });

  it('runs a route’s chunk and data once, inside the guard, only for a signed-in answer', async () => {
    const chunk = vi.fn().mockResolvedValue({});
    const data = vi.fn().mockResolvedValue(undefined);
    registerRoutePrefetch('/test-route', { chunk, reads: ['GET /api/roles'], data });
    const client = createAppQueryClient();
    const prefix = queryPrefix('u1', 'admin');
    expect(prefetchRoute('/test-route', { client, prefix, me: null }, DESKTOP)).toBe(true);
    expect(chunk).toHaveBeenCalledTimes(1);
    expect(data).not.toHaveBeenCalled();
    const me = { userId: 'u1', email: null, role: 'admin' as const, active: true };
    expect(prefetchRoute('/test-route', { client, prefix, me }, DESKTOP)).toBe(true);
    expect(data).toHaveBeenCalledWith({ client, prefix, me });
    expect(prefetchRoute('/test-route', { client, prefix, me }, { noHover: false, saveData: true })).toBe(false);
    expect(prefetchRoute('/nowhere', { client, prefix, me }, DESKTOP)).toBe(false);
  });
});

/* ── The API's handlers, read as text ─────────────────────────────────── */

const API_ROUTES = resolve(process.cwd(), '../api/src/routes');

/** Where each prefetchable read is registered: file, router variable, method and the path as written. */
const HANDLERS: Record<(typeof PREFETCHABLE_READS)[number], { file: string; registration: RegExp }> = {
  'GET /api/candidates/:id': { file: 'candidates.ts', registration: /candidatesRouter\.get\('\/:id',/ },
  'GET /api/candidates/summary': { file: 'candidates.ts', registration: /candidatesRouter\.get\('\/summary',/ },
  'GET /api/candidates/ashby-jobs': { file: 'candidates.ts', registration: /candidatesRouter\.get\('\/ashby-jobs',/ },
  'GET /api/roles': { file: 'roles.ts', registration: /rolesRouter\.get\('\/',/ },
  'GET /api/notifications': { file: 'notifications.ts', registration: /notificationsRouter\.get\('\/',/ },
};

/**
 * A write the handler makes through a helper: an RPC (every refresh is one), or a refresh on view (the
 * funnel's `getFunnelRefresher().ensureFresh()`, which runs a pass that writes changed roll-up rows).
 */
const REFRESH_ON_READ = /\.rpc\s*\(|\bensureFresh\s*\(|\brunPass\s*\(|Refresher\s*\(/;

/** A route registration line (any router, any method), to find where one handler ends. */
const REGISTRATION = /^\s*\w*[Rr]outer\.(?:get|post|put|patch|delete|use)\(/gm;

function handlerSource(file: string, registration: RegExp): string {
  const source = readFileSync(resolve(API_ROUTES, file), 'utf8');
  const match = registration.exec(source);
  if (!match) throw new Error(`no registration ${registration} in ${file}`);
  const start = match.index;
  REGISTRATION.lastIndex = start + match[0].length;
  const next = REGISTRATION.exec(source);
  return source.slice(start, next ? next.index : source.length);
}

describe('every prefetchable read writes nothing when read (design 3m)', () => {
  it('names a handler for every read on the list', () => {
    expect(Object.keys(HANDLERS).sort()).toEqual([...PREFETCHABLE_READS].sort());
  });

  it.each(Object.entries(HANDLERS))('%s calls no audit and no write', (_read, { file, registration }) => {
    const handler = handlerSource(file, registration);
    expect(handler.length).toBeGreaterThan(40);
    expect(handler).not.toMatch(/recordAudit\s*\(|audit_events|auditAccessDenied\s*\(/);
    expect(handler).not.toMatch(/\.(insert|upsert|update|delete)\s*\(/);
    expect(handler).not.toMatch(REFRESH_ON_READ);
  });

  it('the scan finds the audit in a read that has one (negative control)', () => {
    const cycles = handlerSource('candidates.ts', /'\/:id\/phone-cycles',/);
    expect(cycles).toMatch(/recordAudit\s*\(/);
    const calendar = handlerSource('phone.ts', /'\/calendar',/);
    expect(calendar).toMatch(/recordAudit\s*\(/);
  });

  it.each([
    ['GET /api/candidates/:id/phone-cycles', 'candidates.ts', /'\/:id\/phone-cycles',/],
    ['GET /api/phone/calendar', 'phone.ts', /'\/calendar',/],
    ['GET /api/interview-rounds/:id/integrity', 'r1-integrity-staff.ts', /router\.get\('\/interview-rounds\/:id\/integrity',/],
    ['GET /api/integrations/ashby/mission-control/mappings', 'ashby-mission-control.ts', /router\.get\('\/mappings',/],
    ['GET /api/integrations/ashby/mission-control/workflows', 'ashby-mission-control.ts', /router\.get\('\/workflows',/],
    ['GET /api/integrations/ashby/mission-control/jobs', 'ashby-mission-control.ts', /router\.get\('\/jobs',/],
    ['GET /api/integrations/ashby/mission-control/stage-catalog', 'ashby-mission-control.ts', /router\.get\('\/stage-catalog',/],
    // 0206: one application's TA reasons, and the candidate page's TA feedback section.
    ['GET /api/calibration/applications/:linkId', 'calibration.ts', /calibration\.get\('\/applications\/:linkId',/],
    ['GET /api/candidates/:id/ta-feedback', 'calibration.ts', /candidates\.get\('\/:id\/ta-feedback',/],
  ] as const)('%s is listed as audited, and its handler does audit the read', (read, file, registration) => {
    expect(AUDITED_READS as readonly string[]).toContain(read);
    expect(PREFETCHABLE_READS as readonly string[]).not.toContain(read);
    expect(handlerSource(file, registration)).toMatch(/recordAudit\s*\(/);
  });

  it('the funnel summary is refused: its handler refreshes the roll-up (writes rows) before it answers', () => {
    const funnel = handlerSource('funnel.ts', /funnelRouter\.get\(\s*'\/summary',/);
    // Negative control for REFRESH_ON_READ: the scan sees this handler's refresh on view.
    expect(funnel).toMatch(/\bensureFresh\s*\(/);
    expect(funnel).toMatch(REFRESH_ON_READ);
    expect(WRITE_ON_READ_READS as readonly string[]).toContain('GET /api/funnel/summary');
    expect(PREFETCHABLE_READS as readonly string[]).not.toContain('GET /api/funnel/summary');
    const refresher = readFileSync(resolve(process.cwd(), '../api/src/lib/funnel/refresh.ts'), 'utf8');
    expect(refresher).toMatch(/refresh_funnel_rollup_diff/);
  });

  it('the admin funnel summary is refused for the same reason', () => {
    expect(handlerSource('admin.ts', /adminRouter\.get\('\/funnel\/summary',/)).toMatch(REFRESH_ON_READ);
    expect(WRITE_ON_READ_READS as readonly string[]).toContain('GET /api/admin/funnel/summary');
    expect(PREFETCHABLE_READS as readonly string[]).not.toContain('GET /api/admin/funnel/summary');
  });

  it('the server list reads are refused because they may refresh rows while answering', () => {
    const reader = readFileSync(resolve(process.cwd(), '../api/src/lib/candidate-list-read.ts'), 'utf8');
    expect(reader).toMatch(/READ REPAIR/);
    for (const read of ['GET /api/candidates/page', 'GET /api/candidates/facets', 'GET /api/dashboard/summary']) {
      expect(NEVER_PREFETCH_READS as readonly string[]).toContain(read);
    }
  });
});
