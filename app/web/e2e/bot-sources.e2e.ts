/**
 * Bot knowledge, Sources (M067) in a real browser with a mocked API and invented data: add a link and review
 * it, held and hidden sections, a page that changed, the switch, a file; who sees the tab; strict axe; the
 * layout with worst-case data at 360, 390 and 1440 px (no sideways scrolling, the bar at the bottom never
 * lies over what has the keyboard).
 */
import type { Page } from '@playwright/test';
import { auditA11y } from './fixtures/axe';
import { armBotKnowledge, armSources, bkWrites } from './fixtures/bot-knowledge';
import { LONG_NAME, careersPage, changedPage, manySources, overLimit, worstCase } from './fixtures/bot-sources';
import { expect, test, type AppHarness } from './fixtures/harness';
import { horizontalOverflow } from './fixtures/layout';

async function noSideways(app: AppHarness) {
  expect(await horizontalOverflow(app.page), 'the page must not scroll sideways').toEqual({ overflowPx: 0, offenders: [] });
}
const writesTo = (app: AppHarness, pattern: RegExp) => bkWrites(app.db).filter((w) => pattern.test(w.path));
const bar = (page: Page) => page.locator('[data-source-bar]');
const LIST = '/bot-knowledge?tab=sources';

/** How much of what has the keyboard lies under the bar (0 is right), and whether it is in the window. */
const covered = (page: Page) =>
  page.evaluate(async () => {
    // Two frames, as a person's eye would see it.
    await new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
    const el = document.activeElement;
    const fixed = document.querySelector('[data-source-bar]');
    if (!el || !fixed || fixed.contains(el)) return { under: 0, inWindow: true };
    const a = el.getBoundingClientRect();
    const b = fixed.getBoundingClientRect();
    return { under: Math.max(0, Math.round(a.bottom - b.top)), inWindow: a.top >= 0 && a.bottom <= window.innerHeight };
  });

test.describe('Sources', () => {
  test('add a link, switch a section off, make it live; the count follows', async ({ app, page }, testInfo) => {
    armBotKnowledge(app.db);
    const db = armSources(app.db);
    await app.goto('/bot-knowledge');
    await page.getByRole('tab', { name: 'Sources', exact: true }).click();
    await expect(page.getByText('No sources yet.')).toBeVisible();
    await auditA11y(page, testInfo, 'bot-sources-empty', { strict: true });
    await page.getByRole('button', { name: 'Add link' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add a web page' });
    await dialog.getByRole('textbox', { name: 'Web address' }).fill('www.example.com/careers');
    await dialog.getByRole('button', { name: /Which job\?/ }).click();
    await dialog.getByRole('option', { name: 'All jobs' }).click();
    await auditA11y(page, testInfo, 'bot-sources-add', { strict: true });
    await dialog.getByRole('button', { name: 'Add link' }).click();
    const card = page.getByRole('article', { name: 'www.example.com' });
    await expect(card.getByText('Waiting to be read')).toBeVisible();
    expect(writesTo(app, /\/link$/).map((w) => w.body)).toEqual([{ url: 'https://www.example.com/careers', bot: 'both', job_mapping_id: null }]);

    // The page is read: it shows by itself, and the tab counts it.
    const made = db.sources[0];
    db.finish(made!.id, { sections: careersPage().waiting!.sections });
    await expect(card.getByText('Needs review')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('tab', { name: 'Sources (1)' })).toBeVisible();
    await card.getByRole('button', { name: /^Review/ }).click();
    await expect(page.getByRole('heading', { level: 2, name: 'www.example.com' })).toBeFocused();
    await expect(page.locator('del', { hasText: 'The sum insured is Rs 5,00,000 for each family.' })).toBeVisible();
    await expect(page.getByText('May be hidden on the page')).toBeVisible();
    await expect(page.getByRole('switch', { name: 'Health insurance' })).not.toBeChecked();
    await auditA11y(page, testInfo, 'bot-sources-review', { strict: true });
    await noSideways(app);

    const version = made!.waiting!.version_id;
    const before = made!.version;
    await page.getByRole('switch', { name: 'Your first month' }).click();
    await expect(page.getByRole('switch', { name: 'Your first month' })).not.toBeChecked();
    await expect(bar(page).getByRole('button', { name: 'Make live' })).toBeEnabled();
    await bar(page).getByRole('button', { name: 'Make live' }).click();
    const confirm = page.getByRole('dialog', { name: 'Make this source live?' });
    await auditA11y(page, testInfo, 'bot-sources-make-live', { strict: true });
    await confirm.getByRole('button', { name: 'Make live' }).click();
    await expect(page.getByRole('button', { name: 'Change sections' })).toBeVisible();
    expect(writesTo(app, /\/live$/).map((w) => w.body)).toEqual([{ waiting_version_id: version, expected_version: before + 1 }]);
    await expect(page.getByRole('tab', { name: 'Sources', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'All sources' }).click();
    await expect(card.getByText('Live', { exact: true })).toBeVisible();
    app.expectHealthy();
  });

  test('a list with most states; the menu counts what waits; archive and delete', async ({ app, page }, testInfo) => {
    armBotKnowledge(app.db);
    armSources(app.db, manySources());
    await app.goto(LIST);
    await expect(page.getByRole('article')).toHaveCount(7);
    if ((page.viewportSize()?.width ?? 1440) >= 1024) {
      // Two with text to review, and the live link that could not be read for days (S33).
      await expect(page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: /^Bot knowledge\s*, 3 sources to review$/ })).toBeVisible();
    }
    await auditA11y(page, testInfo, 'bot-sources-list', { strict: true });
    await noSideways(app);
    await page.getByRole('button', { name: 'Archive: Benefits' }).click();
    await page.getByRole('dialog', { name: 'Archive this source?' }).getByRole('button', { name: 'Archive' }).click();
    await expect(page.getByRole('article')).toHaveCount(6);
    await expect(page.getByRole('button', { name: 'Add link' })).toBeFocused();
    await page.getByRole('checkbox', { name: 'Show archived' }).check();
    await page.getByRole('button', { name: 'Delete: Benefits' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Delete for good' }).click();
    await expect(page.getByRole('article')).toHaveCount(6);
    expect(bkWrites(app.db).map((w) => w.method)).toEqual(['POST', 'DELETE']);
    app.expectHealthy();
  });

  test('a page that changed: what is new, the old text, and keeping it', async ({ app, page }, testInfo) => {
    armBotKnowledge(app.db);
    const source = changedPage();
    armSources(app.db, [source]);
    await app.goto(`${LIST}&source=${source.id}`);
    await expect(page.getByText('Christy and Lexy still use the old text', { exact: false }).first()).toBeVisible();
    await expect(page.getByText('No longer on the page: Cab service')).toBeVisible();
    await auditA11y(page, testInfo, 'bot-sources-changed', { strict: true });
    await page.getByRole('button', { name: 'Text in use now' }).click();
    await expect(page.getByText('Cabs are there for everyone who leaves after 9 pm.')).toBeVisible();
    await page.getByRole('button', { name: 'New text' }).click();
    await bar(page).getByRole('button', { name: 'Keep the old text' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Keep the old text' }).click();
    await expect(bar(page)).toHaveCount(0);
    expect(writesTo(app, /\/dismiss$/)).toHaveLength(1);
    app.expectHealthy();
  });

  test('over the limit: the numbers, and Make live stays off', async ({ app, page }, testInfo) => {
    armBotKnowledge(app.db);
    const [handbook, source] = overLimit();
    armSources(app.db, [handbook, source]);
    await app.goto(`${LIST}&source=${source.id}`);
    await expect(bar(page).getByText(/^Too much text for .*, and 24,000 is the most\./)).toBeVisible();
    await expect(bar(page).getByRole('button', { name: 'Make live' })).toBeDisabled();
    await auditA11y(page, testInfo, 'bot-sources-over', { strict: true });
    await noSideways(app);
    app.expectHealthy();
  });

  test('a file is sent, and the switch asks before it turns on', async ({ app, page }) => {
    armBotKnowledge(app.db);
    armSources(app.db, [], { enabled: false });
    await app.goto(LIST);
    await page.getByRole('button', { name: 'Upload file' }).click();
    const dialog = page.getByRole('dialog', { name: 'Upload a file' });
    await dialog.locator('input[type="file"]').setInputFiles({ name: 'Sales handbook.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 invented') });
    await dialog.getByRole('button', { name: /Which job\?/ }).click();
    await dialog.getByRole('option', { name: 'All jobs' }).click();
    await dialog.getByRole('button', { name: 'Upload file' }).click();
    await expect(page.getByRole('article', { name: 'Sales handbook.pdf' })).toBeVisible();
    expect(writesTo(app, /\/file$/)).toHaveLength(1);
    const toggle = page.getByRole('switch');
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    await page.getByRole('dialog').getByRole('button', { name: 'Switch on' }).click();
    await expect(toggle).toBeChecked();
    await expect(toggle).toBeFocused();
    app.expectHealthy();
  });

  test('worst-case data: nothing breaks the layout and the bar never covers what has the keyboard', async ({ app, page }, testInfo) => {
    test.setTimeout(120_000);
    armBotKnowledge(app.db);
    const source = worstCase();
    const [handbook] = overLimit();
    armSources(app.db, [source, handbook]);
    const height = page.viewportSize()?.height ?? 900;
    const widths = testInfo.project.name === 'mobile' ? [360, 390] : [1440];
    for (const width of widths) {
      await page.setViewportSize({ width, height });
      await app.goto(LIST);
      await expect(page.getByRole('article', { name: LONG_NAME })).toBeVisible();
      await noSideways(app);
      await page.getByRole('button', { name: `Review: ${LONG_NAME}` }).click();
      await page.getByRole('button', { name: 'Show all 200 held lines' }).click();
      await expect(page.locator('del')).toHaveCount(200);
      await noSideways(app);
      await page.getByRole('button', { name: 'All sources' }).focus();
      for (let i = 0; i < 30; i += 1) {
        await page.keyboard.press('Tab');
        const now = await covered(page);
        expect(now.under, `Tab ${i + 1} at ${width} px: under the bar`).toBe(0);
        expect(now.inWindow, `Tab ${i + 1} at ${width} px: in the window`).toBe(true);
      }
      await page.getByRole('switch').last().scrollIntoViewIfNeeded();
      const last = await page.getByRole('switch').last().boundingBox();
      const fixed = await bar(page).boundingBox();
      expect(last && fixed ? last.y + last.height <= fixed.y || last.y >= fixed.y + fixed.height : false, 'the last switch can be seen').toBe(true);
    }
    app.expectHealthy();
  });

  test('without the server setting, and for an interviewer with access: no tab, no count, no call', async ({ app, page }) => {
    armBotKnowledge(app.db, { taAccess: true });
    await app.goto(LIST);
    await expect(page.getByRole('tab', { name: 'Knowledge', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('tab', { name: /^Sources/ })).toHaveCount(0);
    armSources(app.db, manySources());
    app.db.me.role = 'interviewer';
    await app.goto(LIST);
    await expect(page.getByRole('tab', { name: 'Knowledge', exact: true })).toBeVisible();
    await expect(page.getByRole('tab', { name: /^Sources/ })).toHaveCount(0);
    expect(app.calls.filter((call) => call.url.includes('/bot-knowledge/sources'))).toEqual([]);
    app.expectHealthy();
  });
});
