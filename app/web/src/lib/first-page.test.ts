import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { filesFor, loadFirstPage, warmStaffPages, WARM_AFTER_MS } from './first-page';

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
vi.mock('../pages/PhoneCalendarPage', () => page('PhoneCalendar')());

/** The loaders' own text: which files an address asks for, without loading them. */
const names = (path: string) => filesFor(path).map((load) => /(\w+)(?:\.tsx)?["'`)]/.exec(String(load))?.[1] ?? String(load));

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

  it('every page it lists is one the router has, open to every staff role', () => {
    const app = readFileSync(resolve(__dirname, '../App.tsx'), 'utf8');
    const everybody = app.slice(app.indexOf('{/* Protected recruiter routes'), app.indexOf('Candidate-scoped Ashby review'));
    for (const path of ['/dashboard', '/candidates', '/candidates/:id', '/roles', '/interviews', '/interviews/meet-bookings', '/interviews/:roundId', '/buckets', '/buckets/:id', '/phone-calendar']) {
      expect(everybody).toContain(`path="${path}"`);
    }
    expect(everybody).not.toContain('<ProtectedRoute requireRole');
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

  it('warms the two pages after a while, once', async () => {
    vi.useFakeTimers();
    const load = vi.fn(async () => ({}));
    warmStaffPages([load]);
    vi.advanceTimersByTime(WARM_AFTER_MS - 1);
    expect(load).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('warms nothing after the frame is gone, or when the browser saves data', () => {
    vi.useFakeTimers();
    const load = vi.fn(async () => ({}));
    warmStaffPages([load])();
    vi.stubGlobal('navigator', { connection: { saveData: true } });
    warmStaffPages([load]);
    vi.advanceTimersByTime(60_000);
    expect(load).not.toHaveBeenCalled();
  });

  it('a file that is gone is nobody\'s unhandled error', async () => {
    vi.useFakeTimers();
    const load = vi.fn(() => Promise.reject(new TypeError('gone')));
    warmStaffPages([load]);
    await vi.advanceTimersByTimeAsync(WARM_AFTER_MS);
    expect(load).toHaveBeenCalledTimes(1);
  });
});
