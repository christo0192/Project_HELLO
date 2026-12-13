/**
 * Screenshots of every state of the public booking pages in the "Same Lexy" look (owner-approved
 * 2026-12-07), at 1x, on the desktop (1440x900) and phone (390x844) projects, for a person to
 * compare with the approved stills. Tagged `@shots`: `npm run e2e` skips it, `npm run e2e:shots`
 * runs it. Files land in `$BOOK_SHOTS_DIR` (default `.artifacts/screenshots/r1-book-lexy`) as
 * `<state>-<project>.png`.
 *
 * Capture asserts only that each state was reached (and, through the harness, that no console
 * error, unmocked or external request happened). Motion is allowed here, so the orb is the real
 * Rive orb; each shot waits for it to draw.
 */

import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { Page, Route } from '@playwright/test';
import { ARTIFACTS_DIR } from './fixtures/axe';
import { dropNetworkLogLines, expect, openBook, openManage, test, type BookHarness } from './fixtures/book-harness';
import { heading } from './fixtures/candidate-flows';
import { MOCK_API_ORIGIN } from './fixtures/env';
import { R1_BOOK_FAKE_ROUTES as ROUTES, R1_BOOK_TEMPLATE } from './fixtures/r1-book-api';

const SHOTS = process.env.BOOK_SHOTS_DIR ?? path.join(ARTIFACTS_DIR, 'screenshots', 'r1-book-lexy');
const AFTER_SUBMIT = { timeout: 15_000 };
const TYPED = Object.freeze({ name: 'Asha Rao', email: 'asha.rao@example.com', phone: '+91 98765 43210' });

test.use({ deviceScaleFactor: 1, reducedMotion: 'no-preference' });

async function shoot(page: Page, project: string, name: string, full = false): Promise<void> {
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}-${project}.png`), caret: 'hide' });
  if (full) {
    await page.screenshot({ path: path.join(SHOTS, `${name}-${project}-full.png`), fullPage: true, caret: 'hide' });
  }
}

/** Wait until the Rive orb draws (it loads after the page), then let it settle into its mode. */
async function orbReady(page: Page): Promise<void> {
  await expect(page.locator('.r1-lexy__orb')).toHaveAttribute('data-look', 'rive', { timeout: 20_000 });
  await page.waitForTimeout(1200);
}

/** Hold every request to one booking route until `release` is called. */
async function hold(page: Page, routePath: string): Promise<() => void> {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`${MOCK_API_ORIGIN}${routePath}`, async (route: Route) => {
    await gate;
    await route.fallback();
  });
  return release;
}

function radioGroup(page: Page, name: 'Day' | 'Time') {
  return page.getByRole('group', { name, exact: true });
}

async function pick(page: Page, group: 'Day' | 'Time', name: RegExp): Promise<void> {
  const radio = radioGroup(page, group).getByRole('radio', { name });
  await radio.locator('..').click();
  await expect(radio).toBeChecked();
}

async function agree(scope: Page): Promise<void> {
  const purposes = scope.getByRole('group', { name: 'Please agree to each purpose separately' }).getByRole('checkbox');
  await expect(purposes).toHaveCount(R1_BOOK_TEMPLATE.required_consents.length);
  for (const box of await purposes.all()) await box.check();
  await scope.getByRole('checkbox', { name: 'I confirm I am located in India.' }).check();
}

async function fillForm(page: Page, time = /^10:00–/): Promise<void> {
  await page.getByLabel('Full name', { exact: true }).fill(TYPED.name);
  await page.getByLabel('Email address', { exact: true }).fill(TYPED.email);
  await page.getByLabel('Mobile number', { exact: true }).fill(TYPED.phone);
  await pick(page, 'Day', /^Thu\b/);
  await pick(page, 'Time', time);
  await agree(page);
}

async function submitBook(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Book my interview' }).click();
}

async function top(page: Page): Promise<void> {
  await page.evaluate(() => window.scrollTo(0, 0));
}

test.describe('booking page states @shots', () => {
  test.describe.configure({ timeout: 120_000 });

  test('loading, the form, filled, errors and the booked card', async ({ book }, testInfo) => {
    const project = testInfo.project.name;
    const { page } = book;
    const release = await hold(page, ROUTES.slots);
    await page.goto('/book');
    await expect(page.getByRole('status').filter({ hasText: 'Loading interview times' })).toBeVisible();
    await orbReady(page);
    await shoot(page, project, 'book-01-loading');
    release();
    await expect(heading(page, 'Book your interview with Lexy')).toBeVisible();
    await page.waitForTimeout(900);
    await shoot(page, project, 'book-02-form-empty', true);

    // A failed check: the summary, the field errors, the grey orb.
    await page.getByLabel('Full name', { exact: true }).fill(TYPED.name);
    await page.getByLabel('Email address', { exact: true }).fill('asha.rao@example');
    await submitBook(page);
    await expect(page.getByRole('group', { name: 'Please check the following' })).toBeFocused();
    await page.waitForTimeout(900);
    await top(page);
    await shoot(page, project, 'book-03-errors', true);

    await page.getByLabel('Email address', { exact: true }).fill(TYPED.email);
    await page.getByLabel('Mobile number', { exact: true }).fill(TYPED.phone);
    await pick(page, 'Day', /^Thu\b/);
    await pick(page, 'Time', /^10:00–/);
    await agree(page);
    await page.waitForTimeout(900);
    await top(page);
    await shoot(page, project, 'book-04-filled', true);
    await page.getByRole('radio', { name: /^10:00–/ }).scrollIntoViewIfNeeded();
    await page.evaluate(() => window.scrollBy(0, -200));
    await shoot(page, project, 'book-05-time-chosen');

    // Submitting: the button holds, the fields are read-only, the orb sorts into bands.
    const releaseBook = await hold(page, ROUTES.book);
    await submitBook(page);
    await page.waitForTimeout(4500);
    await shoot(page, project, 'book-06-submitting');
    releaseBook();
    await expect(heading(page, 'Your interview is booked')).toBeVisible(AFTER_SUBMIT);
    await page.waitForTimeout(1500);
    await shoot(page, project, 'book-07-booked', true);
    book.expectHealthy();
  });

  test('time just taken, and the notice updated', async ({ book }, testInfo) => {
    const project = testInfo.project.name;
    const { page } = book;
    book.state.bookOutcome = 'slot_unavailable_once';
    await openBook(book);
    await orbReady(page);
    await fillForm(page);
    await submitBook(page);
    await expect(page.locator('p.r1-book__notice')).toBeVisible(AFTER_SUBMIT);
    await page.waitForTimeout(1000);
    await shoot(page, project, 'book-08-time-taken', true);

    // The notice changes while the page is open: the boxes are cleared and the page says so.
    await page.getByRole('radio', { name: /^10:30–/ }).locator('..').click();
    book.state.templateVersion = 'e2e-book-v2';
    await submitBook(page);
    await expect(page.locator('#r1-book-notice-changed')).toBeVisible(AFTER_SUBMIT);
    await page.waitForTimeout(1000);
    await shoot(page, project, 'book-09-notice-updated', true);
    dropNetworkLogLines(book, 409);
    book.expectHealthy();
  });

  test('the server refuses the details', async ({ book }, testInfo) => {
    const project = testInfo.project.name;
    const { page } = book;
    await openBook(book);
    await orbReady(page);
    await fillForm(page);
    book.state.failures.book = { status: 400, error: 'invalid_request' };
    await submitBook(page);
    await expect(page.getByRole('group', { name: 'Please check the following' })).toBeVisible(AFTER_SUBMIT);
    await page.waitForTimeout(900);
    await top(page);
    await shoot(page, project, 'book-10-server-invalid');
    dropNetworkLogLines(book, 400);
    book.expectHealthy();
  });

  for (const [name, setup, title, status] of [
    ['book-11-already-booked', (b: BookHarness) => { b.state.bookOutcome = 'already_booked'; }, 'You already have an interview booked', 409],
    ['book-12-not-found', (b: BookHarness) => { b.state.bookOutcome = 'not_found'; }, "We couldn't find your application", 404],
    ['book-13-could-not-complete', (b: BookHarness) => { b.state.failures.book = { status: 503, error: 'temporarily_unavailable' }; }, 'We could not complete your booking', 503],
    ['book-14-could-not-confirm', (b: BookHarness) => { b.state.failures.book = { status: 502, error: 'bad_gateway' }; }, 'We could not confirm your booking', 502],
    ['book-15-choose', (b: BookHarness) => { b.state.bookOutcome = 'choose'; }, 'Which role is this interview for?', 409],
  ] as const) {
    test(`outcome: ${name}`, async ({ book }, testInfo) => {
      const project = testInfo.project.name;
      const { page } = book;
      await openBook(book);
      await orbReady(page);
      await fillForm(page);
      setup(book);
      await submitBook(page);
      await expect(heading(page, title)).toBeVisible(AFTER_SUBMIT);
      await page.waitForTimeout(1500);
      await shoot(page, project, name);
      if (name === 'book-15-choose') {
        await page.getByRole('button', { name: 'Continue' }).click();
        await expect(page.getByRole('alert').filter({ hasText: 'Choose one of your applications.' })).toBeVisible();
        await page.waitForTimeout(900);
        await shoot(page, project, 'book-16-choose-error');
      }
      dropNetworkLogLines(book, status);
      book.expectHealthy();
    });
  }

  for (const [name, setup, title, status] of [
    ['book-17-not-open', (b: BookHarness) => { b.state.disabled = true; }, 'Booking is not open yet', 503],
    ['book-18-unavailable', (b: BookHarness) => { b.state.failures.slots = { status: 503, error: 'temporarily_unavailable' }; }, 'Booking is temporarily unavailable', 503],
    ['book-19-fully-booked', (b: BookHarness) => { b.state.fullyBooked = true; }, 'All interview times are taken', 0],
  ] as const) {
    test(`closed: ${name}`, async ({ book }, testInfo) => {
      const project = testInfo.project.name;
      const { page } = book;
      setup(book);
      await openBook(book);
      await expect(heading(page, title)).toBeVisible();
      await orbReady(page);
      await shoot(page, project, name);
      if (status) dropNetworkLogLines(book, status);
      book.expectHealthy();
    });
  }
});

test.describe('booking page with motion reduced, and without the orb @shots', () => {
  test.use({ reducedMotion: 'reduce' });

  test('reduced motion: the orb is drawn still and the page is whole', async ({ book }, testInfo) => {
    const project = testInfo.project.name;
    const { page } = book;
    await openBook(book);
    await orbReady(page);
    await fillForm(page);
    await top(page);
    await shoot(page, project, 'book-20-reduced-motion');
    book.expectHealthy();
  });

  test('the orb file fails to load: the plain core stays', async ({ book }, testInfo) => {
    const project = testInfo.project.name;
    const { page } = book;
    // The file itself, not the dev server's `?url` module that names it.
    await page.route((url) => url.pathname.endsWith('/ai-glow.riv') && url.search === '', (route) =>
      route.fulfill({ status: 404, body: '' }),
    );
    await openBook(book);
    await expect(page.locator('.r1-lexy__orb')).toHaveAttribute('data-fallback', 'riv_load', { timeout: 20_000 });
    await page.waitForTimeout(800);
    await shoot(page, project, 'book-21-orb-failed');
    // The 404 of the file itself is the only console line.
    dropNetworkLogLines(book, 404);
    book.expectHealthy();
  });
});

test.describe('manage page states @shots', () => {
  test.describe.configure({ timeout: 120_000 });

  test('loading, the booking, move, moved', async ({ book }, testInfo) => {
    const project = testInfo.project.name;
    const { page } = book;
    const release = await hold(page, ROUTES.manage);
    await page.goto('/book/manage#m=' + 'e2e-manage-not-a-secret-'.padEnd(43, 'x'));
    await expect(page.getByRole('status').filter({ hasText: 'Loading your interview' })).toBeVisible();
    await orbReady(page);
    await shoot(page, project, 'manage-01-loading');
    release();
    await expect(heading(page, 'Your interview with Lexy')).toBeVisible();
    await page.waitForTimeout(900);
    await shoot(page, project, 'manage-02-view');

    await page.getByRole('button', { name: 'Change the time' }).click();
    await expect(page.getByRole('heading', { level: 2, name: 'Pick a new time (India Standard Time)' })).toBeVisible();
    await page.getByRole('button', { name: 'Move my interview' }).click();
    await page.waitForTimeout(900);
    await shoot(page, project, 'manage-03-move-error', true);
    await pick(page, 'Day', /^Thu\b/);
    await pick(page, 'Time', /^14:00–/);
    await page.waitForTimeout(900);
    await shoot(page, project, 'manage-04-move', true);
    await page.getByRole('button', { name: 'Move my interview' }).click();
    await expect(heading(page, 'Your interview has moved')).toBeVisible(AFTER_SUBMIT);
    await page.waitForTimeout(1500);
    await shoot(page, project, 'manage-05-moved');
    book.expectHealthy();
  });

  test('cancel with withdraw, cancelled', async ({ book }, testInfo) => {
    const project = testInfo.project.name;
    const { page } = book;
    await openManage(book);
    await orbReady(page);
    await page.getByRole('button', { name: 'Cancel my interview' }).click();
    await page.getByRole('checkbox', { name: 'Also withdraw the consent I gave for this interview' }).check();
    await page.waitForTimeout(600);
    await shoot(page, project, 'manage-06-cancel', true);
    await page.getByRole('button', { name: 'Yes, cancel my interview' }).click();
    await expect(heading(page, 'Your interview is cancelled')).toBeVisible();
    await page.waitForTimeout(1200);
    await shoot(page, project, 'manage-07-cancelled');
    book.expectHealthy();
  });

  test('re-consent: errors, then agreed', async ({ book }, testInfo) => {
    const project = testInfo.project.name;
    const { page } = book;
    if (book.state.manage) book.state.manage.consentCurrent = false;
    await openManage(book);
    await orbReady(page);
    await shoot(page, project, 'manage-08-reconsent', true);
    const panel = page.getByRole('region', { name: 'Please review the updated interview notice' });
    await panel.getByRole('button', { name: 'Agree and keep my interview' }).click();
    await page.waitForTimeout(900);
    await shoot(page, project, 'manage-09-reconsent-errors', true);
    await agree(page);
    await panel.getByRole('button', { name: 'Agree and keep my interview' }).click();
    await expect(page.locator('p.r1-book__notice')).toHaveText('Thank you. Your consent is recorded.');
    await page.waitForTimeout(900);
    await shoot(page, project, 'manage-10-reconsent-done');
    book.expectHealthy();
  });

  test('a move refused, and a time taken', async ({ book }, testInfo) => {
    const project = testInfo.project.name;
    const { page } = book;
    await openManage(book);
    await orbReady(page);
    await page.getByRole('button', { name: 'Change the time' }).click();
    await pick(page, 'Day', /^Thu\b/);
    await pick(page, 'Time', /^14:00–/);
    book.state.failures.move = { status: 409, error: 'slot_unavailable' };
    await page.getByRole('button', { name: 'Move my interview' }).click();
    await expect(page.locator('p.r1-book__notice')).toBeVisible(AFTER_SUBMIT);
    await page.waitForTimeout(900);
    await shoot(page, project, 'manage-11-time-taken', true);
    await pick(page, 'Time', /^14:30–/);
    book.state.failures.move = { status: 409, error: 'move_not_allowed' };
    await page.getByRole('button', { name: 'Move my interview' }).click();
    await expect(heading(page, 'This change is no longer possible')).toBeVisible(AFTER_SUBMIT);
    await page.waitForTimeout(1200);
    await shoot(page, project, 'manage-12-not-allowed');
    dropNetworkLogLines(book, 409);
    book.expectHealthy();
  });

  test('a cancel that may have happened', async ({ book }, testInfo) => {
    const project = testInfo.project.name;
    const { page } = book;
    await openManage(book);
    await orbReady(page);
    await page.getByRole('button', { name: 'Cancel my interview' }).click();
    book.state.failures.cancel = { status: 502, error: 'bad_gateway' };
    await page.getByRole('button', { name: 'Yes, cancel my interview' }).click();
    await expect(heading(page, 'We could not confirm your change')).toBeVisible(AFTER_SUBMIT);
    await page.waitForTimeout(1200);
    await shoot(page, project, 'manage-13-uncertain');
    dropNetworkLogLines(book, 502);
    book.expectHealthy();
  });

  for (const [name, setup, title, status] of [
    ['manage-14-in-progress', (b: BookHarness) => { if (b.state.manage) b.state.manage.state = 'in_progress'; }, 'Your interview is starting', 0],
    ['manage-15-no-changes', (b: BookHarness) => { if (b.state.manage) { b.state.manage.canMove = false; b.state.manage.canCancel = false; } }, 'Your interview with Lexy', 0],
    ['manage-16-disabled', (b: BookHarness) => { b.state.disabled = true; }, 'Online changes are not available right now', 503],
    ['manage-17-unavailable', (b: BookHarness) => { b.state.failures.manage = { status: 503, error: 'temporarily_unavailable' }; }, 'This page is temporarily unavailable', 503],
    ['manage-18-inactive', (b: BookHarness) => { b.state.manage = null; }, 'This link is no longer active', 404],
  ] as const) {
    test(`state: ${name}`, async ({ book }, testInfo) => {
      const project = testInfo.project.name;
      const { page } = book;
      setup(book);
      await openManage(book);
      await expect(heading(page, title)).toBeVisible();
      await orbReady(page);
      await shoot(page, project, name);
      if (status) dropNetworkLogLines(book, status);
      book.expectHealthy();
    });
  }
});

test.describe('booking pages without :has() @shots', () => {
  // A faithful stand-in for a browser without :has() (older WebViews, in-app browsers): every
  // stylesheet is served with each rule that uses :has() dropped, and every
  // `@supports selector(:has(*))` block removed, exactly as such a browser would ignore them.
  const NOHAS = process.env.BOOK_NOHAS_DIR ?? path.join(SHOTS, 'nohas');

  async function withoutHas(page: Page): Promise<void> {
    await page.route((url) => url.pathname.endsWith('.css'), async (route) => {
      const response = await route.fetch();
      const body = await response.text();
      const strip = (css: string): string =>
        css
          // Comments first: a browser never reads one as part of a selector.
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/@supports selector\(:has\(\*\)\)\s*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '')
          .replace(/[^{}]*:has\([^{}]*\{[^{}]*\}/g, '');
      // Vite's dev server answers a CSS import with a module holding the CSS as one string.
      const next = body.replace(
        /(const __vite__css = ")((?:[^"\\]|\\.)*)(")/,
        (_all, open: string, css: string, close: string) => open + strip(css) + close,
      );
      await route.fulfill({ response, body: next });
    });
  }

  async function shootNoHas(page: Page, project: string, name: string): Promise<void> {
    mkdirSync(NOHAS, { recursive: true });
    await page.screenshot({ path: path.join(NOHAS, `${name}-${project}.png`), caret: 'hide' });
  }

  test('keyboard focus on a consent box, and the booked card', async ({ book }, testInfo) => {
    const project = testInfo.project.name;
    const { page } = book;
    await withoutHas(page);
    await openBook(book);
    // The stand-in took effect: no rule of the booking theme uses :has() any more.
    const hasRules = await page.evaluate(() =>
      Array.from(document.styleSheets).flatMap((sheet) => {
        try {
          return Array.from(sheet.cssRules).map((rule) => rule.cssText).filter((text) => text.includes(':has('));
        } catch {
          return [];
        }
      }),
    );
    expect(hasRules).toEqual([]);
    await orbReady(page);
    await fillForm(page);
    await page.getByRole('checkbox', { name: 'I confirm I am located in India.' }).uncheck();
    // Reach the first purpose box with the keyboard: from the notice region, one Tab.
    await page.getByRole('region', { name: 'Full notice' }).focus();
    await page.keyboard.press('Tab');
    const box = page.getByRole('group', { name: 'Please agree to each purpose separately' }).getByRole('checkbox').first();
    await expect(box).toBeFocused();
    const ring = await box.evaluate((element) => {
      const style = getComputedStyle(element);
      return `${style.outlineStyle} ${style.outlineWidth}`;
    });
    expect(ring).toBe('solid 2px');
    await box.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(400);
    await shootNoHas(page, project, 'form-consent-focus');

    await page.getByRole('checkbox', { name: 'I confirm I am located in India.' }).check();
    await submitBook(page);
    await expect(heading(page, 'Your interview is booked')).toBeVisible(AFTER_SUBMIT);
    await page.waitForTimeout(1500);
    await shootNoHas(page, project, 'booked');
    // Without :has() the page's own background stays the app's desk, so the shell's fixed
    // backdrop must cover the viewport and beyond (overscroll) in the theme's paper (Option B).
    const backdrop = await page.evaluate(() => {
      const main = document.querySelector('.r1-lexy') as HTMLElement;
      const after = getComputedStyle(main, '::after');
      return {
        html: getComputedStyle(document.documentElement).backgroundColor,
        position: after.position,
        top: after.top,
        background: after.backgroundColor,
      };
    });
    console.log(`[nohas] html background ${backdrop.html}; backdrop ${backdrop.position} ${backdrop.top} ${backdrop.background}`);
    expect(backdrop).toMatchObject({ position: 'fixed', background: 'rgb(255, 255, 255)' });
    book.expectHealthy();
  });

  test('the manage page booking card', async ({ book }, testInfo) => {
    const project = testInfo.project.name;
    const { page } = book;
    await withoutHas(page);
    await openManage(book);
    await expect(heading(page, 'Your interview with Lexy')).toBeVisible();
    await orbReady(page);
    await page.getByRole('button', { name: 'Change the time' }).focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await shootNoHas(page, project, 'manage-view-focus');
    book.expectHealthy();
  });
});
