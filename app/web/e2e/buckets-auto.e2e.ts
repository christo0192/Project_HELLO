/**
 * Buckets that fill themselves (release 3, 0228), in a real browser, on invented people.
 *
 * - "+ Bucket from these filters" in the Buckets dropdown: disabled with its reason, the dialog's two
 *   lines, saved, and the bucket listed with "Fills itself"; the address sent as it stands.
 * - Choosing one: the owner lands on its filters, a colleague on its page; a link with its id does the same.
 * - The bucket page: owner and colleague views, nobody listed (owner lost access, a closed job), the
 *   first-500 line, and the chat of someone who no longer matches.
 * - 375 wide without sideways scroll, a keyboard-only path, and the axe check.
 *
 * Screenshots go to BUCKET_SHOTS_DIR (or the artifacts folder), named r3-*.png.
 */
import path from 'node:path';
import type { Page } from '@playwright/test';
import { ARTIFACTS_DIR, auditA11y } from './fixtures/axe';
import { addAutoBucket, enableBuckets } from './fixtures/buckets';
import { expect, test, type AppHarness } from './fixtures/harness';
import { horizontalOverflow } from './fixtures/layout';

async function look(page: Page, name: string, fullPage = false) {
  const dir = process.env.BUCKET_SHOTS_DIR ?? path.join(ARTIFACTS_DIR, 'buckets');
  await page.screenshot({ path: path.join(dir, `${name}.png`), animations: 'disabled', caret: 'hide', fullPage });
}

async function noSideways(app: AppHarness) {
  expect(await horizontalOverflow(app.page), 'the page must not scroll sideways').toEqual({ overflowPx: 0, offenders: [] });
}

const menuButton = (page: Page) => page.getByRole('button', { name: /^Buckets?\b/ });
const panelOf = (page: Page) => page.locator('[data-buckets-panel]');
const fromFilters = (page: Page) => panelOf(page).getByRole('button', { name: '+ Bucket from these filters' });

/** Buckets on, with 0228, on the server list. */
function autoWorld(app: AppHarness) {
  app.db.me = { ...app.db.me, serverCandidateList: true };
  enableBuckets(app.db, true);
  app.db.buckets.auto = true;
}
const idOf = (app: AppHarness, name: string) => app.db.candidates.find((c) => c.name === name)!.id;

test.describe('buckets that fill themselves', () => {
  test.skip(({ isMobile }) => isMobile, 'the 375 px checks set their own window');

  test('"+ Bucket from these filters": disabled with no filter, then saved from a sorted list; listed with "Fills itself"', async ({ app, page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    autoWorld(app);
    await app.goto('/candidates');
    await expect(page.getByRole('link', { name: 'Meera Iyer' }).first()).toBeVisible();
    await menuButton(page).click();
    await expect(fromFilters(page)).toHaveAttribute('aria-disabled', 'true');
    await expect(panelOf(page).getByText('Choose at least one filter first.')).toBeVisible();
    await look(page, 'r3-footer-disabled-1440');
    await page.keyboard.press('Escape');

    await app.goto('/candidates?recommendation=advance&sort=score');
    await expect(page.getByRole('link', { name: 'Meera Iyer' }).first()).toBeVisible();
    await menuButton(page).click();
    await expect(fromFilters(page)).not.toHaveAttribute('aria-disabled', 'true');
    await look(page, 'r3-footer-enabled-1440');
    await auditA11y(page, testInfo, 'buckets-auto-footer', { strict: true });
    await fromFilters(page).click();

    const dialog = page.getByRole('dialog', { name: 'Bucket from these filters' });
    const facts = dialog.locator('[data-bucket-facts]');
    await expect(facts).toContainText('Fills itself: Rec: Select');
    await expect(facts).toContainText(/Matches now: \d+/);
    await look(page, 'r3-dialog-1440');
    await auditA11y(page, testInfo, 'buckets-auto-dialog', { strict: true });
    await dialog.getByLabel('Bucket name').fill('Advance this week');
    await dialog.getByRole('button', { name: 'Save bucket' }).click();

    await expect(dialog).toHaveCount(0);
    const saved = panelOf(page).locator('[data-bucket-saved]');
    await expect(saved).toContainText('Saved. It lists whoever matches these filters.');
    await expect(saved.getByRole('link', { name: 'Open Advance this week' })).toBeVisible();
    // The filters the page applies, written afresh: never the sort.
    expect(app.db.buckets.lastRule).toBe('recommendation=advance');
    const row = panelOf(page).getByRole('list', { name: 'Buckets' }).getByRole('button', { name: /Advance this week/ });
    await expect(row).toContainText('Fills itself');
    await look(page, 'r3-dropdown-auto-1440');
  });

  test('the owner choosing it lands on its filters; a link with its id does the same', async ({ app, page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    autoWorld(app);
    const id = addAutoBucket(app.db, { name: 'Held for a second look', rule: 'recommendation=hold' });
    await app.goto('/candidates');
    await menuButton(page).click();
    await panelOf(page).getByRole('button', { name: /Held for a second look/ }).click();
    await expect(page).toHaveURL(/\/candidates\?recommendation=hold$/);
    await expect(page.getByRole('link', { name: 'Diego Ferreira' }).first()).toBeVisible();
    await expect(page.getByRole('link', { name: 'Meera Iyer' })).toHaveCount(0);

    await app.goto(`/candidates?bucket=${id}`);
    await expect(page).toHaveURL(/\/candidates\?recommendation=hold$/);
    await expect(page.getByRole('link', { name: 'Diego Ferreira' }).first()).toBeVisible();
  });

  test('a colleague choosing it lands on its page, which says whose filters fill it', async ({ app, page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    autoWorld(app);
    const id = addAutoBucket(app.db, { name: 'Advance, from Rahul', rule: 'recommendation=advance', owner: 'b', shared: true });
    await app.goto('/candidates');
    await menuButton(page).click();
    await panelOf(page).getByRole('button', { name: /Advance, from Rahul/ }).click();
    await expect(page).toHaveURL(new RegExp(`/buckets/${id}$`));
    await expect(page.getByRole('heading', { level: 1, name: /Advance, from Rahul/ })).toBeVisible();
    const rule = page.locator('[data-bucket-rule]');
    await expect(rule).toContainText('Fills itself from Rahul Verma’s filters');
    await expect(page.getByRole('link', { name: 'Open as filters' })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Meera Iyer' }).first()).toBeVisible();
    await look(page, 'r3-bucket-colleague-1440');
    await auditA11y(page, testInfo, 'buckets-auto-colleague', { strict: true });

    // A link with its id: the bucket page, never an empty list under its name.
    await app.goto(`/candidates?bucket=${id}`);
    await expect(page).toHaveURL(new RegExp(`/buckets/${id}$`));
  });

  test('the owner\'s bucket page: its filters in words, "Open as filters", no move or remove', async ({ app, page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    autoWorld(app);
    const id = addAutoBucket(app.db, { name: 'Advance this week', rule: 'recommendation=advance' });
    await app.goto(`/buckets/${id}`);
    const rule = page.locator('[data-bucket-rule]');
    await expect(rule).toContainText('Fills itself: Rec: Select');
    await expect(rule).toContainText(/\d+ candidates match now · Checked/);
    await expect(page.getByRole('link', { name: 'Meera Iyer' }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: /More actions for/ })).toHaveCount(0);
    await look(page, 'r3-bucket-owner-1440');
    await auditA11y(page, testInfo, 'buckets-auto-owner', { strict: true });
    await page.getByRole('link', { name: 'Open as filters' }).click();
    await expect(page).toHaveURL(/\/candidates\?recommendation=advance$/);
  });

  test('a link with a repeated key saves the filter the page applies, once (the API refuses a repeated key)', async ({ app, page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    autoWorld(app);
    await app.goto('/candidates?recommendation=advance&recommendation=hold');
    await expect(page.getByRole('link', { name: 'Meera Iyer' }).first()).toBeVisible();
    await menuButton(page).click();
    await fromFilters(page).click();
    const dialog = page.getByRole('dialog', { name: 'Bucket from these filters' });
    await expect(dialog.locator('[data-bucket-facts]')).toContainText('Fills itself: Rec: Select');
    await dialog.getByLabel('Bucket name').fill('Advance, once');
    await dialog.getByRole('button', { name: 'Save bucket' }).click();
    await expect(dialog).toHaveCount(0);
    expect(app.db.buckets.lastRule).toBe('recommendation=advance');
  });

  test('nobody listed: the owner lost access; a closed job (with how to change it); the first 500 of many', async ({ app, page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    autoWorld(app);
    const paused = addAutoBucket(app.db, { name: 'Paused one', rule: 'recommendation=advance', paused: true });
    const stale = addAutoBucket(app.db, { name: 'Closed job one', rule: 'recommendation=advance', stale: 'job' });
    const many = addAutoBucket(app.db, { name: 'Everyone on advance', rule: 'recommendation=advance', totalOverride: { total: 812, capped: false } });

    await app.goto(`/buckets/${paused}`);
    const nobody = page.locator('[data-bucket-nobody]');
    // The owner is told it is their own access that went; nothing to change or open.
    await expect(nobody).toContainText('You no longer have access to candidates, so nobody is listed.');
    await expect(nobody).not.toContainText('To change the filters');
    await expect(page.getByRole('link', { name: 'Open as filters' })).toHaveCount(0);
    await look(page, 'r3-bucket-paused-1440');

    await app.goto(`/buckets/${stale}`);
    await expect(nobody).toContainText('The job in this bucket’s filters is closed, so nobody is listed.');
    await expect(nobody).toContainText('To change the filters, delete this bucket and save a new one.');
    await expect(page.getByRole('link', { name: 'Open as filters' })).toHaveCount(0);
    await look(page, 'r3-bucket-stale-1440');

    await app.goto(`/buckets/${many}`);
    await expect(page.locator('[data-bucket-rule]')).toContainText(/Showing the first \d+ of 812/);
    await look(page, 'r3-bucket-first500-1440');
  });

  test('the chat of someone who no longer matches: the sentence, the messages, no composer', async ({ app, page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    autoWorld(app);
    const id = addAutoBucket(app.db, { name: 'Advance this week', rule: 'recommendation=advance' });
    const diego = idOf(app, 'Diego Ferreira'); // on hold: does not match
    app.db.buckets.messages.push({ id: 'b0c4e700-0000-4000-8000-000000000777', bucketId: id, candidateId: diego, author: 'b', mark: 'maybe', body: 'Worth a second look on incidents.', at: new Date(Date.UTC(2026, 11, 21, 9)).toISOString() });
    // From the bell, which hands over the person's name.
    await app.goto('/candidates');
    await page.getByRole('button', { name: /^Notifications, \d+ unread$/ }).click();
    await page.getByRole('dialog', { name: 'Notifications' }).getByRole('link', { name: /Diego Ferreira in Advance this week/ }).click();
    await expect(page).toHaveURL(new RegExp(`/buckets/${id}\\?candidate=${diego}$`));
    const chat = page.getByRole('complementary', { name: 'Chat' });
    await expect(chat.getByText('Diego Ferreira no longer matches this bucket’s filters.')).toBeVisible();
    await expect(chat.getByText('Worth a second look on incidents.')).toBeVisible();
    await expect(chat.getByRole('button', { name: 'Send' })).toHaveCount(0);
    await look(page, 'r3-chat-nomatch-1440');
    await auditA11y(page, testInfo, 'buckets-auto-chat', { strict: true });
  });

  test('keyboard only: the dropdown, its footer and the dialog', async ({ app, page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    autoWorld(app);
    await app.goto('/candidates?status=screened');
    await expect(page.getByRole('link', { name: 'Meera Iyer' }).first()).toBeVisible();
    await menuButton(page).focus();
    await page.keyboard.press('Enter');
    await expect(panelOf(page)).toBeVisible();
    // Tab through the panel to the footer button.
    for (let i = 0; i < 20; i++) {
      if (await fromFilters(page).evaluate((el) => el === document.activeElement)) break;
      await page.keyboard.press('Tab');
    }
    await expect(fromFilters(page)).toBeFocused();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Bucket from these filters' });
    // The dialog takes focus (as every dialog here does); Tab reaches the name.
    const nameField = dialog.getByLabel('Bucket name');
    for (let i = 0; i < 6; i++) {
      if (await nameField.evaluate((el) => el === document.activeElement)) break;
      await page.keyboard.press('Tab');
    }
    await expect(nameField).toBeFocused();
    await page.keyboard.type('Screened, by keyboard');
    await page.keyboard.press('Enter');
    await expect(dialog).toHaveCount(0);
    await expect(panelOf(page).locator('[data-bucket-saved]')).toContainText('Saved.');
    expect(app.db.buckets.lastRule).toBe('status=screened');
  });

  test('375 wide: the dialog and the bucket page, nothing sideways', async ({ app, page }) => {
    await page.setViewportSize({ width: 375, height: 844 });
    autoWorld(app);
    const id = addAutoBucket(app.db, { name: 'Advance this week', rule: 'recommendation=advance' });
    await app.goto('/candidates?recommendation=advance');
    await expect(page.getByRole('link', { name: 'Meera Iyer' }).first()).toBeVisible();
    await menuButton(page).click();
    await fromFilters(page).click();
    const dialog = page.getByRole('dialog', { name: 'Bucket from these filters' });
    await expect(dialog.locator('[data-bucket-facts]')).toBeVisible();
    await noSideways(app);
    await look(page, 'r3-dialog-375');
    await page.keyboard.press('Escape');

    await app.goto(`/buckets/${id}`);
    await expect(page.locator('[data-bucket-rule]')).toContainText('Fills itself: Rec: Select');
    await noSideways(app);
    await look(page, 'r3-bucket-375', true);
  });
});
