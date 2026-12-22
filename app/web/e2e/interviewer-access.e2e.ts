/**
 * What an interviewer gets (owner, 2026-12-22): the sidebar is exactly Ask Hiku, Dashboard, Candidates,
 * R1 interviews, Agents and Phone calendar, and each opens with an admin's controls. Business impact,
 * Calibration and WhatsApp say they are not available to the role and ask the API nothing; the admin
 * pages still refuse. Bot knowledge is in an admin's sidebar only; an interviewer who types its address goes
 * to the dashboard while its "Let TAs use this page" setting is off. The API here is the harness's (it does not check roles): the server's own rules are
 * the API's role tests. An admin's and a viewer's sidebars are pinned beside it.
 */
import type { Page } from '@playwright/test';
import { armBotKnowledge } from './fixtures/bot-knowledge';
import { STAR_CANDIDATE_ID } from './fixtures/data';
import type { Dataset } from './fixtures/data';
import { expect, test } from './fixtures/harness';

/** `calibration`: only where the test needs the flag; the harness has no answer for the reads it turns on. */
const signInAs = (db: Dataset, role: 'admin' | 'interviewer' | 'viewer', calibration = false) => {
  db.me = { ...db.me, role, hiku: true, ...(calibration ? { calibration: true } : {}) };
};

const nav = (page: Page) => page.getByRole('navigation', { name: 'Main navigation' });
const openDrawer = async (page: Page) => {
  const menu = page.getByRole('button', { name: 'Open navigation menu' });
  if (await menu.isVisible()) await menu.click();
};

const SIX: Array<[link: string, path: string, heading: string]> = [
  ['Ask Hiku', '/ask-hiku', 'What do you need?'],
  ['Dashboard', '/dashboard', 'Dashboard'],
  ['Candidates', '/candidates', 'Candidates'],
  ['R1 interviews', '/interviews', 'R1 interviews'],
  ['Agents', '/roles', 'Agents'],
  ['Phone calendar', '/phone-calendar', 'Phone calendar'],
];

test.describe('an interviewer', () => {
  test.beforeEach(({ app }) => signInAs(app.db, 'interviewer'));

  test('with Calibration and Bot knowledge on, the sidebar is still only the six', async ({ app, page }) => {
    signInAs(app.db, 'interviewer', true);
    armBotKnowledge(app.db, { taAccess: true });
    await app.goto('/dashboard');
    await openDrawer(page);
    await expect(nav(page).getByRole('link')).toHaveText(SIX.map(([name]) => name));
    app.expectHealthy();
  });

  test('the sidebar is exactly the six pages, and every one opens', async ({ app, page }) => {
    await app.goto('/dashboard');
    await openDrawer(page);
    await expect(nav(page).getByRole('link')).toHaveText(SIX.map(([name]) => name));
    for (const [name, path, heading] of SIX) {
      await openDrawer(page);
      await nav(page).getByRole('link', { name, exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`${path}(\\?.*)?$`));
      await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
      await expect(page.getByText('Not available to your role')).toHaveCount(0);
    }
    app.expectHealthy();
  });

  test('the phone calendar offers booking', async ({ app, page }) => {
    await app.goto('/phone-calendar');
    await expect(page.getByRole('button', { name: 'Book a screening' })).toBeVisible();
    app.expectHealthy();
  });

  test('a candidate opens with nothing sending them to an administrator', async ({ app, page }) => {
    await app.goto(`/candidates/${STAR_CANDIDATE_ID}?tab=phone`);
    await expect(page.getByRole('heading', { level: 1, name: 'Meera Iyer' })).toBeVisible();
    // Hiku's review and the transcript were an admin's; both are asked for, and neither is refused.
    await expect.poll(() => app.calls.filter((call) => /hiku-review|\/api\/screening\//.test(call.url)).map((call) => call.status)).toContain(200);
    await expect(page.getByText(/administrator must/i)).toHaveCount(0);
    app.expectHealthy();
  });

  for (const [path, heading, api] of [
    ['/impact', 'Business impact', '/api/impact'],
    ['/calibration', 'Calibration', '/api/calibration'],
    ['/whatsapp', 'WhatsApp', '/api/whatsapp'],
  ] as const) {
    test(`${path} says it is not available to their role and asks nothing`, async ({ app, page }) => {
      signInAs(app.db, 'interviewer', true);
      await app.goto(path);
      await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
      await expect(page.getByText('Not available to your role')).toBeVisible();
      expect(app.calls.filter((call) => call.url.includes(api))).toEqual([]);
      app.expectHealthy();
    });
  }

  test('/bot-knowledge goes to the dashboard while TAs are not let in', async ({ app, page }) => {
    armBotKnowledge(app.db);
    await app.goto('/bot-knowledge');
    await expect(page).toHaveURL(/\/dashboard$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeVisible();
    // The gate asks once and is refused; nothing else of the page is asked for.
    const asked = app.calls.filter((call) => call.url.includes('/api/bot-knowledge'));
    expect(asked.map((call) => call.status)).toEqual([403]);
    expect(asked[0]!.url).toContain('/api/bot-knowledge/overview');
  });

  for (const path of ['/mission-control', '/ashby-mission-control', '/admin', '/admin/r1']) {
    test(`${path} stays an admin page`, async ({ app, page }) => {
      await app.goto(path);
      await expect(page).toHaveURL(/\/unauthorized$/);
      await expect(page.getByText('Access denied')).toBeVisible();
      app.expectHealthy();
    });
  }
});

test('an admin’s sidebar keeps every item, Bot knowledge among them', async ({ app, page }) => {
  signInAs(app.db, 'admin', true);
  armBotKnowledge(app.db);
  await app.goto('/dashboard');
  await openDrawer(page);
  await expect(nav(page).getByRole('link')).toHaveText([
    'Ask Hiku', 'Dashboard', 'Business impact', 'Calibration', 'Candidates', 'R1 interviews', 'Agents', 'Bot knowledge',
    'Ashby Live Jobs', 'Mission Control', 'Phone calendar', 'WhatsApp',
  ]);
  app.expectHealthy();
});

test('a viewer’s sidebar keeps its four', async ({ app, page }) => {
  signInAs(app.db, 'viewer', true);
  await app.goto('/dashboard');
  await openDrawer(page);
  await expect(nav(page).getByRole('link')).toHaveText(['Dashboard', 'Candidates', 'R1 interviews', 'Agents']);
});
