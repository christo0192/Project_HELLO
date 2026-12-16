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

/**
 * Every option the panel can offer, as production has them: all 13 stages (the five phone outcomes
 * given a row each), Intake and Resume. The fixture alone offers 9 stages and no Intake.
 */
function fullOptionSet(app: AppHarness) {
  const by = (name: string) => {
    const found = app.db.candidates.find((c) => c.name === name);
    if (!found) throw new Error(`no fixture candidate ${name}`);
    return found;
  };
  Object.assign(by('Neha Saxena'), { phone_state: 'wrong_number', dial_count: 1 });
  Object.assign(by('Vikram Pillai'), { phone_state: 'opted_out' });
  Object.assign(by('Harsh Vora'), { phone_state: 'cancelled', dial_count: 1 });
  Object.assign(by('Aditya Ghosh'), { phone_state: 'failed', phone_state_reason: null, dial_count: 2 });
  Object.assign(by('Rahul Bhatia'), { status: 'screening', phone_state: 'failed', phone_state_reason: 'screening_abandoned', dial_count: 2 });
  Object.assign(by('Meera Iyer'), { intake_type: 'resume_parsing' });
  Object.assign(by('Wei Zhang'), { intake_type: 'phone_parsing' });
}

test.describe('desktop', () => {
  test.skip(({ isMobile }) => isMobile, 'the phone sheet has its own test');

  for (const pipeline of ['collapsed', 'expanded'] as const) {
    test(`every option at 1366x650, Pipeline by role ${pipeline}: Done is on screen and takes a click, nothing shifts`, async ({ app, page }) => {
      await page.setViewportSize({ width: 1366, height: 650 });
      fullOptionSet(app);
      app.db.reviewMarks.enabled = true;
      await app.goto('/candidates');
      if (pipeline === 'expanded') await page.getByRole('button', { name: /^Show \d+ roles?$/ }).click();
      const upload = page.getByRole('button', { name: 'Upload resume' }).first();
      const before = await box(upload);
      const overflowBefore = await page.evaluate(() => getComputedStyle(document.body).overflow);
      await button(page).click();
      await expect(panel(page)).toBeVisible();
      // Status: the eight groups, and under them the six Disconnected reasons this fixture has.
      const stage = panel(page).getByRole('group', { name: 'Status' });
      await expect(stage.getByRole('checkbox')).toHaveCount(14);
      await expect(panel(page).getByRole('group', { name: 'Intake' })).toBeVisible();
      await expect(panel(page).getByRole('group', { name: 'Resume' })).toBeVisible();
      // The page is not locked, so nothing moves sideways (a lock drops the scrollbar).
      expect(await page.evaluate(() => getComputedStyle(document.body).overflow)).toBe(overflowBefore);
      expect((await box(upload)).x).toBe(before.x);
      const view = page.viewportSize()!;
      for (const name of ['Done', 'Clear all filters in this panel']) {
        const control = await box(panel(page).getByRole('button', { name }));
        expect(control.y, name).toBeGreaterThanOrEqual(0);
        expect(control.y + control.height, name).toBeLessThanOrEqual(view.height);
      }
      await look(page, `open-1366x650-${pipeline}`);
      // The last Status row is reachable: the panel scrolls inside, the page does not have to move.
      const scrollY = await page.evaluate(() => document.scrollingElement?.scrollTop ?? 0);
      await panel(page).locator('[data-filters-scroll]').evaluate((el) => el.scrollTo(0, el.scrollHeight));
      const last = stage.getByRole('checkbox', { name: 'Consent declined' });
      const lastBox = await box(last);
      expect(lastBox.y + lastBox.height).toBeLessThanOrEqual(view.height);
      expect(await page.evaluate(() => document.scrollingElement?.scrollTop ?? 0)).toBe(scrollY);
      // A real mouse click on Done.
      await panel(page).getByRole('button', { name: 'Done' }).click();
      await expect(panel(page)).toHaveCount(0);
      await expect(button(page)).toBeFocused();
      app.expectHealthy();
    });
  }

  test('a double click on a chip × leaves the filter off', async ({ app, page }) => {
    await app.goto('/candidates?status=screened,advanced');
    await line(page).getByRole('button', { name: 'Remove filter Status: Screened' }).dblclick();
    await expect(page).toHaveURL(/\?status=advanced$/);
    await expect(line(page).getByRole('button', { name: 'Remove filter Status: Screened' })).toHaveCount(0);
    app.expectHealthy();
  });

  test('Back pressed while a tick is on its way wins, and the next tick does not bring it back', async ({ app, page }) => {
    await app.goto('/candidates');
    // A second history entry with the same address, as when Candidates is opened again from the sidebar.
    await page.getByRole('link', { name: 'Candidates', exact: true }).first().click();
    await expect(shown(page)).toHaveText(/^\d+$/);
    await button(page).click();
    await panel(page).evaluate((el) => {
      el.querySelector<HTMLInputElement>('input[data-filter-option="select"]')!.click();
      history.back();
    });
    await expect(page).toHaveURL(/\/candidates$/);
    await expect(panel(page).locator('input[data-filter-option="select"]')).not.toBeChecked();
    await panel(page).locator('input[data-filter-option="advanced"]').check();
    await expect(page).toHaveURL(/\?group=advanced$/);
    await expect(panel(page).locator('input[data-filter-option="select"]')).not.toBeChecked();
    app.expectHealthy();
  });

  test('open, tick across groups, close, see the chips, remove one, Clear all', async ({ app, page }, testInfo) => {
    app.db.reviewMarks.enabled = true;
    await app.goto('/candidates');
    await expect(shown(page)).toHaveText(/^\d+$/);
    const total = Number(await shown(page).textContent());
    await expect(button(page)).toHaveAttribute('aria-expanded', 'false');
    await expect(line(page)).toHaveCount(0);
    const strip = page.locator('[data-group-track]');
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

    await panel(page).getByRole('group', { name: 'Status' }).getByRole('checkbox', { name: /^Select/ }).check();
    await expect(shown(page)).toHaveText(new RegExp(`^\\d+ of ${total}$`));
    const screened = Number((await shown(page).textContent())!.split(' ')[0]);
    await panel(page).getByRole('group', { name: 'AI recommendation' }).getByRole('checkbox', { name: /^Borderline/ }).check();
    await expect(shown(page)).not.toHaveText(`${screened} of ${total}`);
    const both = Number((await shown(page).textContent())!.split(' ')[0]);
    expect(both).toBeLessThan(screened);
    await expect(page).toHaveURL(/group=select/);
    await expect(page).toHaveURL(/recommendation=hold/);

    await page.keyboard.press('Escape');
    await expect(panel(page)).toHaveCount(0);
    await expect(button(page)).toBeFocused();
    await expect(button(page)).toHaveAccessibleName('Filters, 2 active');
    await expect(line(page).getByRole('button', { name: 'Remove filter Select' })).toBeVisible();
    await expect(line(page).getByRole('button', { name: 'Remove filter Rec: Borderline' })).toBeVisible();

    // The one layout change: the chips line pushes the strip (and the list) down by its own height.
    const lineBox = await box(line(page));
    const gap = (await box(strip)).y - stripBefore.y;
    // Its 8px top margin is in the element's own pixels; the shell may draw the page at 80%.
    const scale = await line(page).evaluate((el) => Number.parseFloat(getComputedStyle(el).getPropertyValue('--app-zoom')) || 1);
    expect(Math.abs(gap - lineBox.height - 8 * scale), `moved ${gap}px for a ${lineBox.height}px line`).toBeLessThanOrEqual(1);

    await page.getByRole('group', { name: /filter by review mark/i }).getByRole('button', { name: /^Not reviewed/ }).click();
    await expect(line(page).getByRole('button', { name: 'Remove filter: Review, Not reviewed' })).toBeVisible();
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
      for (const key of ['select', 'hold', 'advance']) el.querySelector<HTMLInputElement>(`input[data-filter-option="${key}"]`)!.click();
    });
    await expect(page).toHaveURL(/\?recommendation=advance%2Chold&group=select$/);
    for (const key of ['select', 'hold', 'advance']) {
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
    // The old statuses read as status chips; the recommendation is ticked in the panel.
    await expect(line(page).getByRole('button', { name: 'Remove filter Status: Screened' })).toBeVisible();
    await expect(line(page).getByRole('button', { name: 'Remove filter Status: Advanced' })).toBeVisible();
    await button(page).click();
    await expect(panel(page).getByRole('group', { name: 'AI recommendation' }).getByRole('checkbox', { name: /^Select/ })).toBeChecked();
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
    await sheet.getByRole('group', { name: 'Status' }).getByRole('checkbox', { name: /^Select/ }).check();
    await expect(page).toHaveURL(/group=select/);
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
    await expect(line(page).getByRole('button', { name: 'Remove filter Select' })).toBeVisible();
    await noSideways(app);
    app.expectHealthy();
  });
});
