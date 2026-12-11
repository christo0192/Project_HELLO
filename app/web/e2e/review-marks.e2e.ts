/**
 * Reviewed / Not reviewed (0171) in a real browser: the candidate page's one-press mark and its phone
 * Notes, the Candidates list's review row and Review column, the R1 review page's mark and the R1 list's words.
 *
 * The fixture API answers marks only when a spec turns them on (`app.db.reviewMarks.enabled`), so every
 * older spec sees the pages as an older API leaves them; the last block pins that here too.
 *
 * The screenshots are the look of each state at 1440x900 (REVIEW_SHOTS_DIR, or the artifacts folder).
 */
import path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { ARTIFACTS_DIR, auditA11y } from './fixtures/axe';
import { R1_ROUND_ID, STAR_CANDIDATE_ID } from './fixtures/data';
import { expect, test, type AppHarness } from './fixtures/harness';
import { horizontalOverflow } from './fixtures/layout';

async function look(page: Page, name: string, project: string) {
  const dir = process.env.REVIEW_SHOTS_DIR ?? path.join(ARTIFACTS_DIR, 'review-marks', project);
  await page.screenshot({ path: path.join(dir, project === 'desktop' ? `${name}.png` : `${name}-${project}.png`), animations: 'disabled', caret: 'hide' });
}

async function noSideways(app: AppHarness) {
  expect(await horizontalOverflow(app.page), 'the page must not scroll sideways').toEqual({ overflowPx: 0, offenders: [] });
}

/** Where a box is: a press must not move what sits beside or below the control. */
const box = async (locator: Locator) => {
  const b = await locator.boundingBox();
  if (!b) throw new Error('not drawn');
  return { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) };
};

const writes = (app: AppHarness, kind: 'phone' | 'r1') => app.calls.filter((c) => c.url.includes(`/api/review-marks/${kind}/`));

test.describe('the candidate page', () => {
  test('marks the phone screening reviewed in one press, and nothing moves', async ({ app, page }, testInfo) => {
    app.db.reviewMarks.enabled = true;
    await app.goto(`/candidates/${STAR_CANDIDATE_ID}`);
    const mark = page.getByRole('button', { name: 'Mark reviewed' });
    await expect(mark).toBeVisible();
    const tabs = page.getByRole('tablist', { name: 'Candidate sections' });
    const control = page.locator('[data-review-mark]');
    const before = { tabs: await box(tabs), control: await box(control) };
    await look(page, 'phone-tab', testInfo.project.name);

    // From the keyboard: focus moves to the other state's button, never to the page.
    await mark.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText(/^Reviewed by you · /)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Undo review mark' })).toBeFocused();
    expect(writes(app, 'phone')).toHaveLength(1);
    expect({ tabs: await box(tabs), control: await box(control) }).toEqual(before);
    await look(page, 'phone-tab-reviewed', testInfo.project.name);
    await noSideways(app);
    await auditA11y(page, testInfo, 'review-marks-phone', { strict: true });

    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: 'Mark reviewed' })).toBeFocused();
    expect(await box(tabs)).toEqual(before.tabs);
    app.expectHealthy();
  });

  test('takes a note on the phone screening beside its transcript', async ({ app, page }) => {
    app.db.reviewMarks.enabled = true;
    await app.goto(`/candidates/${STAR_CANDIDATE_ID}`);
    const pair = page.getByRole('tablist', { name: 'Transcript and notes' });
    await pair.getByRole('tab', { name: /Notes/ }).click();
    await page.getByRole('button', { name: /^Add note/ }).click();
    await page.getByRole('textbox', { name: /^Note/ }).fill('Clear on targets; a second call on pricing.');
    await page.getByRole('button', { name: 'Save note' }).click();
    await expect(page.getByRole('region', { name: 'Notes list' }).getByText('Clear on targets; a second call on pricing.')).toBeVisible();
    expect(app.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/api/notes'))).toHaveLength(1);
    // Stored as the API stores a phone note: the candidate, the session, no round.
    const note = app.db.notes.at(-1)!;
    expect(note).toMatchObject({ candidate_id: STAR_CANDIDATE_ID, round_id: null });
    expect(note.session_id).toBeTruthy();
    app.expectHealthy();
  });
});

test.describe('the Candidates list', () => {
  test('filters on the review mark in one press, with counts, and its Review column says Reviewed', async ({ app, page }, testInfo) => {
    app.db.reviewMarks.enabled = true;
    await app.goto('/candidates');
    const control = page.getByRole('group', { name: /filter by review mark/i });
    await expect(control).toBeVisible();
    await expect(control.getByRole('button')).toHaveText([/^All\d+$/, /^Not reviewed\d+$/, /^Reviewed0$/]);
    await expect(page.getByRole('columnheader', { name: 'Review' })).toBeVisible();
    await expect(page.locator('[data-review-state="not_reviewed"]').first()).toHaveText('Not reviewed');
    // Mark the star candidate's latest screening from its page, then come back.
    await app.goto(`/candidates/${STAR_CANDIDATE_ID}`);
    await page.getByRole('button', { name: 'Mark reviewed' }).click();
    await expect(page.getByText(/^Reviewed by you · /)).toBeVisible();
    await app.goto('/candidates');
    await expect(control.getByRole('button', { name: /^Reviewed/ })).toHaveText('Reviewed1');
    // One tick, in the Review column, never beside the name.
    await expect(page.locator('[data-reviewed-tick]')).toHaveCount(1);
    const column = await page.getByRole('table').evaluate((table) => {
      const heads = Array.from(table.querySelectorAll('thead th')).map((th) => th.textContent);
      const cell = table.querySelector('[data-reviewed-tick]')!.closest('td')!;
      return { header: heads[Array.from(cell.parentElement!.children).indexOf(cell)] };
    });
    expect(column.header).toBe('Review');
    await look(page, 'candidates-list', testInfo.project.name);
    await control.getByRole('button', { name: /^Not reviewed/ }).click();
    await expect(page).toHaveURL(/review=not_reviewed/);
    await expect(page.locator('[data-reviewed-tick]')).toHaveCount(0);
    await noSideways(app);
    await auditA11y(page, testInfo, 'review-marks-candidates', { strict: true });
    app.expectHealthy();
  });
});

test.describe('R1', () => {
  test('the review page marks the round reviewed in one press, and nothing moves', async ({ app, page }, testInfo) => {
    app.db.reviewMarks.enabled = true;
    await app.goto(`/interviews/${R1_ROUND_ID}?tab=recording`);
    const mark = page.getByRole('button', { name: 'Mark reviewed' });
    await expect(mark).toBeVisible();
    const tabs = page.getByRole('tablist', { name: 'R1 review sections' });
    const before = await box(tabs);
    await look(page, 'r1-review', testInfo.project.name);
    await mark.click();
    await expect(page.getByText(/^Reviewed by you · /)).toBeVisible();
    expect(writes(app, 'r1')).toHaveLength(1);
    expect(await box(tabs)).toEqual(before);
    await look(page, 'r1-review-reviewed', testInfo.project.name);
    await noSideways(app);
    await auditA11y(page, testInfo, 'review-marks-r1-review', { strict: true });
    app.expectHealthy();
  });

  test('the list says Not reviewed and Reviewed with counts, and ticks a marked row', async ({ app, page }, testInfo) => {
    app.db.reviewMarks.enabled = true;
    app.db.reviewMarks.r1[R1_ROUND_ID] = { reviewed_at: '2026-12-09T09:00:00.000Z', reviewed_by: app.db.me.userId, attempt_session_id: null, stale: false };
    await app.goto('/interviews?view=all');
    const views = page.getByRole('group', { name: 'Interviews to show' });
    await expect(views.getByRole('button')).toHaveText([/^Not reviewed\d+$/, /^In progress\d+$/, /^Reviewed1$/, /^All\d+$/]);
    await expect(page.locator('[data-reviewed-tick]')).toHaveCount(1);
    await look(page, 'r1-list', testInfo.project.name);
    await noSideways(app);
    app.expectHealthy();
  });
});

test.describe('against an API that does not answer marks', () => {
  test('shows no mark, no Notes tab, no review filter and the older R1 words, and sends nothing', async ({ app, page }) => {
    await app.goto(`/candidates/${STAR_CANDIDATE_ID}`);
    await expect(page.getByRole('tab', { name: /Phone screening/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Mark reviewed' })).toHaveCount(0);
    await expect(page.getByRole('tablist', { name: 'Transcript and notes' })).toHaveCount(0);
    await app.goto('/candidates');
    await expect(page.getByRole('group', { name: /filter by review mark/i })).toHaveCount(0);
    await expect(page.getByRole('columnheader', { name: 'Review' })).toHaveCount(0);
    await app.goto('/interviews');
    await expect(page.getByRole('group', { name: 'Interviews to show' }).getByRole('button').first()).toHaveText('To review');
    await app.goto(`/interviews/${R1_ROUND_ID}`);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Mark reviewed' })).toHaveCount(0);
    expect(writes(app, 'phone')).toHaveLength(0);
    expect(writes(app, 'r1')).toHaveLength(0);
    app.expectHealthy();
  });
});
