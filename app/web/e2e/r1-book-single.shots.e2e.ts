/**
 * Screenshots of the ONE consent checkbox (owner 2026-12-07) on the real booking pages against the
 * fake booking API, at 1x, on the desktop (1440x900) and phone (390x844) projects. Tagged `@shots`:
 * `npm run e2e` skips it, `npm run e2e:shots` runs it. Files land in `$BOOK_SINGLE_SHOTS_DIR`
 * (default `.artifacts/screenshots/r1-book-single`) as `<state>-<project>.png`. The notice text is
 * the fake's test data, not the live notice.
 */

import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { ARTIFACTS_DIR } from './fixtures/axe';
import { dropNetworkLogLines, expect, openBook, openManage, test } from './fixtures/book-harness';
import { heading } from './fixtures/candidate-flows';
import { R1_BOOK_AGREEMENT_TEXT } from './fixtures/r1-book-api';

const SHOTS = process.env.BOOK_SINGLE_SHOTS_DIR ?? path.join(ARTIFACTS_DIR, 'screenshots', 'r1-book-single');
const AFTER_SUBMIT = { timeout: 15_000 };
const TYPED = Object.freeze({ name: 'Asha Rao', email: 'asha.rao@example.com', phone: '+91 98765 43210' });

test.use({ deviceScaleFactor: 1, reducedMotion: 'no-preference' });

async function shoot(page: Page, project: string, name: string): Promise<void> {
  mkdirSync(SHOTS, { recursive: true });
  await page.waitForTimeout(700);
  await page.screenshot({ path: path.join(SHOTS, `${name}-${project}.png`), caret: 'hide' });
}

/** Wait until the Rive orb draws (it loads after the page). */
async function orbReady(page: Page): Promise<void> {
  await expect(page.locator('.r1-lexy__orb')).toHaveAttribute('data-look', 'rive', { timeout: 20_000 });
  await page.waitForTimeout(1200);
}

/** Bring the consent block to the middle of the window (a page screenshot, not an element one). */
async function showConsent(page: Page): Promise<void> {
  await page.getByRole('group', { name: /^(Your consent|Please agree to each purpose separately)$/ })
    .evaluate((element) => element.scrollIntoView({ block: 'center' }));
}

async function fillDetailsAndTime(page: Page): Promise<void> {
  await page.getByLabel('Full name', { exact: true }).fill(TYPED.name);
  await page.getByLabel('Email address', { exact: true }).fill(TYPED.email);
  await page.getByLabel('Mobile number', { exact: true }).fill(TYPED.phone);
  const thu = page.getByRole('group', { name: 'Day', exact: true }).getByRole('radio', { name: /^Thu\b/ });
  await thu.locator('..').click();
  const ten = page.getByRole('group', { name: 'Time', exact: true }).getByRole('radio', { name: /^10:00–/ });
  await ten.locator('..').click();
  await expect(ten).toBeChecked();
}

const box = (page: Page) => page.getByRole('checkbox', { name: R1_BOOK_AGREEMENT_TEXT, exact: true });

test.describe('the one consent checkbox @shots', () => {
  test.describe.configure({ timeout: 120_000 });

  test('the booking page: untouched, ticked, in error, notice updated', async ({ book }, testInfo) => {
    const project = testInfo.project.name;
    const { page } = book;
    book.state.singleConsent = true;
    await openBook(book);
    await expect(heading(page, 'Book your interview with Lexy')).toBeVisible();
    await orbReady(page);
    await showConsent(page);
    await shoot(page, project, 'single-01-untouched');

    await box(page).check();
    await showConsent(page);
    await shoot(page, project, 'single-02-ticked');

    await box(page).uncheck();
    await fillDetailsAndTime(page);
    await page.getByRole('button', { name: 'Book my interview' }).click();
    await expect(page.getByRole('group', { name: 'Please check the following' })).toBeFocused();
    await page.evaluate(() => window.scrollTo(0, 0));
    await shoot(page, project, 'single-03-error-summary');
    await showConsent(page);
    await shoot(page, project, 'single-04-error-box');

    // The notice changes while the page is open: the next submit is consent_stale.
    await box(page).check();
    book.state.templateVersion = 'e2e-book-v2';
    await page.getByRole('button', { name: 'Book my interview' }).click();
    const changed = page.getByText(
      'The interview notice was updated while this page was open. Please read it again and tick the box.',
      { exact: true },
    ).first();
    await expect(changed).toBeVisible(AFTER_SUBMIT);
    await expect(box(page)).not.toBeChecked();
    await changed.evaluate((element) => element.scrollIntoView({ block: 'start' }));
    await shoot(page, project, 'single-05-notice-updated');
    dropNetworkLogLines(book, 409);
  });

  test('the manage page re-consent view', async ({ book }, testInfo) => {
    const project = testInfo.project.name;
    const { page } = book;
    book.state.singleConsent = true;
    if (book.state.manage) book.state.manage.consentCurrent = false;
    await openManage(book);
    await expect(page.getByRole('region', { name: 'Please review the updated interview notice' })).toBeVisible();
    await orbReady(page);
    await shoot(page, project, 'single-06-manage-top');
    await showConsent(page);
    await shoot(page, project, 'single-07-manage-consent');
  });

  test('the switch off: the five boxes, unchanged', async ({ book }, testInfo) => {
    const project = testInfo.project.name;
    const { page } = book;
    book.state.singleConsent = false;
    await openBook(book);
    await expect(heading(page, 'Book your interview with Lexy')).toBeVisible();
    await orbReady(page);
    await showConsent(page);
    await shoot(page, project, 'single-08-switch-off-five-boxes');
  });
});
