/**
 * Screenshots of Sources (M067), with invented data. Tagged `@shots`, so `npm run e2e` skips it. They go to
 * SOURCES_SHOTS_DIR, or the artifacts folder; desktop and phone by the two projects.
 */
import path from 'node:path';
import type { Page } from '@playwright/test';
import { ARTIFACTS_DIR } from './fixtures/axe';
import { armBotKnowledge, armSources } from './fixtures/bot-knowledge';
import { careersPage, changedPage, manySources, overLimit, worstCase } from './fixtures/bot-sources';
import { expect, test } from './fixtures/harness';

const LIST = '/bot-knowledge?tab=sources';

async function shoot(page: Page, project: string, name: string, fullPage = true) {
  const dir = process.env.SOURCES_SHOTS_DIR ?? path.join(ARTIFACTS_DIR, 'sources');
  const size = project === 'mobile' ? 'phone-390' : 'desktop-1440';
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const before = page.viewportSize();
  if (fullPage && before) {
    // A window as tall as the page, so the bar at the bottom stands at the bottom and covers nothing.
    const height = await page.evaluate(() => document.documentElement.scrollHeight);
    await page.setViewportSize({ width: before.width, height: Math.max(before.height, height + 4) });
  }
  await page.screenshot({ path: path.join(dir, `${name}-${size}.png`), animations: 'disabled', caret: 'hide', fullPage });
  if (before) await page.setViewportSize(before);
}

/** The window as a person sees it half way down the sections. */
async function toSections(page: Page) {
  await page.getByRole('switch').first().evaluate((el) => window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - 160 }));
}

test.describe('Sources screenshots @shots', () => {
  test('empty, and adding a link', async ({ app, page }, info) => {
    armBotKnowledge(app.db);
    armSources(app.db, [], { enabled: false });
    await app.goto(LIST);
    await expect(page.getByText('No sources yet.')).toBeVisible();
    await shoot(page, info.project.name, '1-empty');
    await page.getByRole('button', { name: 'Add link' }).click();
    await page.getByRole('button', { name: /Which job\?/ }).click();
    await page.getByRole('option', { name: 'All jobs' }).click();
    await shoot(page, info.project.name, '6-add-link', false);
  });

  test('a list with several states', async ({ app, page }, info) => {
    armBotKnowledge(app.db);
    armSources(app.db, manySources());
    await app.goto(LIST);
    await expect(page.getByRole('article')).toHaveCount(7);
    await shoot(page, info.project.name, '2-list');
  });

  test('the review, with held and hidden sections', async ({ app, page }, info) => {
    armBotKnowledge(app.db);
    const source = careersPage();
    armSources(app.db, [source]);
    await app.goto(`${LIST}&source=${source.id}`);
    await expect(page.getByRole('switch', { name: 'Leave' })).toBeVisible();
    await shoot(page, info.project.name, '3-review-held-hidden');
    await toSections(page);
    await shoot(page, info.project.name, '3b-review-first-screen', false);
  });

  test('over the limit', async ({ app, page }, info) => {
    armBotKnowledge(app.db);
    const [handbook, source] = overLimit();
    armSources(app.db, [handbook, source]);
    await app.goto(`${LIST}&source=${source.id}`);
    await expect(page.getByText(/^Too much text for/).first()).toBeVisible();
    await toSections(page);
    await shoot(page, info.project.name, '4-over-limit', false);
  });

  test('a page that changed', async ({ app, page }, info) => {
    armBotKnowledge(app.db);
    const source = changedPage();
    armSources(app.db, [source]);
    await app.goto(`${LIST}&source=${source.id}`);
    await expect(page.getByText('No longer on the page: Cab service')).toBeVisible();
    await shoot(page, info.project.name, '5-page-changed');
  });

  test('worst case', async ({ app, page }, info) => {
    armBotKnowledge(app.db);
    const source = worstCase();
    armSources(app.db, [source]);
    await app.goto(LIST);
    await shoot(page, info.project.name, '7-worst-list', false);
    await page.getByRole('button', { name: /^Review:/ }).click();
    await expect(page.getByRole('switch').first()).toBeVisible();
    await toSections(page);
    await shoot(page, info.project.name, '8-worst-review', false);
  });
});
