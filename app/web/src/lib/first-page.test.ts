import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as firstPage from './first-page';
import { filesFor, FILES_WAIT_MS, loadFirstPage, useFirstFilesHere, warmStaffPages, WARM_AFTER_MS } from './first-page';
import { pageFile } from './lazy-page';

const opened: string[] = [];
const page = (name: string) => () => { opened.push(name); return {}; };
vi.mock('../components/Layout', () => page('Layout')());
vi.mock('../pages/DashboardPage', () => page('Dashboard')());
vi.mock('../pages/CandidatesPage', () => page('Candidates')());
vi.mock('../pages/CandidateDetailPage', () => page('CandidateDetail')());
vi.mock('../pages/RolesPage', () => page('Roles')());
vi.mock('../pages/R1InterviewsPage', () => page('Interviews')());
vi.mock('../pages/R1MeetBookingsPage', () => page('MeetBookings')());
vi.mock('../pages/R1ReviewPage', () => page('R1Review')());
vi.mock('../pages/BucketPage', () => page('Bucket')());
vi.mock('../pages/PhoneCalendarPage', () => { opened.push('PhoneCalendar'); throw new Error('gone'); });

/** Which files an address asks for, by the name of their loader. */
const names = (path: string) => filesFor(path).map((load) => Object.entries(firstPage).find(([, value]) => value === load)?.[0].slice('load'.length));

describe('the files an address needs', () => {
  it.each([
    ['/', 'DashboardPage'],
    ['/dashboard', 'DashboardPage'],
    ['/dashboard/', 'DashboardPage'],
    ['/candidates', 'CandidatesPage'],
    ['/candidates/3b0c1b52-0000-4000-8000-000000000001', 'CandidateDetailPage'],
    ['/roles', 'RolesPage'],
    ['/interviews', 'R1InterviewsPage'],
    ['/interviews/meet-bookings', 'R1MeetBookingsPage'],
    ['/interviews/3b0c1b52-0000-4000-8000-000000000001', 'R1ReviewPage'],
    ['/buckets', 'BucketPage'],
    ['/buckets/3b0c1b52-0000-4000-8000-000000000001', 'BucketPage'],
    ['/phone-calendar', 'PhoneCalendarPage'],
  ])('%s: the frame and %s', (path, file) => {
    expect(names(path)).toEqual(['Layout', file]);
  });

  it.each(['/ask-hiku', '/ask-hiku/abc', '/calibration', '/roles/lexy', '/bot-knowledge', '/mission-control', '/whatsapp', '/impact', '/nowhere'])(
    '%s: the frame only, because not everybody has that page',
    (path) => { expect(names(path)).toEqual(['Layout']); },
  );

  it.each(['/login', '/candidate/r1', '/candidate/r1/meet', '/candidate/join', '/book', '/book/manage', '/status', '/appeal', '/privacy-notice', '/shared-only', '/unauthorized', '/ashby/review/abc'])(
    '%s: nothing',
    (path) => { expect(filesFor(path)).toEqual([]); },
  );

  it('no route outside the block every staff role can open has its page listed', () => {
    const app = readFileSync(resolve(__dirname, '../App.tsx'), 'utf8');
    const [from, to] = [app.indexOf('{/* Protected recruiter routes'), app.indexOf('Candidate-scoped Ashby review')];
    const routes = (text: string) => [...text.matchAll(/ path="(\/[^"]*)"/g)].map((m) => m[1]!.replace(/:\w+|\*/g, 'x1'));
    const everybody = app.slice(from, to);
    expect(everybody).not.toContain('<ProtectedRoute requireRole');
    const listed = (paths: string[]) => paths.filter((path) => filesFor(path).length > 1);
    expect(listed(routes(everybody))).toHaveLength(10);
    const others = routes(app.slice(app.indexOf('export default function App'), from) + app.slice(to));
    expect(others).toContain('/admin/r1');
    expect(listed(others)).toEqual([]);
  });
});

describe('loading them', () => {
  beforeEach(() => { opened.length = 0; });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('asks for the page of the address it is called on', async () => {
    window.history.replaceState(null, '', '/interviews');
    loadFirstPage();
    await vi.waitFor(() => expect([...opened].sort()).toEqual(['Interviews', 'Layout']));
    window.history.replaceState(null, '', '/');
  });

  it.each(['/buckets', '/phone-calendar'])('says when the files of %s have answered, also when one of them is gone', async (path) => {
    loadFirstPage(path);
    const { result } = renderHook(() => useFirstFilesHere());
    expect(result.current).toBe(false);
    await waitFor(() => expect(result.current).toBe(true));
    expect(opened).toContain(path === '/buckets' ? 'Bucket' : 'PhoneCalendar');
  });

  it('does not wait for them for ever', () => {
    vi.useFakeTimers();
    loadFirstPage('/roles');
    const { result } = renderHook(() => useFirstFilesHere());
    act(() => { vi.advanceTimersByTime(FILES_WAIT_MS - 1); });
    expect(result.current).toBe(false);
    act(() => { vi.advanceTimersByTime(1); });
    expect(result.current).toBe(true);
  });

  it('has nothing to wait for on a page without the staff frame', () => {
    loadFirstPage('/ashby/review/abc');
    expect(renderHook(() => useFirstFilesHere()).result.current).toBe(true);
  });

  it('warms the two pages after a while, once, and not one that is here already', async () => {
    vi.useFakeTimers();
    const load = vi.fn(async () => ({}));
    const here = vi.fn(async () => ({}));
    const loaded = pageFile(here);
    await loaded();
    warmStaffPages([pageFile(load), loaded]);
    vi.advanceTimersByTime(WARM_AFTER_MS - 1);
    expect(load).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(load).toHaveBeenCalledTimes(1);
    expect(here).toHaveBeenCalledTimes(1);
  });

  it('waits for an idle moment where the browser can tell', () => {
    vi.useFakeTimers();
    const idle: Array<() => void> = [];
    const cancel = vi.fn();
    vi.stubGlobal('requestIdleCallback', (run: () => void) => idle.push(run));
    vi.stubGlobal('cancelIdleCallback', cancel);
    const load = vi.fn(async () => ({}));
    const stop = warmStaffPages([pageFile(load)]);
    expect(idle).toHaveLength(0);
    vi.advanceTimersByTime(WARM_AFTER_MS);
    expect(load).not.toHaveBeenCalled();
    idle[0]!();
    expect(load).toHaveBeenCalledTimes(1);
    stop();
    expect(cancel).toHaveBeenCalledWith(1);
  });

  it('warms nothing after the frame is gone, offline, or when the browser saves data', () => {
    vi.useFakeTimers();
    const load = vi.fn(async () => ({}));
    warmStaffPages([pageFile(load)])();
    vi.advanceTimersByTime(60_000);
    vi.stubGlobal('navigator', { onLine: false });
    warmStaffPages([pageFile(load)]);
    vi.advanceTimersByTime(60_000);
    vi.stubGlobal('navigator', { connection: { saveData: true } });
    warmStaffPages([pageFile(load)]);
    vi.advanceTimersByTime(60_000);
    expect(load).not.toHaveBeenCalled();
  });

  it('a file that is gone is nobody\'s unhandled error', async () => {
    vi.useFakeTimers();
    const load = vi.fn(() => Promise.reject(new TypeError('gone')));
    warmStaffPages([pageFile(load)]);
    await vi.advanceTimersByTimeAsync(WARM_AFTER_MS);
    expect(load).toHaveBeenCalledTimes(1);
  });
});
