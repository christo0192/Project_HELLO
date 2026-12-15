/**
 * Offline UI checks for every recruiter/admin route and key state.
 *
 * The app under test is the REAL app on the Vite dev server; only its
 * backends are fake (see fixtures/harness.ts). Every case asserts that:
 *   - the route's <h1> and a data-dependent landmark render;
 *   - nothing was logged as an error and no request escaped the mocks;
 *   - at 390 px (the `mobile` project) the page never scrolls sideways;
 *   - axe finds nothing blocking — STRICTLY (serious/critical fail the test)
 *     for every key state, the surfaces the redesign rebuilt; REPORTED to
 *     .artifacts/axe-summary.json for the legacy routes unless
 *     E2E_AXE_STRICT=1 (see fixtures/axe.ts).
 *
 * A route flagged `knownIssue` runs a PINNED defect check instead: it must
 * fail in exactly the recorded way and no other (see `KnownDefect` in
 * fixtures/routes.ts).
 *
 * The `.e2e.ts` suffix keeps these out of vitest (`src/**\/*.test.*`).
 */

import type { Page } from '@playwright/test';
import { auditA11y } from './fixtures/axe';
import { MOCK_API_ORIGIN, MOCK_SUPABASE_ORIGIN } from './fixtures/env';
import { KEY_STATES, openRoute, revealAddMetric } from './fixtures/flows';
import { horizontalOverflow } from './fixtures/layout';
import { CORS_HEADERS, expect, test } from './fixtures/harness';
import { ERROR_BOUNDARY_TEXT, ROUTES } from './fixtures/routes';
import { REALTIME_PATH } from './fixtures/supabase';

interface WebSocketProbe {
  /** The first frame the socket received, JSON-parsed. */
  message?: unknown;
  /** How the socket closed, if it closed before any frame arrived. */
  closed?: { code: number; reason: string };
  timedOut?: true;
}

/**
 * Open a WebSocket FROM THE PAGE (so it goes through the harness's WebSocket
 * routes, exactly as the app's own would), optionally send one frame once it
 * opens, and report the first thing that happens to it.
 */
function probeWebSocket(page: Page, url: string, firstFrame: unknown = null): Promise<WebSocketProbe> {
  return page.evaluate(
    ([target, frame]) =>
      new Promise<WebSocketProbe>((resolve) => {
        const ws = new WebSocket(target);
        const timer = setTimeout(() => resolve({ timedOut: true }), 5_000);
        ws.addEventListener('open', () => {
          if (frame !== null) ws.send(JSON.stringify(frame));
        });
        ws.addEventListener('message', (event) => {
          clearTimeout(timer);
          resolve({ message: JSON.parse(String(event.data)) as unknown });
          ws.close();
        });
        ws.addEventListener('close', (event) => {
          clearTimeout(timer);
          resolve({ closed: { code: event.code, reason: event.reason } });
        });
      }),
    [url, firstFrame] as const,
  );
}

test.describe('recruiter/admin routes', () => {
  for (const route of ROUTES) {
    const defect = route.knownIssue;

    if (defect) {
      // PINNED KNOWN DEFECT — deliberately NOT `test.fail`, which would accept
      // ANY failure (a different crash, an auth redirect, an unmocked call).
      // This passes only while the route fails in exactly the recorded way.
      // When the v2 session crash is fixed (a follow-up PR), this test turns
      // RED on purpose: remove `knownIssue` from the route in routes.ts and
      // it runs the full route checks below again.
      test(`${route.name} (${route.path}) — pinned known defect`, async ({ app, page }, testInfo) => {
        testInfo.annotations.push({ type: 'known defect', description: defect.reason });

        await app.goto(route.path);
        // Not bounced elsewhere (e.g. to sign-in): the crash is the route's own.
        expect(new URL(page.url()).pathname, 'the route must not redirect').toBe(new URL(route.path, page.url()).pathname);
        await expect(
          page.getByRole('alert').filter({ hasText: ERROR_BOUNDARY_TEXT }),
          'the pinned crash must land in the error boundary — if the page now renders, the defect is fixed: remove `knownIssue`',
        ).toBeVisible();
        await expect
          .poll(() => app.consoleErrors.filter((e) => defect.consoleError.test(e)).length, {
            message: `the console must carry the pinned error ${defect.consoleError}`,
          })
          .toBeGreaterThan(0);

        // Clear ONLY the pinned error, now that it has been seen. Any other
        // console error stays and fails `expectHealthy`, as do unmocked calls
        // and external requests (the fixture's teardown checks those too).
        const others = app.consoleErrors.filter((e) => !defect.consoleError.test(e));
        app.consoleErrors.splice(0, app.consoleErrors.length, ...others);
        app.expectHealthy();
      });
      continue;
    }

    test(`${route.name} (${route.path})`, async ({ app, page }, testInfo) => {
      // Asserts redirect target, <h1> and data landmark on the way in.
      await openRoute(app, route);

      if (testInfo.project.name === 'mobile') {
        expect(await horizontalOverflow(page), 'the page must not scroll sideways at 390 px').toEqual({ overflowPx: 0, offenders: [] });
      }

      // Legacy route: report-only unless E2E_AXE_STRICT=1.
      await auditA11y(page, testInfo, route.name);

      app.expectHealthy();
    });
  }
});

/**
 * The harness's own guarantees, seeded deliberately — the same idea as
 * src/test/SeededViolation.test.tsx for axe: if one of these stops tripping,
 * every green result above is worth less. Each clears what it seeded so the
 * fixture's teardown does not (correctly) fail the test.
 */
test.describe('harness self-checks', () => {
  test('an unmocked API endpoint is answered 500 and recorded', async ({ app, page }) => {
    await app.goto('/dashboard');
    const status = await page.evaluate(async (url) => (await fetch(url)).status, `${MOCK_API_ORIGIN}/api/definitely-not-an-endpoint`);
    expect(status).toBe(500);
    expect(app.unmocked.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual(['GET /api/definitely-not-an-endpoint']);
    app.unmocked.length = 0;
    app.consoleErrors.length = 0; // the browser logs the 500 itself
  });

  test('a request to any other host is blocked and recorded', async ({ app, page }) => {
    await app.goto('/dashboard');
    const outcome = await page.evaluate(() => fetch('https://example.org/beacon').then(() => 'reached', () => 'blocked'));
    expect(outcome).toBe('blocked');
    expect(app.external).toEqual(['GET https://example.org/beacon']);
    app.external.length = 0;
    app.consoleErrors.length = 0;
  });

  test('a WebSocket to any other host is blocked and recorded', async ({ app, page }) => {
    await app.goto('/dashboard');
    // `page.route` never sees WebSockets; this is the separate catch-all's job.
    const probe = await probeWebSocket(page, 'wss://example.org/socket');
    expect(probe, 'the page must see its socket closed by the harness, never connected').toEqual({
      closed: { code: 1008, reason: 'E2E: external WebSocket blocked' },
    });
    // Recorded exactly like an external HTTP request: `app.external` is what
    // `expectHealthy` and the fixture's teardown fail the test on.
    expect(app.external).toEqual(['WEBSOCKET wss://example.org/socket']);
    app.external.length = 0;
    app.consoleErrors.length = 0;
  });

  test('the Realtime mock takes precedence over the WebSocket guard, and only on the mock host', async ({ app, page }) => {
    await app.goto('/dashboard');
    // The guard (`/.*/`) also matches this URL. The mock answering proves the
    // later-registered route wins, as harness.ts relies on.
    const join = ['1', '1', 'realtime:e2e-self-check', 'phx_join', { config: {} }];
    const mocked = await probeWebSocket(page, `${MOCK_SUPABASE_ORIGIN.replace(/^http/, 'ws')}${REALTIME_PATH}?vsn=2.0.0`, join);
    expect(mocked).toEqual({ message: ['1', '1', 'realtime:e2e-self-check', 'phx_reply', { status: 'ok', response: { postgres_changes: [] } }] });
    expect(app.external, 'the mock Realtime socket is not external').toEqual([]);

    // The same path on any other host is not the mock's to answer.
    const foreign = `wss://realtime.example.org${REALTIME_PATH}?vsn=2.0.0`;
    const blocked = await probeWebSocket(page, foreign, join);
    expect(blocked).toEqual({ closed: { code: 1008, reason: 'E2E: external WebSocket blocked' } });
    expect(app.external).toEqual([`WEBSOCKET ${foreign}`]);
    app.external.length = 0;
    app.consoleErrors.length = 0;
  });

  test('console errors are captured', async ({ app, page }) => {
    await app.goto('/dashboard');
    await page.evaluate(() => console.error('seeded console error'));
    await expect.poll(() => app.consoleErrors).toContain('seeded console error');
    app.consoleErrors.length = 0;
  });

  test('the fabricated session is an admin whose calls carry the bearer token', async ({ app, page }) => {
    await app.goto('/mission-control');
    await expect(page.getByRole('link', { name: 'Ashby Live Jobs' })).toBeVisible();

    // The seeded token claims admin…
    const claims = await page.evaluate(() => {
      const key = Object.keys(localStorage).find((k) => /^sb-.*-auth-token$/.test(k));
      const session = key ? (JSON.parse(localStorage.getItem(key) ?? '{}') as { access_token?: string }) : {};
      const [, payload] = (session.access_token ?? '..').split('.');
      return JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as Record<string, unknown>;
    });
    expect(claims).toMatchObject({ aal: 'aal2', app_role: 'admin', app_metadata: { role: 'admin' } });

    // …but claims alone prove nothing about the APP: it must have sent that
    // token and been answered. The product role comes from `GET /api/me`.
    const apiCalls = app.calls.filter((c) => c.url.startsWith(`${MOCK_API_ORIGIN}/api/`));
    const me = apiCalls.filter((c) => c.method === 'GET' && new URL(c.url).pathname === '/api/me');
    expect(me.length, 'the app must ask GET /api/me for the role').toBeGreaterThan(0);
    expect(
      me.map(({ status, authorized }) => ({ status, authorized })),
      'GET /api/me must carry the seeded bearer token and be answered 200',
    ).toEqual(me.map(() => ({ status: 200, authorized: true })));
    expect(
      apiCalls.filter((c) => !c.authorized).map((c) => `${c.method} ${c.url}`),
      'API calls sent without the seeded session\'s bearer token',
    ).toEqual([]);
    app.expectHealthy();
  });

  test('a hard load asks the API for the role without first asking Supabase for the user', async ({ app, page }) => {
    await app.goto('/mission-control');
    await expect(page.getByRole('link', { name: 'Ashby Live Jobs' })).toBeVisible();

    // The real supabase-js is running, so this catches any path to the retired
    // MFA factor list (GET /auth/v1/user), not only the one call a unit test mocks.
    const paths = app.calls.map((c) => new URL(c.url).pathname);
    expect(paths).toContain('/api/me');
    expect(paths.filter((path) => path === '/auth/v1/user')).toEqual([]);
    app.expectHealthy();
  });

  test('a session revoked on the server signs out on a hard load, through the 401 from /api/me', async ({ app, page }) => {
    // The retired factor list also cleared a session Supabase said was gone. The
    // real guarantee is this one: the API validates the token on every request,
    // and the real api-client turns its 401 into a sign-out.
    await page.route(`${MOCK_API_ORIGIN}/api/me`, async (route) => {
      if (route.request().method() === 'OPTIONS') return route.fallback();
      await route.fulfill({
        status: 401,
        headers: { 'access-control-allow-origin': '*' },
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Invalid or expired token' }),
      });
    });

    await page.goto('/dashboard');

    await expect(page).toHaveURL(/\/login/);
    const sessionKeys = await page.evaluate(() =>
      Object.keys(localStorage).filter((key) => /^sb-.*-auth-token$/.test(key)),
    );
    expect(sessionKeys, 'the local session must be gone').toEqual([]);
    // The browser logs the 401 itself; that is this test's expected state.
    app.consoleErrors.length = 0;
    expect(app.unmocked).toEqual([]);
  });
});

test.describe('key states', () => {
  for (const state of KEY_STATES) {
    test(state.name, async ({ app, page }, testInfo) => {
      test.skip(Boolean(state.mobileOnly) && testInfo.project.name !== 'mobile', 'mobile-only state');

      const subject = await state.run(app);
      await expect(subject).toBeVisible();

      if (testInfo.project.name === 'mobile' && state.fullPage) {
        expect(await horizontalOverflow(page), 'the page must not scroll sideways at 390 px').toEqual({ overflowPx: 0, offenders: [] });
      }

      // Redesigned surface: ALWAYS strict — a serious/critical violation fails.
      await auditA11y(page, testInfo, `state-${state.name}`, { strict: true });

      app.expectHealthy();
    });
  }

  test('Scorebar lists the metric library and authors four-level rubrics', async ({ app }) => {
    expect(app.db.metrics.length, 'the fixture library must hold at least 7 metrics').toBeGreaterThanOrEqual(7);
    const drawer = await KEY_STATES.find((s) => s.name === 'roles-scorebar-top')!.run(app);
    await expect(drawer.getByText(`${app.db.metrics.length} metrics`, { exact: true })).toBeVisible();
    for (const metric of app.db.metrics) {
      await expect(drawer.getByText(metric.name, { exact: true }).first()).toBeAttached();
    }
    // The create form offers exactly the four Ashby-aligned levels.
    await revealAddMetric(drawer);
    for (const level of ['Poor', 'Average', 'Good', 'Excellent']) {
      await expect(drawer.getByText(new RegExp(`\\b${level}\\b`)).first()).toBeVisible();
    }
    app.expectHealthy();
  });

  test('role filters list only Ashby-mapped roles, by title, with no mappings read', async ({ app, page }) => {
    // The seed maps three roles (live, paused, drift) and leaves three
    // unmapped; the roles route flags each (fixtures/api-router.ts). The
    // Candidates dropdown and the Dashboard's Screening scoreboard list the
    // Ashby JOBS instead (one per mapping, each named like its role in this
    // seed), read from /api/candidates/ashby-jobs.
    const MAPPED = ['Data Analyst', 'Frontend Engineer', 'Senior Backend Engineer'];
    const UNMAPPED = ['Site Reliability Engineer', 'Customer Success Associate', 'QA Automation Engineer'];
    const mappingsReads = () =>
      app.calls.filter((c) => c.method === 'GET' && new URL(c.url).pathname.endsWith('/mission-control/mappings'));

    for (const [path, name, all] of [
      ['/dashboard', /^Filter by Ashby job/, 'All jobs'],
      ['/candidates', /^Filter by Ashby job/, 'All jobs'],
    ] as const) {
      await app.goto(path);
      const filter = page.getByRole('button', { name }).first();
      await expect(filter).toBeVisible();
      await filter.click();
      const options = page.getByRole('listbox').first().getByRole('option');
      await expect(options).toHaveText([all, ...MAPPED]);
      for (const title of UNMAPPED) {
        await expect(options.filter({ hasText: title })).toHaveCount(0);
      }
      await page.keyboard.press('Escape');
    }
    expect(mappingsReads(), 'the role filters read the flag off /api/roles, not the mappings list').toEqual([]);
    app.expectHealthy();
  });

  test('the Dashboard Screening scoreboard asks the summary for the chosen Ashby job', async ({ app, page }) => {
    await app.goto('/dashboard');
    const filter = page.getByRole('button', { name: /^Filter by Ashby job/ }).first();
    await expect(filter).toBeVisible();
    await filter.click();
    await page.getByRole('listbox').first().getByRole('option', { name: /^Data Analyst/ }).click();
    await expect(filter).toHaveAccessibleName(/Data Analyst/);
    const summaryReads = () =>
      app.calls
        .filter((c) => c.method === 'GET' && new URL(c.url).pathname.endsWith('/api/funnel/summary'))
        .map((c) => new URL(c.url).searchParams);
    // A job, never a role alongside it.
    await expect.poll(() => summaryReads().some((q) => q.has('job_id') && !q.has('role_id'))).toBe(true);
    expect(summaryReads().some((q) => q.has('job_id') && q.has('role_id'))).toBe(false);
    app.expectHealthy();
  });

  test('Candidates Active / Paused scope follows the Ashby job state', async ({ app, page }) => {
    // Seed: backend = enabled (Live), data = paused, frontend = drift (in
    // neither), the rest unmapped.
    await app.goto('/candidates');
    const scope = page.getByRole('group', { name: 'Filter by Ashby job status' });
    await expect(scope).toBeVisible();
    const jobFilter = page.getByRole('button', { name: /^Filter by Ashby job/ }).first();
    const expectJobs = async (names: string[]) => {
      await jobFilter.click();
      await expect(page.getByRole('listbox').first().getByRole('option')).toHaveText(names);
      await page.keyboard.press('Escape');
    };

    await scope.getByRole('button', { name: /^Active/ }).click();
    await expect(page).toHaveURL(/ashby=active/);
    // The job control keeps listing every job, live and paused: the scope and
    // the job intersect, the scope never narrows the dropdown.
    const allJobs = ['All jobs', 'Data Analyst', 'Frontend Engineer', 'Senior Backend Engineer'];
    await expectJobs(allJobs);
    await expect(page.getByText('Ashby jobs: Active').first()).toBeVisible();

    await scope.getByRole('button', { name: /^Paused/ }).click();
    await expect(page).toHaveURL(/ashby=paused/);
    await expectJobs(allJobs);
    // The router commits the URL a beat before React re-renders; act on the
    // settled UI, as a person would.
    await expect(scope.getByRole('button', { name: /^Paused/ })).toHaveAttribute('aria-pressed', 'true');

    // A job is kept when a segment is chosen, and the URL carries both.
    await jobFilter.click();
    await page.getByRole('listbox').first().getByRole('option', { name: 'Data Analyst' }).click();
    await expect(page).toHaveURL(/job=/);
    await expect(page).toHaveURL(/ashby=paused/);
    await expect(page.getByText('Job: Data Analyst').first()).toBeVisible();
    await scope.getByRole('button', { name: /^Active/ }).click();
    await expect(page).toHaveURL(/job=/);
    await expect(page).toHaveURL(/ashby=active/);
    await expect(page.getByText('No candidates match these filters')).toBeVisible();
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect(page).not.toHaveURL(/job=|ashby=/);
    await scope.getByRole('button', { name: /^Paused/ }).click();

    await scope.getByRole('button', { name: /^All/ }).click();
    await expect(page).not.toHaveURL(/ashby=/);
    await expectJobs(['All jobs', 'Data Analyst', 'Frontend Engineer', 'Senior Backend Engineer']);
    app.expectHealthy();
  });

  test('Ashby Live Jobs shows every mapping state', async ({ app, page }) => {
    await app.goto('/ashby-mission-control');
    // In words (enabled / paused / drift on the wire).
    for (const status of ['Live', 'Paused', 'Out of sync']) {
      await expect(page.getByText(status, { exact: true }).first()).toBeVisible();
    }
    app.expectHealthy();
  });

  test('Ashby Live Jobs: AI Screening adds a job live with no agent, and TA Screening stays as it was', async ({ app, page }, testInfo) => {
    await app.goto('/ashby-mission-control');
    const screeningRows = await page.getByRole('heading', { name: 'Job mappings' }).count();
    expect(screeningRows).toBe(1);
    const screeningCount = app.db.ashby.mappings.length;
    await page.getByRole('button', { name: 'AI Screening · Lexy' }).click();
    await expect(page.getByRole('heading', { name: 'AI screening jobs' })).toBeVisible();
    await expect(page.getByText('No jobs are open for AI screening yet.')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Job mappings' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Add mapping', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Add AI screening job' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText('Role', { exact: true })).toHaveCount(0);
    await app.settle();
    await dialog.getByLabel('Ashby job').first().click();
    const listbox = page.getByRole('listbox').first();
    await expect(listbox.getByRole('group', { name: 'Already in TA Screening' })).toBeVisible();
    const free = listbox.getByRole('option').and(page.locator(':not([aria-disabled="true"])')).first();
    const title = ((await free.textContent()) ?? '').trim();
    await free.click();
    await dialog.getByRole('button', { name: 'Make it live' }).click();
    await expect(dialog).toHaveCount(0);
    const list = page.getByRole('list', { name: 'AI screening jobs' });
    await expect(list.getByText('Live', { exact: true })).toBeVisible();
    expect(app.db.ashby.mappings.filter((m) => (m as { kind?: string }).kind === 'r1_interview')).toHaveLength(1);
    expect(title.length).toBeGreaterThan(0);
    await auditA11y(page, testInfo, 'ashby-ai-interview', { strict: true });
    // Back to TA Screening: the same list as before, without the new AI Screening row.
    await page.getByRole('button', { name: 'TA Screening · Christy' }).click();
    await expect(page.getByRole('heading', { name: 'Job mappings' })).toBeVisible();
    expect(app.db.ashby.mappings.length).toBe(screeningCount + 1);
    app.expectHealthy();
  });

  test('Ashby Live Jobs: an AI Screening job can be paused, resumed and deleted (Delete only once paused)', async ({ app, page }) => {
    const job = app.db.ashby.jobs.find((j) => j.status === 'Open' && !app.db.ashby.mappings.some((m) => m.externalJobId === j.id))!;
    app.db.ashby.mappings.push({ id: 'e2e-interview-1', externalJobId: job.id, status: 'enabled', statusReason: null, deliveryMode: 'manual',
      hasAiStage: false, hasTaStage: false, label: job.title, roleId: null, kind: 'r1_interview', updatedAt: '2026-12-01T00:00:00.000Z' } as never);
    await app.goto('/ashby-mission-control');
    await page.getByRole('button', { name: 'AI Screening · Lexy' }).click();
    const list = page.getByRole('list', { name: 'AI screening jobs' });
    const row = list.getByRole('listitem').first();
    await expect(row.getByText('Live', { exact: true })).toBeVisible();
    // Delete is off while live.
    await row.getByRole('button', { name: /^More actions for / }).click();
    await expect(page.getByRole('menuitem', { name: /Delete/ })).toHaveAttribute('aria-disabled', 'true');
    await page.keyboard.press('Escape');
    await row.getByRole('button', { name: 'Pause' }).click();
    await expect(row.getByText('Paused', { exact: true })).toBeVisible();
    await row.getByRole('button', { name: 'Resume' }).click();
    await expect(row.getByText('Live', { exact: true })).toBeVisible();
    await row.getByRole('button', { name: 'Pause' }).click();
    await expect(row.getByText('Paused', { exact: true })).toBeVisible();
    await row.getByRole('button', { name: /^More actions for / }).click();
    await page.getByRole('menuitem', { name: /Delete/ }).click();
    const confirm = page.getByRole('dialog', { name: 'Delete this AI screening job?' });
    await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page.getByText('No jobs are open for AI screening yet.')).toBeVisible();
    expect(app.db.ashby.mappings.some((m) => m.id === 'e2e-interview-1')).toBe(false);
    app.expectHealthy();
  });

  test('Ashby Live Jobs says when a list is cut, and when a row could not be read', async ({ app, page }, testInfo) => {
    const [first] = app.db.ashby.workflows;
    app.db.ashby.mappingsTruncated = true;
    app.db.ashby.workflowsTruncated = true;
    app.db.ashby.workflows = [
      { ...first, lifecycle: 'ready', terminalState: null, sessionId: 'session-unread', sessionStatus: null, heldForEvidence: false },
      { ...first, applicationLinkId: 'link-unread', externalApplicationId: 'app_unread', lifecycle: 'writeback_pending', terminalState: null, sessionStatus: 'completed', heldForEvidence: null },
    ];
    await app.goto('/ashby-mission-control');

    await expect(page.getByText('Newest 2', { exact: true })).toBeVisible();
    await expect(page.getByText(/^In the newest 2 applications: .*Older applications are not shown or counted\.$/)).toBeVisible();
    await expect(page.getByText(/^In the newest \d+ mappings: .*Older mappings are not shown or counted\.$/)).toBeVisible();
    await expect(page.getByText('Session status unknown', { exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Open session' })).toBeVisible();
    await expect(page.getByRole('button', { name: /invite link/ })).toHaveCount(0);
    await expect(page.getByText('Evidence hold unknown', { exact: true })).toBeVisible();
    await expect(page.getByText(/1 with a session status that could not be read and 1 with an evidence hold that could not be read\./)).toBeVisible();
    await expect(page.getByText('Thin call, no scorecard', { exact: true })).toHaveCount(0);
    await auditA11y(page, testInfo, 'ashby-cut-and-unknown', { strict: true });
    app.expectHealthy();
  });

  test('Ashby Add mapping does not offer a job mapped past the cut of the list as free', async ({ app, page }) => {
    const pastTheCut = app.db.ashby.jobs.find((job) => job.title === 'Site Reliability Engineer')!;
    app.db.ashby.mappingsTruncated = true;
    app.db.ashby.mappedJobIds = [...app.db.ashby.mappings.map((m) => m.externalJobId), pastTheCut.id];
    await app.goto('/ashby-mission-control');
    await page.getByRole('button', { name: 'Add mapping', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Add job mapping' });
    await expect(dialog).toBeVisible();
    await app.settle();
    await dialog.getByLabel('Ashby job').first().click();
    const mapped = page.getByRole('listbox').first().getByRole('group', { name: 'Already mapped' });
    await expect(mapped.getByRole('option', { name: /^Site Reliability Engineer .*Mapped$/ })).toHaveAttribute('aria-disabled', 'true');
    app.expectHealthy();
  });

  test('Mission Control Sessions never calls a cut page a total, and says the table holds fewer', async ({ app, page }, testInfo) => {
    const [first] = app.db.adminSessions;
    app.db.adminSessions = Array.from({ length: 100 }, (_, i) => ({
      ...first,
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      status: i < 34 ? 'failed' : 'waiting',
    }));
    app.db.adminSessionsTruncated = true;
    await app.goto('/mission-control');
    await page.getByRole('tab', { name: 'Sessions' }).click();

    await expect(page.getByText('The 100 most recently updated · 34 closed', { exact: true })).toBeVisible();
    await expect(page.getByText(/hold the 50 most recently updated\. Older sessions cannot be overridden from here\./)).toBeVisible();
    await auditA11y(page, testInfo, 'mission-control-sessions-cut', { strict: true });
    app.expectHealthy();
  });
});

/**
 * A halt raised while a recruiter is on a page that says calls go out in the
 * window. The read is answered as the failed reads below are, by a route
 * registered after the harness's. The harness answers `/api/phone/halt-state`
 * 404, as production does today, so the shell reads the health route.
 */
test.describe('a calling halt is said outside Mission Control', () => {
  test('on the pages a recruiter works from, with no Halt button there', async ({ app, page }, testInfo) => {
    await page.route(`${MOCK_API_ORIGIN}/api/phone/health`, (route) =>
      route.request().method() === 'GET'
        ? route.fulfill({
            status: 200,
            headers: CORS_HEADERS(route),
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              enabled: true,
              status: 'ok',
              reasons: ['admission_halted'],
              admission: { control_present: true, halted: true, halt_reason: 'operator_pause' },
            }),
          })
        : route.fallback(),
    );
    const line = page.getByRole('status').filter({ hasText: 'Calling halted — operator pause' });

    await app.goto('/phone-calendar');
    await expect(line).toBeVisible();
    await expect(page.getByRole('button', { name: /halt all calling/i })).toHaveCount(0);
    await auditA11y(page, testInfo, 'shell-calling-halted', { strict: true });

    await app.goto('/candidates');
    await expect(line).toBeVisible();
    app.expectHealthy();
  });

  // M045: an API with the light route. The shell reads the switch from it, and never the audited health read.
  test('from /api/phone/halt-state when the API has it, without the health read', async ({ app, page }) => {
    await page.route(`${MOCK_API_ORIGIN}/api/phone/halt-state`, (route) =>
      route.request().method() === 'GET'
        ? route.fulfill({
            status: 200,
            headers: CORS_HEADERS(route),
            contentType: 'application/json',
            body: JSON.stringify({ enabled: true, admission: { control_present: true, halted: true, halt_reason: 'legal_hold' } }),
          })
        : route.fallback(),
    );
    await app.goto('/candidates');
    await expect(page.getByRole('status').filter({ hasText: 'Calling halted — legal hold' })).toBeVisible();
    await app.goto('/phone-calendar');
    await expect(page.getByRole('status').filter({ hasText: 'Calling halted — legal hold' })).toBeVisible();
    // The harness records every call it answers; the light route was answered by the override above.
    expect(app.calls.filter((c) => new URL(c.url).pathname === '/api/phone/health')).toEqual([]);
    app.expectHealthy();
  });
});

/**
 * Failed reads, in a real browser: what #396's fail-closed 503 looks like on
 * screen. Each read is answered by a route registered after the harness's, so
 * it wins for GET and falls back for the CORS preflight the harness answers.
 */
test.describe('a failed read stays where it happened', () => {
  async function failRead(page: Page, path: string, status: number, body: unknown) {
    const url = `${MOCK_API_ORIGIN}${path}`;
    await page.route(url, (route) =>
      route.request().method() === 'GET'
        ? route.fulfill({ status, headers: CORS_HEADERS(route), contentType: 'application/json', body: JSON.stringify(body) })
        : route.fallback(),
    );
    return () => page.unroute(url);
  }

  /** Chromium logs every non-2xx itself. Clear only that; anything else still fails the test. */
  function forgetFailedResponses(app: { consoleErrors: string[] }) {
    const others = app.consoleErrors.filter((e) => !/Failed to load resource: the server responded with a status of \d+/.test(e));
    app.consoleErrors.splice(0, app.consoleErrors.length, ...others);
  }

  const reads = (app: { calls: { method: string; url: string }[] }, path: string) =>
    app.calls.filter((c) => c.method === 'GET' && new URL(c.url).pathname === path).length;

  test('Dashboard: a list 503 leaves the other panels, in plain words, with a Retry for the list alone', async ({ app, page }, testInfo) => {
    const heal = await failRead(page, '/api/candidates', 503, { error: 'service_unavailable' });
    await app.goto('/dashboard');

    await expect(page.getByRole('heading', { name: 'Dashboard', level: 1 })).toBeVisible();
    const pipeline = page.getByRole('group', { name: 'Pipeline' });
    await expect(pipeline.getByRole('alert')).toContainText('The candidate list did not load.');
    await expect(pipeline.getByText('Could not load')).toHaveCount(4);
    await expect(page.locator('body')).not.toContainText('service_unavailable');
    await expect(page.getByText('No candidates yet')).toHaveCount(0);

    // Fed by something else, and still there with their data.
    await expect(page.getByRole('link', { name: /average assessment score/i })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Screening performance' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Phone schedule' }).getByRole('group', { name: 'Appointments' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Action queue' })).toBeVisible();
    for (const name of ['Pipeline by stage', 'Candidates added', 'Recent candidates']) {
      await expect(page.getByRole('region', { name }).getByRole('button', { name: 'Try again' })).toBeVisible();
    }
    await auditA11y(page, testInfo, 'dashboard-list-503', { strict: true });

    const others = ['/api/me', '/api/candidates/summary', '/api/notifications', '/api/phone/calendar'].map((p) => [p, reads(app, p)] as const);
    await heal();
    // By keyboard: the button unmounts, and focus must not fall to the body.
    await pipeline.getByRole('button', { name: 'Try again' }).press('Enter');
    await expect(pipeline).toBeFocused();

    await expect(pipeline.getByRole('link', { name: /^Candidates: \d+/ })).toBeVisible();
    await expect(pipeline).toBeFocused();
    await expect(page.getByRole('table', { name: 'Pipeline by stage data' })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    for (const [p, before] of others) expect(reads(app, p), `${p} must not be read again`).toBe(before);

    forgetFailedResponses(app);
    app.expectHealthy();
  });

  test('Dashboard: a summary 503 stays in Assessments, whose Retry reloads only the summary', async ({ app, page }, testInfo) => {
    const heal = await failRead(page, '/api/candidates/summary', 503, { error: 'service_unavailable' });
    await app.goto('/dashboard');

    const panel = page.getByRole('region', { name: 'Assessments' });
    await expect(panel.getByRole('alert')).toContainText('could not complete this');
    await expect(page.locator('body')).not.toContainText('service_unavailable');
    await expect(page.getByRole('link', { name: /^Candidates: \d+/ })).toBeVisible();
    await auditA11y(page, testInfo, 'dashboard-summary-503', { strict: true });

    const listReads = reads(app, '/api/candidates');
    await heal();
    await panel.getByRole('button', { name: 'Try again' }).click();

    await expect(panel.getByRole('link', { name: /average assessment score/i })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(reads(app, '/api/candidates')).toBe(listReads);

    forgetFailedResponses(app);
    app.expectHealthy();
  });

  test('Dashboard: a phone calendar failure stays in its panel, whose Retry reloads only the schedule', async ({ app, page }, testInfo) => {
    const heal = await failRead(page, '/api/phone/calendar**', 500, { error: 'phone_read_error' });
    await app.goto('/dashboard');

    const panel = page.getByRole('region', { name: 'Phone schedule' });
    await expect(panel.getByRole('alert')).toContainText('Phone data could not be read');
    await expect(page.locator('body')).not.toContainText('phone_read_error');
    await expect(page.getByRole('link', { name: /^Candidates: \d+/ })).toBeVisible();
    await auditA11y(page, testInfo, 'dashboard-phone-500', { strict: true });

    const listReads = reads(app, '/api/candidates');
    await heal();
    await panel.getByRole('button', { name: 'Try again' }).press('Enter');
    await expect(panel).toBeFocused();

    await expect(panel.getByRole('group', { name: 'Appointments' })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(reads(app, '/api/candidates')).toBe(listReads);

    forgetFailedResponses(app);
    app.expectHealthy();
  });

  // M045 S8: the Dashboard no longer asks /api/me itself. The sign-in check does, once, before any page
  // renders; when that read fails, `ProtectedRoute` holds every page back with its own panel and Retry.
  test('Dashboard: a failed /api/me is the sign-in check\'s panel, with no page behind it', async ({ app, page }, testInfo) => {
    const heal = await failRead(page, '/api/me', 503, { error: 'service_unavailable' });
    await app.goto('/dashboard');

    const alert = page.getByRole('alert');
    await expect(alert).toContainText("We couldn't check your access.");
    await expect(page.locator('body')).not.toContainText('service_unavailable');
    await expect(page.getByRole('heading', { name: 'Dashboard', level: 1 })).toHaveCount(0);
    // Nothing of the page was read while access was unknown.
    expect(reads(app, '/api/candidates')).toBe(0);
    await auditA11y(page, testInfo, 'access-check-failed', { strict: true });

    await heal();
    await alert.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('heading', { name: 'Dashboard', level: 1 })).toBeVisible();
    await expect(page.getByRole('link', { name: /^Candidates: \d+/ })).toBeVisible();

    forgetFailedResponses(app);
    app.expectHealthy();
  });

  test('Dashboard: nothing moves when a slow list lands, and the queue never shows a nameless link', async ({ app, page }) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route(`${MOCK_API_ORIGIN}/api/candidates`, async (route) => {
      if (route.request().method() === 'GET') await held;
      await route.fallback();
    });
    // Not `app.goto`: it waits for the page to settle, which this list holds off.
    await page.goto('/dashboard');

    const hero = page.getByRole('group', { name: 'Pipeline' });
    const stage = page.getByRole('region', { name: 'Pipeline by stage' });
    const below = page.getByRole('heading', { name: 'Screening performance' });
    const queue = page.getByRole('region', { name: 'Action queue' });
    await expect(page.getByRole('link', { name: /average assessment score/i })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Phone schedule' }).getByRole('group', { name: 'Appointments' })).toBeVisible();
    await expect(below).toBeVisible();
    await expect(queue.getByText('Loading name').first()).toBeAttached();
    await expect(queue.getByRole('link', { name: /^Open candidate/ })).toHaveCount(0);
    await page.evaluate(() => document.fonts.ready);

    const frame = async () => ({
      hero: (await hero.boundingBox())?.height ?? 0,
      stage: (await stage.boundingBox())?.height ?? 0,
      below: (await below.boundingBox())?.y ?? 0,
    });
    const before = await frame();
    release();
    await expect(hero.getByRole('link', { name: /^Candidates: \d+/ })).toBeVisible();
    await expect(page.getByRole('table', { name: 'Pipeline by stage data' })).toBeVisible();
    const after = await frame();

    // The harness has as many stages as the panel reserves; 2 px is rounding.
    for (const key of ['hero', 'stage', 'below'] as const) {
      expect(Math.abs(after[key] - before[key]), `${key}: ${before[key]} -> ${after[key]}`).toBeLessThanOrEqual(2);
    }
    await expect(queue.getByText('Loading name')).toHaveCount(0);
    app.expectHealthy();
  });

  test('Candidates: a list 503 reads in plain words with a Retry', async ({ app, page }, testInfo) => {
    const heal = await failRead(page, '/api/candidates', 503, { error: 'service_unavailable' });
    await app.goto('/candidates');

    const alert = page.getByRole('alert');
    await expect(alert).toContainText("The candidate list couldn't load.");
    await expect(page.locator('body')).not.toContainText('service_unavailable');
    await expect(page.getByText('No candidates yet')).toHaveCount(0);
    await auditA11y(page, testInfo, 'candidates-list-503', { strict: true });

    await heal();
    await alert.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('table').first()).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);

    forgetFailedResponses(app);
    app.expectHealthy();
  });

  test('Ashby Live Jobs: a 500 says it could not load, and never that no jobs are mapped', async ({ app, page }, testInfo) => {
    const heal = await failRead(page, '/api/integrations/ashby/mission-control/mappings**', 500, { error: 'internal_error' });
    await app.goto('/ashby-mission-control');

    const alert = page.getByRole('alert');
    await expect(alert).toContainText("Ashby jobs and applications couldn't load.");
    await expect(page.getByText('No jobs are mapped yet.')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Add mapping', exact: true })).toHaveCount(0);
    await auditA11y(page, testInfo, 'ashby-read-500', { strict: true });

    await heal();
    await alert.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('button', { name: 'Add mapping', exact: true })).toBeVisible();

    forgetFailedResponses(app);
    app.expectHealthy();
  });

  test('Mission Control: a failed read names its block and offers a Retry', async ({ app, page }) => {
    const heal = await failRead(page, '/api/admin/audit**', 500, { error: 'internal_error' });
    await app.goto('/mission-control#audit');

    const alert = page.getByRole('alert');
    await expect(alert).toContainText("The audit log couldn't load.");
    await expect(page.locator('body')).not.toContainText('internal_error');

    await heal();
    await alert.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('table')).toBeVisible();

    forgetFailedResponses(app);
    app.expectHealthy();
  });

  test('Agents: a delete answered 500 after it committed claims no failure, and the card goes', async ({ app, page }, testInfo) => {
    const { id, title, agent_name: agent } = app.db.roles[0];
    const remove = page.getByRole('button', { name: `Delete agent ${agent} (${title})`, exact: true });
    const url = `${MOCK_API_ORIGIN}/api/roles/${id}`;
    // What routes/roles.ts does when the audit record fails: the row is gone, the answer is a 500.
    await page.route(url, (route) => {
      if (route.request().method() !== 'DELETE') return route.fallback();
      app.db.roles = app.db.roles.filter((role) => role.id !== id);
      return route.fulfill({
        status: 500,
        headers: CORS_HEADERS(route),
        contentType: 'application/json',
        body: JSON.stringify({ error: { type: 'internal_error', message: 'Internal server error' } }),
      });
    });
    page.on('dialog', (dialog) => void dialog.accept());
    await app.goto('/roles');

    const listReads = reads(app, '/api/roles');
    await remove.click();

    const alert = page.getByRole('alert');
    await expect(alert).toContainText('the change may have been applied');
    await expect(alert).not.toContainText('Could not');
    await expect(remove).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText('Internal server error');
    expect(reads(app, '/api/roles')).toBe(listReads + 1);
    await auditA11y(page, testInfo, 'roles-delete-500-after-commit', { strict: true });

    forgetFailedResponses(app);
    app.expectHealthy();
  });
});
