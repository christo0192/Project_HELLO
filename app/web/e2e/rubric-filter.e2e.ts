/**
 * The Candidates rubric filter (0183, owner-approved picture "Variant A, pick a job first") in a real
 * browser, on the fixture API: choose a job, tick Select and two metric ratings, see the chips and the
 * narrowed list and its count, remove one chip, change the job and see the ticks cleared; desktop and
 * phone width. A candidate scored on another agent's rubric (sharing a metric key) never matches, nor
 * one rated under an earlier definition of a metric (the panel says how many). A failed ratings read
 * keeps a link's ticks and says so; a job whose agent has no rubric says that.
 *
 * Screenshots go to RUBRIC_SHOTS_DIR (or the artifacts folder).
 */
import path from 'node:path';
import type { Page } from '@playwright/test';
import { ARTIFACTS_DIR, auditA11y } from './fixtures/axe';
import { expect, test } from './fixtures/harness';
import { horizontalOverflow } from './fixtures/layout';
import { addRubricCohort } from './fixtures/rubric';

async function look(page: Page, name: string) {
  const dir = process.env.RUBRIC_SHOTS_DIR ?? path.join(ARTIFACTS_DIR, 'rubric-filter');
  await page.screenshot({ path: path.join(dir, `${name}.png`), animations: 'disabled', caret: 'hide' });
}

const button = (page: Page) => page.getByRole('button', { name: /^Filters(, \d+ active)?$/ });
const panel = (page: Page) => page.getByRole('dialog', { name: 'Filters' });
const rubric = (page: Page) => panel(page).getByRole('group', { name: 'Rubric' });
const metric = (page: Page, name: string) => rubric(page).getByRole('group', { name });
const line = (page: Page) => page.locator('[data-active-filters]');
const shown = (page: Page) => page.getByRole('heading', { name: /^All candidates/ }).locator('span');
const rowNames = async (page: Page) =>
  (await page.locator('tbody tr').evaluateAll((rows) => rows.map((r) => r.querySelector('a')?.textContent?.trim() ?? ''))).sort();

const BACKEND_JOB = '80000001-0000-4000-8000-000000000001';
const DATA_JOB = '80000002-0000-4000-8000-000000000002';
/** The fixture's Frontend Engineer job: its agent has no rubric. */
const FRONTEND_JOB = '80000003-0000-4000-8000-000000000003';
const EARLIER = '1 rated on an earlier version of this rubric are not counted.';

test.describe('desktop', () => {
  test.skip(({ isMobile }) => isMobile, 'the phone sheet has its own test');

  test('choose a job, tick Select and two ratings, read the chips, remove one, change the job', async ({ app, page }, testInfo) => {
    addRubricCohort(app.db);
    app.db.reviewMarks.enabled = true;
    await app.goto('/candidates');

    // No job yet: the quiet line, right under AI recommendation.
    await button(page).click();
    await expect(rubric(page)).toContainText('Choose a job in the jobs list to filter by its rubric ratings.');
    await look(page, 'm0-no-job');
    await panel(page).getByRole('button', { name: 'Done' }).click();

    // The job (the toolbar's own dropdown).
    await page.goto(`/candidates?job=${BACKEND_JOB}`);
    await app.settle();
    await button(page).click();
    await expect(rubric(page)).toContainText('Asha · backend screens · rating out of 4');
    await expect(rubric(page).getByRole('group')).toHaveCount(5);
    await expect(metric(page, 'Communication clarity')).toContainText('25%');
    // Ines Moreau was rated on an earlier Communication clarity definition: not counted, and said.
    await expect(rubric(page)).toContainText(EARLIER);
    const order = await panel(page).locator('fieldset').evaluateAll((sets) => sets.map((s) => s.querySelector('legend')?.textContent));
    expect(order.indexOf('Rubric')).toBe(order.indexOf('AI recommendation') + 1);
    await look(page, 'm1-job-open');
    await auditA11y(page, testInfo, 'rubric-filter-open', { strict: true });

    // Select, Communication clarity Good + Excellent, Technical depth Excellent.
    await panel(page).getByRole('group', { name: 'AI recommendation' }).getByRole('checkbox', { name: /^Select/ }).check();
    await metric(page, 'Communication clarity').getByRole('checkbox', { name: 'Communication clarity: Good' }).check();
    await metric(page, 'Communication clarity').getByRole('checkbox', { name: 'Communication clarity: Excellent' }).check();
    await metric(page, 'Technical depth').getByRole('checkbox', { name: 'Technical depth: Excellent' }).check();
    await expect(page).toHaveURL(/rubric=communication_clarity%3A3\.4%3Btechnical_depth%3A4/);
    await look(page, 'm2-ticked');
    await auditA11y(page, testInfo, 'rubric-filter-ticked', { strict: true });
    await panel(page).getByRole('button', { name: 'Done' }).click();

    // Chips, the narrowed list, its count. Noor Siddiqui (data agent's rubric) and Ines Moreau (an earlier
    // Communication clarity definition, Excellent everywhere) never match.
    await expect(line(page).getByRole('button', { name: 'Remove filter Communication clarity: Good, Excellent' })).toBeVisible();
    await expect(line(page).getByRole('button', { name: 'Remove filter Technical depth: Excellent' })).toBeVisible();
    await expect(button(page)).toHaveAccessibleName('Filters, 3 active');
    await expect.poll(() => rowNames(page)).toEqual(['Aisha Khan', 'Kavya Nair', 'Lena Fischer', 'Priya Raman']);
    await expect(shown(page)).toHaveText(/^4 of \d+$/);
    expect(await horizontalOverflow(page)).toEqual({ overflowPx: 0, offenders: [] });
    await look(page, 'm3-applied');

    // Reload keeps it; one chip goes, the other stays.
    await page.reload();
    await app.settle();
    await expect.poll(() => rowNames(page)).toEqual(['Aisha Khan', 'Kavya Nair', 'Lena Fischer', 'Priya Raman']);
    await line(page).getByRole('button', { name: 'Remove filter Technical depth: Excellent' }).click();
    await expect.poll(() => rowNames(page)).toEqual(['Aisha Khan', 'Kavya Nair', 'Lena Fischer', 'Meera Iyer', 'Priya Raman', 'Tomás Silva']);
    await expect(page).not.toHaveURL(/technical_depth/);

    // Back brings the removed chip back.
    await page.goBack();
    await expect.poll(() => rowNames(page)).toEqual(['Aisha Khan', 'Kavya Nair', 'Lena Fischer', 'Priya Raman']);

    // Another job: its own agent's metrics, and the ticks and their chips are gone.
    await page.getByRole('button', { name: /^Filter by Ashby job/ }).click();
    await page.getByRole('option', { name: 'Data Analyst' }).click();
    await expect(page).toHaveURL(new RegExp(`job=${DATA_JOB}`));
    await expect(page).not.toHaveURL(/rubric=/);
    await expect(line(page).getByRole('button', { name: /Remove filter Communication clarity/ })).toHaveCount(0);
    await button(page).click();
    await expect(rubric(page)).toContainText('Meera · analytics · rating out of 4');
    await expect(rubric(page).getByRole('group')).toHaveCount(4);
    await panel(page).getByRole('button', { name: 'Done' }).click();

    // A job whose agent has no rubric: the group says so.
    await page.goto(`/candidates?job=${FRONTEND_JOB}`);
    await app.settle();
    await button(page).click();
    await expect(rubric(page)).toContainText("This job's agent has no rubric to filter by.");
    await expect(rubric(page).getByRole('checkbox')).toHaveCount(0);
    await look(page, 'm4-no-rubric');
    app.expectHealthy();
  });

  test('a failed ratings read keeps the link\'s ticks, says so, and a good read restores the filter', async ({ app, page }) => {
    addRubricCohort(app.db);
    const db = app.db as typeof app.db & { rubricReadFails?: boolean };
    db.rubricReadFails = true;
    const link = `/candidates?recommendation=advance&job=${BACKEND_JOB}&rubric=${encodeURIComponent('communication_clarity:3.4;technical_depth:4')}`;
    await page.goto(link);
    await app.settle();
    // Not narrowed by a filter it cannot apply, and the ticks are still in the address.
    await expect.poll(() => rowNames(page)).toContain('Tomás Silva');
    await expect(page).toHaveURL(/rubric=communication_clarity%3A3\.4%3Btechnical_depth%3A4/);
    await expect(page.locator('[data-rubric-unavailable]')).toHaveText('Rubric ratings are unavailable right now.');
    await button(page).click();
    await expect(rubric(page)).toContainText('Rubric ratings are unavailable right now.');
    await look(page, 'm5-unavailable');
    await panel(page).getByRole('button', { name: 'Done' }).click();

    db.rubricReadFails = false;
    await page.reload();
    await app.settle();
    await expect.poll(() => rowNames(page)).toEqual(['Aisha Khan', 'Kavya Nair', 'Lena Fischer', 'Priya Raman']);
    await expect(page.locator('[data-rubric-unavailable]')).toHaveCount(0);
    await expect(line(page).getByRole('button', { name: 'Remove filter Technical depth: Excellent' })).toBeVisible();
    // In server mode the failed read is the counts read's 503 (as the API answers one), which the
    // browser logs itself; nothing else may be.
    const others = app.consoleErrors.filter((e) => !/Failed to load resource: the server responded with a status of 503/.test(e));
    app.consoleErrors.splice(0, app.consoleErrors.length, ...others);
    app.expectHealthy();
  });

  test('at 1100 wide the four ratings stay on one line', async ({ app, page }) => {
    addRubricCohort(app.db);
    await page.setViewportSize({ width: 1100, height: 860 });
    await page.goto(`/candidates?recommendation=advance&job=${BACKEND_JOB}&rubric=${encodeURIComponent('communication_clarity:3.4;technical_depth:4')}`);
    await app.settle();
    await button(page).click();
    const boxes = await metric(page, 'Communication clarity').getByRole('checkbox').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().top));
    expect(new Set(boxes.map((t) => Math.round(t))).size).toBe(1);
    expect(await horizontalOverflow(page)).toEqual({ overflowPx: 0, offenders: [] });
    await look(page, 'w1100-ticked');
    app.expectHealthy();
  });
});

test.describe('phone', () => {
  test('the sheet carries the same group; a tick narrows the list and makes a chip', async ({ app, page }) => {
    addRubricCohort(app.db);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/candidates?recommendation=advance&job=${BACKEND_JOB}`);
    await app.settle();
    await button(page).click();
    await expect(panel(page)).toHaveAttribute('data-filters-panel', 'sheet');
    await metric(page, 'Communication clarity').getByRole('checkbox', { name: 'Communication clarity: Excellent' }).check();
    await metric(page, 'Technical depth').getByRole('checkbox', { name: 'Technical depth: Excellent' }).check();
    // Touch-sized rows in the sheet.
    const height = await metric(page, 'Technical depth').locator('label').first().evaluate((l) => l.getBoundingClientRect().height);
    expect(height).toBeGreaterThanOrEqual(35);
    await panel(page).getByRole('group', { name: 'AI recommendation' }).scrollIntoViewIfNeeded();
    await look(page, 'phone-ticked');
    await panel(page).getByRole('button', { name: 'Done' }).click();
    await expect(line(page).getByRole('button', { name: 'Remove filter Communication clarity: Excellent' })).toBeVisible();
    expect(await horizontalOverflow(page)).toEqual({ overflowPx: 0, offenders: [] });
    await look(page, 'phone-applied');
    app.expectHealthy();
  });
});
