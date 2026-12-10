/**
 * The Candidates "Filters" button and panel in a real browser (owner-approved picture "Filter A",
 * 2026-12-10): one button beside the Review control instead of four rows of chips.
 *
 * Desktop: the panel opens under the toolbar row, inside the page, never clipped and never wider or
 * taller than the window (1024 to 1440 wide); a tick applies at once; Escape returns focus; the chips
 * line appears and is the only thing that moves the list (down by its own height). Phone width: the
 * panel is a bottom sheet. A deep link with the old parameters opens on the same rows as before.
 *
 * Screenshots go to FILTER_SHOTS_DIR (or the artifacts folder).
 */
import path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { ARTIFACTS_DIR, auditA11y } from './fixtures/axe';
import { expect, test, type AppHarness } from './fixtures/harness';
import { horizontalOverflow } from './fixtures/layout';

async function look(page: Page, name: string) {
  const dir = process.env.FILTER_SHOTS_DIR ?? path.join(ARTIFACTS_DIR, 'candidates-filters');
  await page.screenshot({ path: path.join(dir, `${name}.png`), animations: 'disabled', caret: 'hide' });
}

async function noSideways(app: AppHarness) {
  expect(await horizontalOverflow(app.page), 'the page must not scroll sideways').toEqual({ overflowPx: 0, offenders: [] });
}

const box = async (locator: Locator) => {
  const b = await locator.boundingBox();
  if (!b) throw new Error('not drawn');
  return b;
};

/** The heading's figure: "27", or "3 of 27" when narrowed. */
const shown = (page: Page) => page.getByRole('heading', { name: /^All candidates/ }).locator('span');
const button = (page: Page) => page.getByRole('button', { name: /^Filters(, \d+ active)?$/ });
const panel = (page: Page) => page.getByRole('dialog', { name: 'Filters' });
const line = (page: Page) => page.locator('[data-active-filters]');

test.describe('desktop', () => {
  test.skip(({ isMobile }) => isMobile, 'the phone sheet has its own test');

  test('open, tick across groups, close, see the chips, remove one, Clear all', async ({ app, page }, testInfo) => {
    app.db.reviewMarks.enabled = true;
    await app.goto('/candidates');
    await expect(shown(page)).toHaveText(/^\d+$/);
    const total = Number(await shown(page).textContent());
    await expect(button(page)).toHaveAttribute('aria-expanded', 'false');
    await expect(line(page)).toHaveCount(0);
    const strip = page.locator('[data-status-strip] [data-pipeline-track]');
    const stripBefore = await box(strip);
    await look(page, 'closed');

    await button(page).click();
    await expect(panel(page)).toBeVisible();
    await expect(button(page)).toHaveAttribute('aria-expanded', 'true');
    expect(await panel(page).evaluate((el) => el.contains(document.activeElement))).toBe(true);
    // Never clipped: inside the window and inside the page column.
    const open = await box(panel(page));
    const view = page.viewportSize()!;
    expect(open.x).toBeGreaterThanOrEqual(0);
    expect(open.x + open.width).toBeLessThanOrEqual(view.width);
    expect(open.y + open.height).toBeLessThanOrEqual(view.height);
    // It floats: opening it moves nothing on the page.
    expect((await box(strip)).y).toBe(stripBefore.y);
    await look(page, 'open');

    await panel(page).getByRole('group', { name: 'Stage' }).getByRole('checkbox', { name: /^Screened/ }).check();
    await expect(shown(page)).toHaveText(new RegExp(`^\\d+ of ${total}$`));
    const screened = Number((await shown(page).textContent())!.split(' ')[0]);
    await panel(page).getByRole('group', { name: 'AI recommendation' }).getByRole('checkbox', { name: /^Borderline/ }).check();
    await expect(shown(page)).not.toHaveText(`${screened} of ${total}`);
    const both = Number((await shown(page).textContent())!.split(' ')[0]);
    expect(both).toBeLessThan(screened);
    await expect(page).toHaveURL(/status=screened/);
    await expect(page).toHaveURL(/recommendation=hold/);

    await page.keyboard.press('Escape');
    await expect(panel(page)).toHaveCount(0);
    await expect(button(page)).toBeFocused();
    await expect(button(page)).toHaveAccessibleName('Filters, 2 active');
    await expect(line(page).getByRole('button', { name: 'Remove filter Screened' })).toBeVisible();
    await expect(line(page).getByRole('button', { name: 'Remove filter Rec: Borderline' })).toBeVisible();

    // The one layout change: the chips line pushes the strip (and the list) down by its own height.
    const lineBox = await box(line(page));
    const gap = (await box(strip)).y - stripBefore.y;
    expect(Math.abs(gap - lineBox.height - 8), `moved ${gap}px for a ${lineBox.height}px line`).toBeLessThanOrEqual(1);

    await page.getByRole('group', { name: /filter by review mark/i }).getByRole('button', { name: /^Not reviewed/ }).click();
    await expect(line(page).getByRole('button', { name: 'Remove filter Not reviewed' })).toBeVisible();
    await look(page, 'applied');
    await noSideways(app);
    await auditA11y(page, testInfo, 'candidates-filters-applied', { strict: true });

    await line(page).getByRole('button', { name: 'Remove filter Rec: Borderline' }).click();
    await expect(page).not.toHaveURL(/recommendation=/);
    await expect(button(page)).toHaveAccessibleName('Filters, 1 active');

    await line(page).getByRole('button', { name: 'Clear all' }).click();
    await expect(line(page)).toHaveCount(0);
    await expect(shown(page)).toHaveText(String(total));
    expect((await box(strip)).y).toBe(stripBefore.y);
    app.expectHealthy();
  });

  test('keeps every tick made before the first has landed', async ({ app, page }) => {
    await app.goto('/candidates');
    await button(page).click();
    // Three ticks in one task: the router applies each inside a transition, so the second and third
    // start while the first is still pending. Each must build on the one before, not on the old URL.
    await panel(page).evaluate((el) => {
      for (const key of ['screened', 'hold', 'advance']) el.querySelector<HTMLInputElement>(`input[data-filter-option="${key}"]`)!.click();
    });
    await expect(page).toHaveURL(/\?status=screened&recommendation=advance%2Chold$/);
    for (const key of ['screened', 'hold', 'advance']) {
      await expect(panel(page).locator(`input[data-filter-option="${key}"]`)).toBeChecked();
    }
    await page.keyboard.press('Escape');
    await expect(button(page)).toHaveAccessibleName('Filters, 3 active');
    app.expectHealthy();
  });

  test('an outside press closes it; a11y of the open panel', async ({ app, page }, testInfo) => {
    await app.goto('/candidates');
    await button(page).click();
    await expect(panel(page)).toBeVisible();
    await auditA11y(page, testInfo, 'candidates-filters-open', { strict: true });
    await page.getByRole('heading', { name: /^All candidates/ }).click();
    await expect(panel(page)).toHaveCount(0);
    app.expectHealthy();
  });

  for (const width of [1024, 1280]) {
    test(`fits the window at ${width}px wide`, async ({ app, page }) => {
      await page.setViewportSize({ width, height: 800 });
      await app.goto('/candidates');
      await button(page).click();
      const open = await box(panel(page));
      expect(open.x).toBeGreaterThanOrEqual(0);
      expect(open.x + open.width).toBeLessThanOrEqual(width);
      expect(open.y + open.height).toBeLessThanOrEqual(800);
      await noSideways(app);
      app.expectHealthy();
    });
  }

  test('a deep link with the old parameters opens on the same rows as before', async ({ app, page }) => {
    await app.goto('/candidates?status=screened,advanced&recommendation=advance');
    // Fixture rows that are Screened or Advanced AND recommended Select: Meera Iyer, Rohan Deshpande,
    // Fatima Qureshi, Isha Kulkarni, Tanvi Joshi, Karthik Subramanian.
    await expect(shown(page)).toHaveText(/^6 of \d+$/);
    for (const name of ['Meera Iyer', 'Rohan Deshpande', 'Fatima Qureshi', 'Isha Kulkarni', 'Tanvi Joshi', 'Karthik Subramanian']) {
      await expect(page.getByRole('link', { name, exact: true }).first()).toBeVisible();
    }
    await button(page).click();
    await expect(panel(page).getByRole('checkbox', { name: /^Screened/ })).toBeChecked();
    await expect(panel(page).getByRole('checkbox', { name: /^Advanced/ })).toBeChecked();
    await expect(panel(page).getByRole('checkbox', { name: /^Select/ })).toBeChecked();
    app.expectHealthy();
  });
});

test.describe('phone width', () => {
  test.skip(({ isMobile }) => !isMobile, 'desktop has its own tests');

  test('the panel is a bottom sheet', async ({ app, page }, testInfo) => {
    app.db.reviewMarks.enabled = true;
    await app.goto('/candidates');
    await look(page, 'phone-closed');
    await button(page).click();
    const sheet = panel(page);
    await expect(sheet).toHaveAttribute('data-filters-panel', 'sheet');
    const view = page.viewportSize()!;
    const b = await box(sheet);
    expect(Math.round(b.x)).toBe(0);
    expect(Math.round(b.width)).toBe(view.width);
    expect(Math.round(b.y + b.height)).toBe(view.height);
    await look(page, 'phone-open');
    await sheet.getByRole('group', { name: 'Stage' }).getByRole('checkbox', { name: /^Screened/ }).check();
    await expect(page).toHaveURL(/status=screened/);
    // The sheet lives outside the page, yet keeps the page's colours: the Done button is filled ink.
    const done = sheet.getByRole('button', { name: 'Done' });
    expect(await done.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)');
    await auditA11y(page, testInfo, 'candidates-filters-sheet', { strict: true });
    await sheet.getByRole('button', { name: 'Done' }).click();
    await expect(sheet).toHaveCount(0);
    await expect(button(page)).toBeFocused();
    // A press on the backdrop closes it too, and focus still comes back to the button.
    await button(page).click();
    await expect(sheet).toBeVisible();
    await page.locator('[data-filters-backdrop]').click({ position: { x: 20, y: 20 } });
    await expect(sheet).toHaveCount(0);
    await expect(button(page)).toBeFocused();
    await expect(line(page).getByRole('button', { name: 'Remove filter Screened' })).toBeVisible();
    await noSideways(app);
    app.expectHealthy();
  });
});
