/**
 * M045 S11: the server-side Candidates list in a real browser. The fake API answers the six server
 * reads from the same rows its legacy list answers (fixtures/candidate-list-server.ts), so each check
 * compares the two modes on one dataset:
 *
 *   - the Candidates page shows the same heading, rows, counts and pager in both modes, and in server
 *     mode reads one page and the counts, never the whole list (request counts printed per page);
 *   - a search is POSTed, never put in an address; a filter or a page turn reads again;
 *   - a 404 (the API switched back) falls back to the legacy list; a 422 shows that query from it;
 *   - the Dashboard reads one summary and no candidate list;
 *   - the booking panel's type-ahead works by keyboard;
 *   - both "Next not reviewed" walks ask the server from the list's query.
 *
 * The existing specs run in server mode too with E2E_LIST_MODE=server (fixtures/harness.ts).
 */
import type { Page } from '@playwright/test';
import { auditA11y } from './fixtures/axe';
import { expect, test, type AppHarness } from './fixtures/harness';
import { serverListOf } from './fixtures/candidate-list-server';
import { MOCK_API_ORIGIN } from './fixtures/env';
import { R1_ROUND_ID } from './fixtures/data';
import { addRubricCohort } from './fixtures/rubric';

test.skip(({ isMobile }) => isMobile, 'the desktop project covers the reads; the phone layout is the same page');

const serverOn = (app: AppHarness) => {
  app.db.me = { ...app.db.me, serverCandidateList: true };
};

/** API requests made since `from`, by method and path. */
function apiCalls(app: AppHarness, from = 0): string[] {
  return app.calls
    .slice(from)
    .filter((c) => c.url.startsWith(MOCK_API_ORIGIN) && c.method !== 'OPTIONS')
    .map((c) => `${c.method} ${new URL(c.url).pathname}`);
}
const count = (calls: string[], what: string) => calls.filter((c) => c === what).length;

/** What the page shows that both modes must agree on. */
async function shownState(page: Page) {
  const heading = (await page.getByRole('heading', { name: /^All candidates/ }).textContent())?.trim() ?? '';
  const names = await page.getByRole('table', { name: 'Candidates in your pipeline' }).locator('tbody tr td:first-child a').allTextContents();
  const pager = (await page.locator('nav[aria-label="candidates pagination"] [role="status"]').textContent())?.trim() ?? '';
  // The colour bar (2026-12-16): its total and its eight numbers.
  const bar = (await page.locator('[data-group-bar] [data-group-total]').textContent())?.trim() ?? '';
  const groups = await page.locator('[data-group-bar] [data-group-count]').allTextContents();
  // The lead type (0218): its three choices and their counts.
  const leadControl = page.locator('[data-lead-filter]');
  const lead = (await leadControl.count()) > 0 ? ((await leadControl.textContent())?.trim() ?? '') : '';
  return { heading, names, pager, bar, groups, lead };
}

function forgetFailedResponses(app: AppHarness) {
  const others = app.consoleErrors.filter((e) => !/Failed to load resource: the server responded with a status of \d+/.test(e));
  app.consoleErrors.splice(0, app.consoleErrors.length, ...others);
}

test.describe('Candidates page', () => {
  for (const address of ['/candidates', '/candidates?status=screened', '/candidates?sort=score&dir=asc&size=25', '/candidates?sort=date&dir=asc', '/candidates?page=2', '/candidates?q=a',
    // 2026-12-16: the groups, a Disconnected reason and a date filter.
    '/candidates?group=select,disconnected', '/candidates?group=disconnected&status=archived_unscreened', '/candidates?added=7d',
    // 0218: a lead type.
    '/candidates?lead=cold']) {
    test(`shows the same thing in both modes at ${address}`, async ({ app, page }) => {
      app.db.reviewMarks.enabled = true;
      await app.goto(address);
      const legacy = await shownState(page);
      const legacyCalls = apiCalls(app);
      // The dev server runs React in StrictMode, which mounts a page twice: each read is made twice
      // (the first cancelled) in BOTH modes. Production makes each once.
      expect(count(legacyCalls, 'GET /api/candidates')).toBeGreaterThanOrEqual(1);

      serverOn(app);
      const from = app.calls.length;
      await app.goto(address);
      const server = await shownState(page);
      const serverCalls = apiCalls(app, from);
      expect(server).toEqual(legacy);
      expect(count(serverCalls, 'GET /api/candidates')).toBe(0);
      const pageReads = count(serverCalls, 'GET /api/candidates/page') + count(serverCalls, 'POST /api/candidates/page');
      const facetReads = count(serverCalls, 'GET /api/candidates/facets') + count(serverCalls, 'POST /api/candidates/facets');
      expect(pageReads).toBeGreaterThanOrEqual(1);
      expect(pageReads).toBeLessThanOrEqual(2);
      expect(facetReads).toBe(pageReads);
      console.log(`[s11] ${address} legacy ${legacyCalls.length} requests (${legacyCalls.join(', ')}); server ${serverCalls.length} (${serverCalls.join(', ')})`);
      app.expectHealthy();
    });
  }

  test('a search is POSTed after the typing settles, never put in an address', async ({ app, page }) => {
    serverOn(app);
    await app.goto('/candidates');
    const from = app.calls.length;
    await page.getByRole('searchbox', { name: 'Search candidates' }).pressSequentially('an', { delay: 40 });
    await expect(page).toHaveURL(/q=an/);
    await expect.poll(() => apiCalls(app, from)).toContain('POST /api/candidates/page');
    await app.settle();
    const calls = app.calls.slice(from).filter((c) => c.method !== 'OPTIONS');
    expect(calls.filter((c) => c.url.includes('q=an'))).toEqual([]);
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/api/candidates/page'))).toBe(true);
    // Two letters typed, one read of each kind.
    expect(calls.filter((c) => c.url.endsWith('/api/candidates/page')).length).toBe(1);
    app.expectHealthy();
  });

  test('a page turn reads one page of rows, and the counts are not read again', async ({ app, page }) => {
    serverOn(app);
    await app.goto('/candidates');
    const from = app.calls.length;
    await page.getByRole('button', { name: 'Next page' }).click();
    await expect(page).toHaveURL(/page=2/);
    await expect.poll(() => apiCalls(app, from)).toEqual(['GET /api/candidates/page']);
    await app.settle();
    expect(apiCalls(app, from)).toEqual(['GET /api/candidates/page']);
    app.expectHealthy();
  });

  test('passes an accessibility audit in server mode', async ({ app, page }, testInfo) => {
    app.db.reviewMarks.enabled = true;
    serverOn(app);
    await app.goto('/candidates');
    await auditA11y(page, testInfo, 'candidates-server-mode', { strict: true });
    app.expectHealthy();
  });

  test('a read model a moment behind says "Updating counts…", then a quiet line with Refresh', async ({ app, page }) => {
    serverOn(app);
    serverListOf(app.db).pending = 3;
    await page.goto('/candidates');
    await expect(page.getByText('Updating counts…')).toBeVisible();
    await expect(page.getByText('Counts may be a few seconds behind.')).toBeVisible({ timeout: 8000 });
    serverListOf(app.db).pending = 0;
    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect(page.getByText('Counts may be a few seconds behind.')).toHaveCount(0);
    app.expectHealthy();
  });

  test('a search matching more than 50,000 says so and never a wrong exact number', async ({ app, page }) => {
    serverOn(app);
    serverListOf(app.db).capped = true;
    await app.goto('/candidates?q=a');
    await expect(page.getByRole('heading', { name: /^All candidates/ })).toContainText('50,000+ of');
    await expect(page.locator('nav[aria-label="candidates pagination"] [role="status"]')).toContainText('of 50,000+ candidates');
    app.expectHealthy();
  });

  test('a 404 (the API switched back) falls back to the legacy list, and the page stays whole', async ({ app, page }) => {
    serverOn(app);
    serverListOf(app.db).off = true;
    await app.goto('/candidates');
    await expect(page.getByRole('table', { name: 'Candidates in your pipeline' })).toBeVisible();
    expect(count(apiCalls(app), 'GET /api/candidates')).toBe(1);
    await expect(page.getByText(/couldn't load/)).toHaveCount(0);
    forgetFailedResponses(app);
    app.expectHealthy();
  });

  test('a 422 shows that one query from the legacy list, and the next from the server', async ({ app, page }) => {
    serverOn(app);
    serverListOf(app.db).unsupported = ['assessed'];
    await app.goto('/candidates');
    const legacyStart = app.calls.length;
    await app.goto('/candidates?assessed=1');
    const assessed = await shownState(page);
    expect(count(apiCalls(app, legacyStart), 'GET /api/candidates')).toBe(1);
    await expect(page.getByText(/couldn't load/)).toHaveCount(0);
    // The same address in legacy mode shows the same thing.
    app.db.me = { ...app.db.me, serverCandidateList: undefined };
    await app.goto('/candidates?assessed=1');
    expect(await shownState(page)).toEqual(assessed);
    forgetFailedResponses(app);
    app.expectHealthy();
  });
});

test.describe('the rubric filter in server mode', () => {
  const BACKEND_JOB = '80000001-0000-4000-8000-000000000001';
  const filtersButton = (page: Page) => page.getByRole('button', { name: /^Filters(, \d+ active)?$/ });
  const rubric = (page: Page) => page.getByRole('dialog', { name: 'Filters' }).getByRole('group', { name: 'Rubric' });
  const done = (page: Page) => page.getByRole('dialog', { name: 'Filters' }).getByRole('button', { name: 'Done' }).click();
  const groupText = async (page: Page) => {
    await filtersButton(page).click();
    const text = (await rubric(page).textContent())?.trim() ?? '';
    await done(page);
    return text;
  };
  /** The facets reads since `from`, each with its `rubric_group` (null: the group was asked for). */
  const groupAsks = (app: AppHarness, from: number) =>
    app.calls
      .slice(from)
      .filter((c) => c.method !== 'OPTIONS' && new URL(c.url).pathname === '/api/candidates/facets')
      .map((c) => new URL(c.url).searchParams.get('rubric_group'));

  test('a job with a rubric and its ticks stay on the server: no whole list, the group and rows as in legacy mode', async ({ app, page }) => {
    addRubricCohort(app.db);
    app.db.reviewMarks.enabled = true;
    // Legacy mode: the group and the ticked view.
    await app.goto(`/candidates?job=${BACKEND_JOB}`);
    const legacyGroup = await groupText(page);
    await app.goto(`/candidates?job=${BACKEND_JOB}&rubric=communication_clarity%3A3.4`);
    const legacyTicked = await shownState(page);

    serverOn(app);
    const from = app.calls.length;
    await app.goto(`/candidates?job=${BACKEND_JOB}`);
    expect(await groupText(page)).toEqual(legacyGroup);
    // Tick through the panel: the rows narrow on the server, the group is not counted again.
    await filtersButton(page).click();
    await rubric(page).getByRole('group', { name: 'Communication clarity' }).getByRole('checkbox', { name: 'Communication clarity: Good' }).check();
    await rubric(page).getByRole('group', { name: 'Communication clarity' }).getByRole('checkbox', { name: 'Communication clarity: Excellent' }).check();
    await done(page);
    await expect(page).toHaveURL(/rubric=communication_clarity%3A3\.4/);
    await app.settle();
    expect(await shownState(page)).toEqual(legacyTicked);
    const calls = apiCalls(app, from);
    expect(count(calls, 'GET /api/candidates')).toBe(0);
    // One full group for the job; every later counts read says rubric_group=0 (the dev server's
    // double mount may ask the first one twice).
    const asks = groupAsks(app, from);
    expect(asks.filter((a) => a === null).length).toBeGreaterThanOrEqual(1);
    expect(asks.filter((a) => a === null).length).toBeLessThanOrEqual(2);
    expect(asks.at(-1)).toBe('0');
    console.log(`[s11b] rubric job server requests: ${calls.join(', ')}`);
    app.expectHealthy();
  });

  test('an API without rubric counts: rubric views are the legacy list, as before', async ({ app, page }) => {
    addRubricCohort(app.db);
    serverOn(app);
    serverListOf(app.db).noRubricCounts = true;
    await app.goto('/candidates');
    const from = app.calls.length;
    await app.goto(`/candidates?job=${BACKEND_JOB}`);
    expect(count(apiCalls(app, from), 'GET /api/candidates')).toBeGreaterThanOrEqual(1);
    await filtersButton(page).click();
    await expect(rubric(page)).toContainText('Communication clarity');
    await done(page);
    app.expectHealthy();
  });
});

test.describe('Dashboard', () => {
  test('reads its figures from one summary, and shows the same figures as legacy', async ({ app, page }) => {
    await app.goto('/dashboard');
    const figures = async () => page.getByRole('group', { name: 'Pipeline' }).getByRole('link').allTextContents();
    const legacy = await figures();
    const legacyCalls = apiCalls(app);
    serverOn(app);
    const from = app.calls.length;
    await app.goto('/dashboard');
    expect(await figures()).toEqual(legacy);
    const serverCalls = apiCalls(app, from);
    expect(count(serverCalls, 'GET /api/dashboard/summary')).toBeGreaterThanOrEqual(1);
    expect(count(serverCalls, 'GET /api/dashboard/summary')).toBe(count(legacyCalls, 'GET /api/candidates/summary'));
    expect(count(serverCalls, 'GET /api/candidates/summary')).toBe(0);
    // No candidate list at all: the chart, the phone notice and the work queue's names come with the
    // summary and the intents.
    expect(count(serverCalls, 'GET /api/candidates')).toBe(0);
    console.log(`[s11] /dashboard legacy ${legacyCalls.length} requests (${legacyCalls.join(', ')}); server ${serverCalls.length} (${serverCalls.join(', ')})`);
    app.expectHealthy();
  });
});

test.describe('Booking a phone screening', () => {
  test('finds a candidate by type-ahead and keyboard, reading no list', async ({ app, page }, testInfo) => {
    serverOn(app);
    await app.goto('/phone-calendar');
    const from = app.calls.length;
    await page.getByRole('button', { name: 'Book a screening' }).click();
    const field = page.getByRole('combobox', { name: 'Candidate' });
    await field.pressSequentially(app.db.candidates[0]!.name!.slice(0, 4), { delay: 30 });
    await expect(page.getByRole('listbox', { name: 'Candidate' })).toBeVisible();
    await field.press('ArrowDown');
    await field.press('ArrowUp');
    await field.press('Enter');
    await expect(field).toHaveValue(/\S/);
    await expect(field).toHaveAttribute('aria-expanded', 'false');
    const calls = apiCalls(app, from);
    expect(count(calls, 'GET /api/candidates')).toBe(0);
    expect(count(calls, 'POST /api/candidates/pick')).toBeGreaterThan(0);
    await auditA11y(page, testInfo, 'booking-type-ahead', { strict: true });
    app.expectHealthy();
  });
});

test.describe('Next not reviewed', () => {
  test('the candidate walk asks the server from the list query the list handed over', async ({ app, page }) => {
    app.db.reviewMarks.enabled = true;
    serverOn(app);
    await app.goto('/candidates?review=not_reviewed');
    const first = page.getByRole('table', { name: 'Candidates in your pipeline' }).locator('tbody tr td:first-child a').first();
    await first.click();
    await app.settle();
    const phoneTab = page.getByRole('tab', { name: /Phone screening/ });
    if ((await phoneTab.getAttribute('aria-selected')) !== 'true') await phoneTab.click();
    const link = page.getByRole('link', { name: /^Next not reviewed/ });
    await expect(link).toBeVisible();
    expect(app.calls.some((c) => c.url.includes('/api/candidates/review-next?review=not_reviewed&current='))).toBe(true);
    const before = page.url();
    await link.click();
    await app.settle();
    expect(page.url()).not.toBe(before);
    // The next page was handed the list's query, not id lists.
    const handed = await page.evaluate(() => (history.state as { usr?: Record<string, unknown> } | null)?.usr ?? null);
    expect(handed).toEqual({ listSearch: '?review=not_reviewed', listQuery: 'review=not_reviewed' });
    app.expectHealthy();
  });

  test('the R1 walk asks the server from the R1 list query', async ({ app, page }) => {
    app.db.reviewMarks.enabled = true;
    serverOn(app);
    await app.goto(`/interviews/${R1_ROUND_ID}`);
    await expect(page.locator('[data-next-not-reviewed]').first()).toBeAttached();
    expect(app.calls.some((c) => c.url.includes('/api/interview-rounds/review-next?current='))).toBe(true);
    // The legacy walk's own read of the view (a page of 50) is not made; the sidebar's count read is.
    expect(app.calls.some((c) => new URL(c.url).pathname === '/api/interview-rounds' && new URL(c.url).searchParams.get('page_size') === '50')).toBe(false);
    app.expectHealthy();
  });
});
