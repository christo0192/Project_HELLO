/**
 * The booking pages with the ONE consent checkbox (owner 2026-12-07), on the desktop and phone
 * projects, against the fake booking API with its `singleConsent` switch on (the server's
 * R1_MEET_PUBLIC_SINGLE_CONSENT). r1-book.e2e.ts runs the same pages with the switch off: the five
 * boxes, unchanged. The notice text in the fake is test data, not the live notice.
 *
 * What this proves: the four points are a list tied to the one box, the keyboard reaches and
 * ticks it, the error and its summary are announced and focus the box, the posted consent is the
 * four keys, the India tick and the agreement id, the manage page's re-consent does the same, and
 * the restart instant (an API instance from before the change refusing `agreement_id` with 400)
 * lands the person on the form again in five-box mode, typed values and time kept, nothing re-sent.
 * The key states run axe strictly.
 */

import type { Locator, Page } from '@playwright/test';
import { auditA11y } from './fixtures/axe';
import {
  bodiesOf,
  dropNetworkLogLines,
  expect,
  expectBookHygiene,
  openBook,
  openManage,
  test,
} from './fixtures/book-harness';
import { expectMobileFits, heading } from './fixtures/candidate-flows';
import {
  MANAGE_TOKEN,
  R1_BOOK_AGREEMENT_TEXT,
  R1_BOOK_TEMPLATE,
  r1BookAgreementId,
} from './fixtures/r1-book-api';

const BOOKED_TITLE = 'Your interview is booked';
const AFTER_SUBMIT = { timeout: 15_000 };
const TYPED = Object.freeze({ name: 'Asha Rao', email: 'asha.rao@example.com', phone: '+91 98765 43210' });
const ERROR = 'Tick the box to agree and to confirm that you are located in India.';

const SINGLE_CONSENT = {
  template_version: R1_BOOK_TEMPLATE.version,
  consents: [...R1_BOOK_TEMPLATE.required_consents],
  in_india: true,
  agreement_id: r1BookAgreementId(R1_BOOK_TEMPLATE.version),
};

function timeRadio(page: Page, start: string): Locator {
  return page.getByRole('group', { name: 'Time', exact: true }).getByRole('radio', { name: new RegExp(`^${start}–`) });
}

async function pick(radio: Locator): Promise<void> {
  await radio.locator('..').click();
  await expect(radio).toBeChecked();
}

async function fillDetailsAndTime(page: Page): Promise<void> {
  await page.getByLabel('Full name', { exact: true }).fill(TYPED.name);
  await page.getByLabel('Email address', { exact: true }).fill(TYPED.email);
  await page.getByLabel('Mobile number', { exact: true }).fill(TYPED.phone);
  await pick(page.getByRole('group', { name: 'Day', exact: true }).getByRole('radio', { name: /^Thu\b/ }));
  await pick(timeRadio(page, '10:00'));
}

/** The consent block of the single mode, checked the same way on both pages. */
async function expectOneBox(scope: Page | Locator, prefix: 'r1-book' | 'r1-manage'): Promise<Locator> {
  const group = scope.getByRole('group', { name: 'Your consent', exact: true });
  await expect(group).toBeVisible();
  await expect(group.getByRole('listitem')).toHaveText(R1_BOOK_TEMPLATE.consent_items.map((item) => item.label));
  await expect(scope.getByRole('checkbox')).toHaveCount(1);
  const box = group.getByRole('checkbox', { name: R1_BOOK_AGREEMENT_TEXT, exact: true });
  await expect(box).toHaveAttribute('id', `${prefix}-agreement`);
  await expect(box).toHaveAttribute('aria-describedby', `${prefix}-agreement-points`);
  await expect(box).toHaveAccessibleDescription(R1_BOOK_TEMPLATE.consent_items.map((item) => item.label).join(' '));
  await expect(scope.getByRole('checkbox', { name: 'I confirm I am located in India.', exact: true })).toHaveCount(0);
  return box;
}

test.describe('the booking page with the one consent checkbox', () => {
  test.beforeEach(({ book }) => {
    book.state.singleConsent = true;
  });

  test('one box under the listed points; the keyboard ticks it; the posted consent carries the agreement id', async ({ book }, testInfo) => {
    const { page } = book;
    await openBook(book);
    const box = await expectOneBox(page, 'r1-book');
    await expectMobileFits(page, testInfo);
    await auditA11y(page, testInfo, 'r1-book-single-form', { strict: true });

    await fillDetailsAndTime(page);
    // The keyboard: from the notice region, the next stop is the one box, then the submit button.
    await page.getByRole('region', { name: 'Full notice' }).focus();
    await page.keyboard.press('Tab');
    await expect(box).toBeFocused();
    await page.keyboard.press('Space');
    await expect(box).toBeChecked();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Book my interview' })).toBeFocused();
    await page.keyboard.press('Enter');

    await expect(heading(page, BOOKED_TITLE)).toBeVisible(AFTER_SUBMIT);
    const posts = bodiesOf(book, 'book');
    expect(posts).toHaveLength(1);
    expect(posts[0]?.consent).toEqual(SINGLE_CONSENT);
    await expectBookHygiene(book, [TYPED.name, TYPED.email, TYPED.phone]);
    book.expectHealthy();
  });

  test('unticked: one error, announced in the summary and on the box; its button focuses the box', async ({ book }, testInfo) => {
    const { page } = book;
    await openBook(book);
    await fillDetailsAndTime(page);
    await page.getByRole('button', { name: 'Book my interview' }).click();
    const summary = page.getByRole('group', { name: 'Please check the following' });
    await expect(summary).toBeFocused();
    await expect(summary.getByRole('button')).toHaveText([ERROR]);
    const box = page.getByRole('checkbox', { name: R1_BOOK_AGREEMENT_TEXT, exact: true });
    await expect(box).toHaveAttribute('aria-invalid', 'true');
    await expect(box).toHaveAttribute('aria-describedby', 'r1-book-agreement-points r1-book-agreement-error');
    await expect(page.locator('#r1-book-agreement-error')).toHaveText(ERROR);
    await auditA11y(page, testInfo, 'r1-book-single-error', { strict: true });
    await summary.getByRole('button', { name: ERROR }).click();
    await expect(box).toBeFocused();
    expect(bodiesOf(book, 'book')).toEqual([]);
    book.expectHealthy();
  });

  test('the restart instant: an old API refuses agreement_id (400); the page reads the notice again and the person books with the five boxes', async ({ book }) => {
    const { page } = book;
    await openBook(book);
    await fillDetailsAndTime(page);
    await (await expectOneBox(page, 'r1-book')).check();
    // The next requests reach an API instance from before the one checkbox.
    book.state.acceptsAgreement = false;
    book.state.singleConsent = false;
    await page.getByRole('button', { name: 'Book my interview' }).click();
    const summary = page.getByRole('group', { name: 'Please check the following' });
    await expect(summary).toBeFocused(AFTER_SUBMIT);
    await expect(summary.getByRole('button')).toHaveText(['Some details could not be accepted. Check each field and try again.']);
    // Five boxes, none ticked; the typed details and the time are kept; nothing was sent again.
    const purposes = page.getByRole('group', { name: 'Please agree to each purpose separately' }).getByRole('checkbox');
    await expect(purposes).toHaveCount(4);
    for (const box of await page.getByRole('checkbox').all()) await expect(box).not.toBeChecked();
    await expect(page.getByLabel('Full name', { exact: true })).toHaveValue(TYPED.name);
    await expect(timeRadio(page, '10:00')).toBeChecked();
    expect(bodiesOf(book, 'book')).toHaveLength(1);
    expect(bodiesOf(book, 'consentTemplate')).toHaveLength(2);

    for (const box of await purposes.all()) await box.check();
    await page.getByRole('checkbox', { name: 'I confirm I am located in India.' }).check();
    await page.getByRole('button', { name: 'Book my interview' }).click();
    await expect(heading(page, BOOKED_TITLE)).toBeVisible(AFTER_SUBMIT);
    const posts = bodiesOf(book, 'book');
    expect(posts).toHaveLength(2);
    expect(posts[1]?.consent).toEqual({
      template_version: R1_BOOK_TEMPLATE.version,
      consents: [...R1_BOOK_TEMPLATE.required_consents],
      in_india: true,
    });
    // The browser logs the refused request's 400; the page itself handled it.
    dropNetworkLogLines(book, 400);
    book.expectHealthy();
  });
});

test.describe('the manage page re-consent with the one consent checkbox', () => {
  test('a changed notice is asked with the one box, and agreeing records the agreement id', async ({ book }, testInfo) => {
    book.state.singleConsent = true;
    if (book.state.manage) book.state.manage.consentCurrent = false;
    const { page } = book;
    await openManage(book);
    const panel = page.getByRole('region', { name: 'Please review the updated interview notice' });
    await expect(panel).toBeVisible();
    const box = await expectOneBox(panel, 'r1-manage');
    await auditA11y(page, testInfo, 'r1-book-single-manage-reconsent', { strict: true });
    await box.check();
    await panel.getByRole('button', { name: 'Agree and keep my interview' }).click();
    await expect(page.locator('p.r1-book__notice')).toHaveText('Thank you. Your consent is recorded.');
    expect(bodiesOf(book, 'consent')).toEqual([{ token: MANAGE_TOKEN, consent: SINGLE_CONSENT }]);
    book.expectHealthy();
  });
});
