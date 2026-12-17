/**
 * Warm and cold leads on the Candidates page in a real browser (owner, 2026-12-17; migration 0218).
 *
 * - "All leads", "Warm · Hello Christy" and "Cold · New Lead" above the colour bar, each with its count; a
 *   press narrows the list and the bar (the eight still add up to its total), and the address keeps it.
 * - A "Warm" / "Cold" word on each row with a lane.
 * - Both list modes show the same choice and counts.
 * - No sideways scroll at 375, 768 and 1293 wide, with a lead type chosen.
 *
 * Screenshots go to LEAD_SHOTS_DIR (or the artifacts folder).
 */
import path from 'node:path';
import type { Page } from '@playwright/test';
import { ARTIFACTS_DIR, auditA11y } from './fixtures/axe';
import { expect, test } from './fixtures/harness';
import { horizontalOverflow } from './fixtures/layout';

const control = (page: Page) => page.getByRole('group', { name: /^Lead type: filter by warm or cold lead/ });
const choice = (page: Page, name: RegExp) => control(page).getByRole('button', { name });

async function readLeads(page: Page) {
  const choices = await control(page).getByRole('button').allTextContents();
  const bar = (await page.locator('[data-group-bar] [data-group-total]').textContent())?.trim() ?? '';
  const groups = (await page.locator('[data-group-bar] [data-group-count]').allTextContents()).map((n) => Number(n.replace(/,/g, '')));
  return { choices, bar, eightAddUp: groups.reduce((a, b) => a + b, 0) === Number(bar.replace(/[^0-9]/g, '')) };
}

test.describe('Candidates lead type', () => {
  test('a press narrows the list and the bar, and the address keeps it', async ({ app, page }, testInfo) => {
    await app.goto('/candidates');
    await expect(choice(page, /^All leads/)).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('tbody [data-lead-lane="warm"]').first()).toHaveText('Warm lead');
    await choice(page, /^Cold · New Lead/).click();
    await expect(page).toHaveURL(/lead=cold/);
    await expect(choice(page, /^Cold · New Lead/)).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('tbody [data-lead-lane="warm"]')).toHaveCount(0);
    await expect(page.locator('tbody [data-lead-lane="cold"]')).toHaveCount(3);
    expect((await readLeads(page)).eightAddUp).toBe(true);
    await page.reload();
    await expect(choice(page, /^Cold · New Lead/)).toHaveAttribute('aria-pressed', 'true');
    await auditA11y(page, testInfo, 'candidates-lead-cold', { strict: true });
    app.expectHealthy();
  });

  test('server mode shows the same choice and counts as the legacy list', async ({ app, page }) => {
    await app.goto('/candidates?lead=warm');
    const legacy = await readLeads(page);
    app.db.me = { ...app.db.me, serverCandidateList: true };
    await app.goto('/candidates?lead=warm');
    await expect(control(page)).toBeVisible();
    await expect.poll(() => app.calls.some((c) => new URL(c.url).pathname === '/api/candidates/facets')).toBe(true);
    expect(await readLeads(page)).toEqual(legacy);
    app.expectHealthy();
  });

  for (const width of [375, 768, 1293]) {
    test(`at ${width} wide nothing scrolls sideways with a lead type chosen @shots`, async ({ app, page }) => {
      await page.setViewportSize({ width, height: 900 });
      await app.goto('/candidates?lead=cold');
      await expect(control(page)).toBeVisible();
      expect(await horizontalOverflow(page), 'the page must not scroll sideways').toEqual({ overflowPx: 0, offenders: [] });
      const dir = process.env.LEAD_SHOTS_DIR ?? path.join(ARTIFACTS_DIR, 'candidates-lead');
      await page.screenshot({ path: path.join(dir, `${width}-cold.png`), animations: 'disabled', caret: 'hide', fullPage: true });
      app.expectHealthy();
    });
  }
});
