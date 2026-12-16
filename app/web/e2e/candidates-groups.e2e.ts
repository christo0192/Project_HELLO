/**
 * The Candidates colour bar and the two date filters in a real browser (owner, 2026-12-16).
 *
 * - The Active / Paused box is gone, and an old `?ashby=` link opens the full list with the key
 *   taken out of the address.
 * - The bar's eight entries are always on screen with their numbers, which add up to the total
 *   printed above the bar; a press filters, a second press clears, aria-pressed follows.
 * - Disconnected, when chosen, shows its sub-statuses, each a filter of its own.
 * - "Date added" and "Scorecard date": presets and a custom range, with chips.
 * - Both list modes (legacy, and E2E_LIST_MODE=server) show the same groups and counts.
 * - No sideways scroll at 1293 and 1060 wide, nor on a phone, with a custom range open.
 *
 * Screenshots go to GROUP_SHOTS_DIR (or the artifacts folder).
 */
import path from 'node:path';
import type { Page } from '@playwright/test';
import { ARTIFACTS_DIR, auditA11y } from './fixtures/axe';
import { expect, test, type AppHarness } from './fixtures/harness';
import { horizontalOverflow } from './fixtures/layout';

async function look(page: Page, name: string) {
  const dir = process.env.GROUP_SHOTS_DIR ?? path.join(ARTIFACTS_DIR, 'candidates-groups');
  await page.screenshot({ path: path.join(dir, `${name}.png`), animations: 'disabled', caret: 'hide', fullPage: true });
}

async function noSideways(app: AppHarness) {
  expect(await horizontalOverflow(app.page), 'the page must not scroll sideways').toEqual({ overflowPx: 0, offenders: [] });
}

const GROUPS = ['In process', 'Select', 'Borderline', 'Reject', 'No response', 'Disconnected', 'Advanced', 'Hired'];

const heading = (page: Page) => page.getByRole('heading', { name: /^All candidates/ }).locator('span');
const bar = (page: Page) => page.locator('[data-group-bar]');
const entry = (page: Page, name: string) => bar(page).locator(`button[data-group-entry]`, { hasText: new RegExp(`^${name}`) });

/** A few more endings than the seed has, so Disconnected has several reasons. */
function moreEndings(app: AppHarness) {
  const by = (name: string) => {
    const found = app.db.candidates.find((c) => c.name === name);
    if (!found) throw new Error(`no fixture candidate ${name}`);
    return found;
  };
  Object.assign(by('Neha Saxena'), { phone_state: 'wrong_number', dial_count: 1 });
  Object.assign(by('Aditya Ghosh'), { phone_state: 'failed', phone_state_reason: null, dial_count: 2 });
  Object.assign(by('Rahul Bhatia'), { status: 'screening', phone_state: 'failed', phone_state_reason: 'screening_abandoned', dial_count: 2 });
}

/** The eight numbers under the bar, and the total printed above it. */
async function readBar(page: Page) {
  const counts: number[] = [];
  for (const name of GROUPS) {
    const text = await entry(page, name).locator('[data-group-count]').textContent();
    counts.push(Number((text ?? '').replace(/,/g, '')));
  }
  const total = Number(((await bar(page).locator('[data-group-total] span').textContent()) ?? '').replace(/[,+]/g, ''));
  return { counts, total };
}

test.describe('desktop', () => {
  test.skip(({ isMobile }) => isMobile, 'the phone has its own test');

  test('the bar: eight entries always shown, numbers add up, a press filters and a second clears', async ({ app, page }, testInfo) => {
    moreEndings(app);
    await app.goto('/candidates');
    await expect(page.getByRole('group', { name: 'Filter by Ashby job status' })).toHaveCount(0);
    await expect(bar(page).locator('button[data-group-entry]')).toHaveCount(8);
    const { counts, total } = await readBar(page);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(total);
    // The heading's figure is the same total (nothing else is filtered).
    await expect(page.getByRole('heading', { name: /^All candidates/ }).locator('span')).toHaveText(String(total));
    // Only non-empty groups draw a block.
    await expect(bar(page).locator('[data-group-segment]')).toHaveCount(counts.filter((n) => n > 0).length);

    const disconnected = entry(page, 'Disconnected');
    await expect(disconnected).toHaveAttribute('aria-pressed', 'false');
    await disconnected.click();
    await expect(page).toHaveURL(/[?&]group=disconnected(&|$)/);
    await expect(disconnected).toHaveAttribute('aria-pressed', 'true');
    const n = counts[GROUPS.indexOf('Disconnected')];
    await expect(page.getByRole('heading', { name: /^All candidates/ }).locator('span')).toHaveText(`${n} of ${total}`);
    // Every row says Disconnected, with its reason in small text.
    const badges = page.getByRole('table').locator('tbody tr');
    await expect(badges).toHaveCount(Math.min(n, 10));
    for (const row of await badges.all()) {
      await expect(row).toContainText('Disconnected');
      await expect(row.locator('[data-group-sub-text]')).toBeVisible();
    }
    // Its reasons, each a filter; they add up to Disconnected.
    const subs = bar(page).locator('[data-group-sub]');
    const subCounts = await subs.locator('[data-sub-count]').allTextContents();
    expect(subCounts.map(Number).reduce((a, b) => a + b, 0)).toBe(n);
    await bar(page).getByRole('button', { name: /^Archived before screening/ }).click();
    await expect(page).toHaveURL(/status=archived_unscreened/);
    await expect(page.getByRole('heading', { name: /^All candidates/ }).locator('span')).toHaveText(`1 of ${total}`);
    await expect(page.locator('[data-active-filters]')).toContainText('Disconnected: Archived before screening');
    // The numbers stay those of the whole view: the group filter never changes them.
    expect((await readBar(page)).counts).toEqual(counts);
    // A second press on the entry clears it, with its reason.
    await disconnected.click();
    await expect(page).not.toHaveURL(/group=|status=/);
    await expect(disconnected).toHaveAttribute('aria-pressed', 'false');

    // Two together, then the keyboard.
    await entry(page, 'Select').click();
    await entry(page, 'Reject').click();
    await expect(page).toHaveURL(/group=select(,|%2C)reject/);
    await entry(page, 'Reject').focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/group=select(&|$)/);
    await page.keyboard.press('Space');
    await expect(page).toHaveURL(/group=select(,|%2C)reject/);
    await auditA11y(page, testInfo, 'candidates-groups', { strict: true });
    app.expectHealthy();
  });

  test('a press on a block filters too', async ({ app, page }) => {
    await app.goto('/candidates');
    await bar(page).locator('[data-group-segment="select"]').click();
    await expect(page).toHaveURL(/group=select/);
    app.expectHealthy();
  });

  test('an old Active / Paused link opens the full list and the key leaves the address', async ({ app, page }) => {
    await app.goto('/candidates?ashby=active&status=screened');
    await expect(page).toHaveURL(/\/candidates\?status=screened$/);
    await expect(page.locator('[data-active-filters]')).not.toContainText('Ashby jobs');
    app.expectHealthy();
  });

  test('a Dashboard status link still filters, and reads In process', async ({ app, page }) => {
    await app.goto('/candidates?status=queued,screening');
    await expect(page.locator('[data-active-filters]')).toContainText('Status: In process');
    for (const row of await page.getByRole('table').locator('tbody tr').all()) {
      await expect(row).toContainText('In process');
    }
    app.expectHealthy();
  });

  test('the date filters: a preset, a custom range, their chips', async ({ app, page }) => {
    await app.goto('/candidates');
    const { total } = await readBar(page);
    await page.getByRole('button', { name: /^Date added/ }).click();
    await page.getByRole('option', { name: 'Last 7 days' }).click();
    await expect(page).toHaveURL(/added=7d/);
    await expect(page.locator('[data-active-filters]')).toContainText('Added: Last 7 days');
    const after = await readBar(page);
    expect(after.total).toBeLessThan(total);
    expect(after.counts.reduce((a, b) => a + b, 0)).toBe(after.total);

    await page.getByRole('button', { name: /^Scorecard date/ }).click();
    await page.getByRole('option', { name: 'Custom range' }).click();
    const range = page.locator('[data-date-range="Scorecard date"]');
    await expect(range).toBeVisible();
    await range.getByLabel('From').fill('2026-01-01');
    await expect(page).not.toHaveURL(/scored=/);
    await range.getByLabel('To').fill('2026-12-31');
    await expect(page).toHaveURL(/scored=2026-01-01\.\.2026-12-31/);
    await expect(page.locator('[data-active-filters]')).toContainText('Scorecard: 1 Jan – 31 Dec 2026');
    // A start after the end says so and applies nothing new.
    await range.getByLabel('From').fill('2027-01-05');
    await expect(range).toContainText('The start day is after the end day.');
    await expect(page).toHaveURL(/scored=2026-01-01\.\.2026-12-31/);
    await page.locator('[data-active-filters]').getByRole('button', { name: /^Remove filter Scorecard/ }).click();
    await expect(page).not.toHaveURL(/scored=/);
    await expect(range).toHaveCount(0);
    app.expectHealthy();
  });

  for (const width of [1293, 1060]) {
    test(`at ${width} wide: nothing scrolls sideways, custom range open, Disconnected chosen @shots`, async ({ app, page }) => {
      moreEndings(app);
      await page.setViewportSize({ width, height: 900 });
      await app.goto('/candidates');
      await noSideways(app);
      await look(page, `${width}-none`);
      await entry(page, 'Disconnected').click();
      await expect(page).toHaveURL(/group=disconnected/);
      await noSideways(app);
      await look(page, `${width}-disconnected`);
      await page.getByRole('button', { name: /^Date added/ }).click();
      await page.getByRole('option', { name: 'Custom range' }).click();
      await expect(page.locator('[data-date-range="Date added"]')).toBeVisible();
      await noSideways(app);
      await look(page, `${width}-custom-range`);
      app.expectHealthy();
    });
  }

  test('server mode shows the same groups and counts as the legacy list', async ({ app, page }) => {
    moreEndings(app);
    await app.goto('/candidates?added=30d');
    const legacy = await readBar(page);
    app.db.me = { ...app.db.me, serverCandidateList: true };
    await app.goto('/candidates?added=30d');
    await expect(bar(page)).toBeVisible();
    const facetCalls = () => app.calls.filter((c) => new URL(c.url).pathname === '/api/candidates/facets');
    await expect.poll(() => facetCalls().length).toBeGreaterThan(0);
    const server = await readBar(page);
    expect(server).toEqual(legacy);
    const query = new URL(facetCalls().at(-1)!.url).searchParams;
    expect(query.get('added_from')).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(query.has('added')).toBe(false);
    await entry(page, 'Select').click();
    await expect(page).toHaveURL(/group=select/);
    await expect(heading(page)).toHaveText(`${server.counts[1]} of ${server.total}`);
    for (const row of await page.getByRole('table').locator('tbody tr').all()) await expect(row).toContainText('Select');
    app.expectHealthy();
  });

  test('an API older than the groups: the page works them out, and the bar still adds up', async ({ app, page }) => {
    (app.db as { noGroups?: boolean }).noGroups = true;
    app.db.me = { ...app.db.me, serverCandidateList: true };
    await app.goto('/candidates');
    const { counts, total } = await readBar(page);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(total);
    await entry(page, 'Reject').click();
    await expect(page).toHaveURL(/group=reject/);
    await expect(heading(page)).toHaveText(`${counts[3]} of ${total}`);
    for (const row of await page.getByRole('table').locator('tbody tr').all()) await expect(row).toContainText('Reject');
    app.expectHealthy();
  });
});

test.describe('phone', () => {
  test.skip(({ isMobile }) => !isMobile, 'phone width only');

  test('390 wide: the bar, Disconnected chosen and a custom range, nothing scrolls sideways @shots', async ({ app, page }) => {
    moreEndings(app);
    await app.goto('/candidates');
    await expect(bar(page).locator('button[data-group-entry]')).toHaveCount(8);
    await noSideways(app);
    await look(page, '390-none');
    await entry(page, 'Disconnected').click();
    await expect(page).toHaveURL(/group=disconnected/);
    await noSideways(app);
    await look(page, '390-disconnected');
    await page.getByRole('button', { name: /^Date added/ }).click();
    await page.getByRole('option', { name: 'Custom range' }).click();
    await expect(page.locator('[data-date-range="Date added"]')).toBeVisible();
    await noSideways(app);
    await look(page, '390-custom-range');
    app.expectHealthy();
  });
});
