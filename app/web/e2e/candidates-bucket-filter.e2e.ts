/**
 * A bucket as a filter on the Candidates page, in a real browser (release 2, 0227), on invented people.
 *
 * - Server list: choosing a bucket in the Buckets dropdown narrows the list in place, with another filter;
 *   the colour bar's eight add up to its total; the chip and Clear all take it off; the walk to a candidate
 *   keeps it.
 * - Fallbacks: the legacy list and an API that refuses `bucket` (422) drop it from the address with no
 *   error (a bucket just chosen opens its page); a bucket the reader cannot open says so; buckets off draws
 *   no Buckets button, and a link's bucket is still the server's call (it narrows the list under "Bucket").
 * - 1440, 1280, 1024, 768 and 375 wide: nothing scrolls sideways, and the toolbar keeps its rows.
 *
 * Screenshots go to BUCKET_SHOTS_DIR (or the artifacts folder), named r2-*.png.
 */
import path from 'node:path';
import type { Page } from '@playwright/test';
import { ARTIFACTS_DIR, auditA11y } from './fixtures/axe';
import { enableBuckets } from './fixtures/buckets';
import { serverListOf } from './fixtures/candidate-list-server';
import { expect, test, type AppHarness } from './fixtures/harness';
import { horizontalOverflow } from './fixtures/layout';

const STRONG = 'b0c4e700-0000-4000-8000-000000000100'; // Strong on APIs: Meera Iyer, Rohan Deshpande and a shell
const GONE = 'b0c4e700-0000-4000-8000-000000000199';

async function look(page: Page, name: string, fullPage = false) {
  const dir = process.env.BUCKET_SHOTS_DIR ?? path.join(ARTIFACTS_DIR, 'buckets');
  await page.screenshot({ path: path.join(dir, `${name}.png`), animations: 'disabled', caret: 'hide', fullPage });
}

async function noSideways(app: AppHarness) {
  expect(await horizontalOverflow(app.page), 'the page must not scroll sideways').toEqual({ overflowPx: 0, offenders: [] });
}

const serverList = (app: AppHarness) => {
  app.db.me = { ...app.db.me, serverCandidateList: true };
};
// "Buckets, 2" with no bucket shown; "Bucket: <name>, 2 buckets" with one (the name starts with the words shown).
const menuButton = (page: Page) => page.getByRole('button', { name: /^Buckets?\b/ });
const rowNames = (page: Page) => page.locator('tbody tr').evaluateAll((rows) => rows.map((r) => r.querySelector('a')?.textContent?.trim() ?? ''));

async function eightAddUp(page: Page) {
  const bar = (await page.locator('[data-group-bar] [data-group-total]').textContent())?.trim() ?? '';
  const groups = (await page.locator('[data-group-bar] [data-group-count]').allTextContents()).map((n) => Number(n.replace(/,/g, '')));
  return groups.reduce((a, b) => a + b, 0) === Number(bar.replace(/[^0-9]/g, ''));
}

const listCalls = (app: AppHarness, route: string) =>
  app.calls.filter((c) => new URL(c.url, 'http://x').pathname === `/api/candidates/${route}`);

test.describe('a bucket as a filter', () => {
  test.skip(({ isMobile }) => isMobile, 'fixed windows in the desktop project');

  test('choosing a bucket filters in place with another filter; counts add up; the chip and Clear all take it off', async ({ app, page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    enableBuckets(app.db, true);
    serverList(app);
    await app.goto('/candidates?recommendation=advance');
    await expect(page.getByRole('link', { name: 'Sara Lindqvist' })).toHaveCount(0);
    await menuButton(page).click();
    const panel = page.locator('[data-buckets-panel]');
    await expect(panel.getByText('Choose a bucket to show only its candidates.')).toBeVisible();
    await expect(panel.getByRole('link', { name: 'Open Strong on APIs' })).toHaveAttribute('href', `/buckets/${STRONG}`);
    const toggle = panel.getByRole('button', { name: /Strong on APIs/ });
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await toggle.click();

    await expect(page).toHaveURL(new RegExp(`recommendation=advance&bucket=${STRONG}`));
    // The seeded colleague's bucket is new to the reader, so the name says that too.
    await expect(menuButton(page)).toHaveAccessibleName('Bucket: Strong on APIs, 2 buckets, new shared bucket');
    await expect(menuButton(page)).toContainText('Strong on APIs');
    await expect.poll(() => rowNames(page)).toEqual(expect.arrayContaining(['Meera Iyer', 'Rohan Deshpande']));
    expect((await rowNames(page)).length).toBe(2);
    expect(listCalls(app, 'page').at(-1)!.url).toContain(`bucket=${STRONG}`);
    expect(listCalls(app, 'facets').at(-1)!.url).toContain(`bucket=${STRONG}`);
    expect(await eightAddUp(page)).toBe(true);
    await expect(page.locator('[data-active-filters]')).toContainText('Bucket: Strong on APIs');
    await look(page, 'r2-filtered-1440', true);

    // The dropdown open with the bucket chosen: its row is pressed (a tick and the state, not colour alone).
    await menuButton(page).click();
    await expect(panel.getByRole('button', { name: /Strong on APIs/ })).toHaveAttribute('aria-pressed', 'true');
    await look(page, 'r2-dropdown-active-1440');
    await auditA11y(page, testInfo, 'candidates-bucket-filter-open', { strict: true });
    await page.keyboard.press('Escape');
    await expect(menuButton(page)).toBeFocused();

    // The chip takes it off; the other filter stays.
    await page.getByRole('button', { name: 'Remove filter Bucket: Strong on APIs' }).click();
    await expect(page).toHaveURL(/\/candidates\?recommendation=advance$/);
    await expect(menuButton(page)).toHaveAccessibleName('Buckets, 2, new shared bucket');

    // Chosen by keyboard, then Clear all takes everything off.
    await menuButton(page).focus();
    await page.keyboard.press('Enter');
    await panel.getByRole('button', { name: /Strong on APIs/ }).focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new RegExp(`bucket=${STRONG}`));
    await page.locator('[data-active-filters]').getByRole('button', { name: 'Clear all' }).click();
    await expect(page).toHaveURL(/\/candidates$/);
    app.expectHealthy();
  });

  test('the walk to a candidate keeps the bucket, and Back to candidates returns to it', async ({ app, page }) => {
    app.db.reviewMarks.enabled = true;
    enableBuckets(app.db, true);
    serverList(app);
    await app.goto(`/candidates?bucket=${STRONG}`);
    await page.getByRole('link', { name: 'Meera Iyer', exact: true }).click();
    await app.settle();
    const back = page.getByRole('link', { name: '← Back to candidates' });
    await expect(back).toHaveAttribute('href', `/candidates?bucket=${STRONG}`);
    // "Next not reviewed" on the phone tab asks the server over the bucket's list (no search: a GET).
    const phoneTab = page.getByRole('tab', { name: /Phone screening/ });
    if ((await phoneTab.getAttribute('aria-selected')) !== 'true') await phoneTab.click();
    await expect.poll(() => listCalls(app, 'review-next').length).toBeGreaterThan(0);
    for (const call of listCalls(app, 'review-next')) expect(new URL(call.url, 'http://x').searchParams.get('bucket')).toBe(STRONG);
    await back.click();
    await expect(page).toHaveURL(new RegExp(`bucket=${STRONG}`));
    await expect(page.locator('[data-active-filters]')).toContainText('Bucket: Strong on APIs');
    app.expectHealthy();
  });

  test('a bucket that is gone or no longer shared: a plain sentence and a way to take it off', async ({ app, page }) => {
    enableBuckets(app.db, true);
    serverList(app);
    await app.goto(`/candidates?bucket=${GONE}`);
    await expect(page.getByText('This bucket is not available')).toBeVisible();
    await expect(page.getByText('No candidates yet')).toHaveCount(0);
    await page.getByRole('button', { name: 'Remove bucket filter' }).click();
    await expect(page).toHaveURL(/\/candidates$/);
    await expect(page.getByRole('link', { name: 'Sara Lindqvist' })).toBeVisible();
    app.expectHealthy();
  });
});

test.describe('a bucket as a filter, fallbacks', () => {
  test.skip(({ isMobile }) => isMobile, 'the desktop run covers it');

  test('the legacy list ignores ?bucket= without an error, and a bucket in the dropdown opens its page', async ({ app, page }) => {
    enableBuckets(app.db, true);
    await app.goto(`/candidates?bucket=${STRONG}`);
    await expect(page).toHaveURL(/\/candidates$/);
    await expect(page.getByRole('link', { name: 'Sara Lindqvist' })).toBeVisible();
    await expect(page.locator('[data-active-filters]')).toHaveCount(0);
    await menuButton(page).click();
    await expect(page.locator('[data-buckets-panel]').getByRole('button', { name: /Strong on APIs/ })).toHaveCount(0);
    await page.locator('[data-buckets-panel]').getByRole('link', { name: /Strong on APIs/ }).click();
    await expect(page.getByRole('heading', { level: 1, name: /Strong on APIs/ })).toBeVisible();
    app.expectHealthy();
  });

  test('an API that refuses bucket (422): a link drops it quietly; a bucket chosen opens its page', async ({ app, page }) => {
    enableBuckets(app.db, true);
    serverList(app);
    serverListOf(app.db).unsupported = ['bucket'];
    await app.goto(`/candidates?recommendation=advance&bucket=${STRONG}`);
    await expect(page).toHaveURL(/\/candidates\?recommendation=advance$/);
    await expect(page.getByRole('link', { name: 'Rohan Deshpande' })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(app.calls.some((c) => new URL(c.url, 'http://x').pathname === '/api/candidates')).toBe(false);
    // The fake's 422s are the expected refusal, not a fault.
    app.consoleErrors.splice(0, app.consoleErrors.length, ...app.consoleErrors.filter((e) => !/status of 422/.test(e)));
    app.expectHealthy();

    // A fresh tab that has not met the refusal yet: choosing a bucket opens its page.
    await app.goto('/candidates');
    await menuButton(page).click();
    await page.locator('[data-buckets-panel]').getByRole('button', { name: /Strong on APIs/ }).click();
    await expect(page.getByRole('heading', { level: 1, name: /Strong on APIs/ })).toBeVisible();
    app.consoleErrors.splice(0, app.consoleErrors.length, ...app.consoleErrors.filter((e) => !/status of 422/.test(e)));
    app.expectHealthy();
  });

  test('buckets off on this API: no Buckets button; a link\'s bucket is the server\'s call, never a wider list', async ({ app, page }) => {
    serverList(app);
    await app.goto('/candidates');
    await expect(page.getByRole('link', { name: 'Sara Lindqvist' })).toBeVisible();
    await expect(menuButton(page)).toHaveCount(0);
    await expect(page.locator('[data-active-filters]')).toHaveCount(0);

    // The server answers the bucket itself (here: nobody the reader can see), so the list is not widened.
    await app.goto(`/candidates?bucket=${STRONG}`);
    await expect(page.locator('[data-active-filters]')).toContainText('Bucket');
    await expect(page).toHaveURL(new RegExp(`bucket=${STRONG}`));
    await expect(page.getByRole('link', { name: 'Sara Lindqvist' })).toHaveCount(0);
    expect(listCalls(app, 'page').at(-1)!.url).toContain(`bucket=${STRONG}`);
    await expect(page.getByText('This bucket is not available')).toHaveCount(0);
    app.expectHealthy();
  });
});

test.describe('a bucket as a filter, window widths', () => {
  test.skip(({ isMobile }) => isMobile, 'fixed windows in the desktop project');

  for (const width of [1440, 1280, 1024, 768, 375]) {
    test(`at ${width}: nothing sideways, no new row, and the open dropdown is inside the window`, async ({ app, page }) => {
      await page.setViewportSize({ width, height: 900 });
      enableBuckets(app.db, true);
      // A long bucket name: it must end in an ellipsis on the button, not widen the line.
      app.db.buckets.buckets[0].name = 'Strong on APIs and distributed systems, second round shortlist';
      serverList(app);
      await app.goto('/candidates');
      const before = (await page.locator('[data-filter-row]').boundingBox())!;
      await app.goto(`/candidates?bucket=${STRONG}`);
      await expect(menuButton(page)).toHaveAccessibleName(/^Bucket: Strong on APIs and distributed/);
      const after = (await page.locator('[data-filter-row]').boundingBox())!;
      expect(Math.abs(after.height - before.height), 'the toolbar keeps its rows').toBeLessThan(1);
      const button = (await menuButton(page).boundingBox())!;
      const search = (await page.getByRole('searchbox', { name: 'Search candidates' }).boundingBox())!;
      if (width >= 1280) expect(Math.abs(button.y - search.y), 'one line with the search').toBeLessThan(1);
      expect(button.x + button.width).toBeLessThanOrEqual(after.x + after.width + 0.5);
      await noSideways(app);
      if (width === 375) await look(page, 'r2-filtered-375', true);
      await menuButton(page).click();
      const pb = (await page.locator('[data-buckets-panel]').boundingBox())!;
      expect(pb.x).toBeGreaterThanOrEqual(0);
      expect(pb.x + pb.width).toBeLessThanOrEqual(width);
      await noSideways(app);
      if (width === 375) await look(page, 'r2-dropdown-active-375');
      app.expectHealthy();
    });
  }
});
