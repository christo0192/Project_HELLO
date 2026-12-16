/**
 * "Shorten with Ask Hiku" on a phone agent's job description, in a real browser at 1293 px
 * (desktop project) and 390 px (mobile project): the 1,500-character counter, Save held for a
 * changed JD over the limit, the rewrite with Undo and the check line, then a save that lands.
 * Axe runs strict on the over-limit and the rewritten states. Screenshots go to JD_SHOTS when set.
 */
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/harness';
import { auditA11y } from './fixtures/axe';

const SHOTS = process.env.JD_SHOTS;

async function shot(page: Page, project: string, name: string): Promise<void> {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${project}-${name}.png`, fullPage: false });
}

const LONG_JD = [
  'Sales Program Advisor for our US shift team in Bengaluru.',
  'You will call working professionals who asked about our interview preparation courses and help them pick the right one.',
  'You must have at least two years of inside sales and fluent spoken English.',
  'The office is in Koramangala and the role is five days a week from the office.',
  'The shift runs from 6:30 PM to 3:30 AM IST, Monday to Friday, with a cab drop after the shift.',
  'Pay is a fixed CTC of up to ₹12,00,000 a year plus monthly incentives.',
  'We need people who can join within 30 days.',
  ...Array.from({ length: 14 }, () => 'We are an equal opportunity employer and we value a diverse team in every office we run.'),
].join(' ');

test.describe('Agents: Shorten with Ask Hiku on the job description', () => {
  test('counter, held Save, rewrite with Undo, then a save under 1,500', async ({ app, page }, testInfo) => {
    const project = testInfo.project.name;
    if (project === 'desktop') await page.setViewportSize({ width: 1293, height: 900 });
    await app.goto('/roles');
    await page.getByRole('button', { name: 'Edit', exact: true }).first().click();
    const box = page.getByRole('textbox', { name: 'Job description' });
    await expect(box).toBeVisible();
    const role = app.db.roles[0];
    const counter = page.locator('[data-role-jd-count]');
    await expect(counter).toHaveText(`${Array.from(role.jd ?? '').length} of 1,500 characters`);
    await box.scrollIntoViewIfNeeded();
    await shot(page, project, '1-counter');

    // A pasted long JD: the counter turns into the warning, and Save is held with the reason.
    await box.fill(LONG_JD);
    await expect(counter).toContainText('Christy reads only the first 1,500.');
    await expect(page.getByText(/Over the limit\. Christy reads only the first 1,500 characters/)).toBeVisible();
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText(/so shorten it before saving/)).toBeVisible();
    await expect(box).toBeFocused();
    expect(app.db.roles[0].jd).toBe(role.jd);
    await shot(page, project, '2-over-limit');
    await auditA11y(page, testInfo, `jd-over-limit-${project}`, { strict: true });

    // Shorten, from the keyboard.
    const shorten = page.getByRole('button', { name: 'Shorten with Ask Hiku' });
    await shorten.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: 'Undo' })).toBeVisible();
    const rewritten = await box.inputValue();
    expect(Array.from(rewritten).length).toBeLessThanOrEqual(1500);
    expect(rewritten).toContain('₹12,00,000');
    await expect(page.getByText(/She does not quote pay or joining dates/)).toBeVisible();
    await expect(counter).not.toContainText('Christy reads only');
    await box.scrollIntoViewIfNeeded();
    await shot(page, project, '3-rewritten');
    await auditA11y(page, testInfo, `jd-rewritten-${project}`, { strict: true });

    // Undo brings the person's own text back; a second press rewrites it again.
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect(box).toHaveValue(LONG_JD);
    await page.getByRole('button', { name: 'Shorten with Ask Hiku' }).click();
    await expect(box).toHaveValue(rewritten);

    // No page-level horizontal scroll at this width.
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);

    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect.poll(() => app.db.roles.find((r) => r.id === role.id)?.jd).toBe(rewritten);
  });
});
