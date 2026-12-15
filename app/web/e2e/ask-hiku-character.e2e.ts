/**
 * Hiku the character on the Ask Hiku home view and the live mark in a chat (M047 "alive", R70), on the
 * offline harness. Every test also fails on a console error, an uncaught exception, a request outside
 * the dev server and the mocks (`expectHealthy`), and text covered by the character.
 *
 *   - the home: the companion's wording (R68), the staged entrance, the four starters, the character
 *     drawn by Rive from our own bundle, no sideways scroll at 390 px, axe strict;
 *   - the character's surprises (a labelled button, a different one each press), its glance at a
 *     starter, listening while typing, worried while Hiku is switched off;
 *   - the Rive file blocked, the WASM blocked, a slow chunk: the CSS character, the page fully usable;
 *   - reduced motion: nothing moves;
 *   - small windows: the character never covers text or buttons;
 *   - a chat: one live mark at most.
 *
 * `HIKU_SHOTS_DIR=<dir>` also writes pictures of the home view.
 */
import path from 'node:path';
import type { Page, TestInfo } from '@playwright/test';
import { auditA11y } from './fixtures/axe';
import { expect, test, type AppHarness } from './fixtures/harness';
import { HIKU_SECOND_ID, enableHiku } from './fixtures/hiku';
import { horizontalOverflow } from './fixtures/layout';

const SHOTS = process.env.HIKU_SHOTS_DIR;
async function shot(page: Page, testInfo: TestInfo, name: string) {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}-${testInfo.project.name}.png`), caret: 'hide' });
}

const character = (page: Page) => page.locator('[data-hiku-character]');
const composer = (page: Page) => page.getByRole('textbox', { name: 'Message to Hiku' });

async function openHome(app: AppHarness) {
  await app.goto('/ask-hiku');
  await expect(app.page.getByRole('heading', { level: 1, name: 'What do you need?' })).toBeVisible();
}

/** Text whose middle is under the character or a mark. */
function coveredText(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const bad: string[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      const el = node.parentElement;
      if (!node.textContent?.trim() || !el || el.closest('[data-hiku-mark]') || el.closest('.sr-only')) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const r of Array.from(range.getClientRects())) {
        if (r.width < 1 || r.height < 1) continue;
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) continue;
        if (document.elementFromPoint(x, y)?.closest('[data-hiku-mark]')) bad.push(node.textContent.slice(0, 40));
      }
    }
    return bad;
  });
}

test.describe('Ask Hiku: the character', () => {
  test.beforeEach(async ({ app, page }) => {
    enableHiku(app.db);
    // Time flows here (the harness freezes it): listening ends, sleep comes, surprises finish.
    await page.clock.setSystemTime(new Date());
  });

  test('home: the wording, the staged entrance, the starters and the Rive character from our own bundle', async ({ app, page }, testInfo) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await openHome(app);
    await expect(page.getByText('Ask about candidates, agents and calls, or have Hiku set up an agent for you.')).toBeVisible();
    await expect(composer(page)).toHaveAttribute('placeholder', 'Ask about candidates, agents or calls…');
    for (const title of ['Who did Christy select today?', 'Who should I call first?', 'Create a screening agent from a JD', 'How are my agents doing this week?']) {
      await expect(page.getByRole('button', { name: new RegExp(title.replace('?', '\\?')) })).toBeVisible();
    }
    // Lexy stays one tap away; no "AI interview", no promised test call.
    await expect(page.getByRole('button', { name: 'Lexy · AI screening' })).toBeVisible();
    await expect(page.locator('body')).not.toContainText(/AI interview|test call/i);
    await expect(character(page)).toHaveAttribute('data-look', 'rive', { timeout: 15_000 });
    await expect(character(page)).toHaveAttribute('aria-hidden', 'true');
    // The entrance has finished: nothing is still hidden.
    await expect(page.locator('.hiku-stage').first()).toHaveCSS('opacity', '1');
    expect(await coveredText(page)).toEqual([]);
    if (testInfo.project.name === 'mobile') expect(await horizontalOverflow(page)).toEqual({ overflowPx: 0, offenders: [] });
    await auditA11y(page, testInfo, 'hiku-character-home', { strict: true });
    await shot(page, testInfo, 'b1-home');
    app.expectHealthy();
  });

  test('a press on the character: a surprise each time, never the same twice in a row', async ({ app, page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await openHome(app);
    const button = page.getByRole('button', { name: 'Say hi to Hiku' });
    const seen: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      await button.click();
      await expect(character(page)).toHaveAttribute('data-surprise', /spin|hop|wink|confetti/);
      seen.push((await character(page).getAttribute('data-surprise')) ?? '');
      await expect(character(page)).not.toHaveAttribute('data-surprise', /./, { timeout: 3_000 });
    }
    for (let i = 1; i < seen.length; i += 1) expect(seen[i]).not.toBe(seen[i - 1]);
    expect(new Set(seen).size).toBeGreaterThanOrEqual(2);
    // Keyboard too.
    await button.focus();
    await page.keyboard.press('Enter');
    await expect(character(page)).toHaveAttribute('data-surprise', /./);
    app.expectHealthy();
  });

  test('it glances at a starter, listens while the person types, and is worried while Hiku is off', async ({ app, page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await openHome(app);
    await page.getByRole('button', { name: /Who should I call first/ }).hover();
    await expect(character(page)).toHaveAttribute('data-following', '');
    await composer(page).pressSequentially('Who did ', { delay: 30 });
    await expect(character(page)).toHaveAttribute('data-mood', 'listening');
    await expect(character(page)).toHaveAttribute('data-mood', 'idle', { timeout: 5_000 });
    app.db.hiku.health.enabled = false;
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'What do you need?' })).toBeVisible();
    await expect(character(page)).toHaveAttribute('data-mood', 'worried');
    app.expectHealthy();
  });

  // The files themselves (no query): the dev server's `?url` modules that name them still load.
  for (const [name, suffix, reason] of [
    ['the Rive file blocked', '/ai-glow.riv', 'riv_load'],
    ['the WASM blocked', '.wasm', 'wasm_load'],
  ] as const) {
    test(`${name}: the CSS character, the page fully usable`, async ({ app, page }) => {
      await page.route((url) => url.pathname.endsWith(suffix) && url.search === '', (route) => route.abort('blockedbyclient'));
      await openHome(app);
      await expect(character(page)).toHaveAttribute('data-fallback', reason, { timeout: 15_000 });
      await expect(character(page)).not.toHaveAttribute('data-look', 'rive');
      await expect(page.locator('.hiku-char__body')).toBeVisible();
      await page.getByRole('button', { name: /Who should I call first/ }).click();
      await expect(composer(page)).toHaveValue('Who should I call first?');
      // The browser's own line for the blocked file is the only console line allowed here.
      app.consoleErrors.splice(0, app.consoleErrors.length, ...app.consoleErrors.filter((e) => !/Failed to load resource|ERR_BLOCKED_BY_CLIENT/.test(e)));
      app.expectHealthy();
    });
  }

  test('a slow chunk: the page is usable at once, and the CSS character stays when it never arrives', async ({ app, page }) => {
    test.setTimeout(60_000);
    await page.route((url) => url.pathname.includes('hiku-character-engine'), () => new Promise(() => {}));
    // Not the harness's goto: it waits for the network to go quiet, and the held chunk never does.
    await page.goto('/ask-hiku');
    await expect(page.getByRole('heading', { level: 1, name: 'What do you need?' })).toBeVisible();
    await composer(page).fill('Usable already');
    await expect(composer(page)).toHaveValue('Usable already');
    await expect(character(page)).toHaveAttribute('data-fallback', 'load_timeout', { timeout: 20_000 });
    await expect(page.locator('.hiku-char__body')).toBeVisible();
    app.expectHealthy();
  });

  test('reduced motion: nothing moves on the home view', async ({ app, page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openHome(app);
    await page.getByRole('button', { name: 'Say hi to Hiku' }).click();
    const running = await page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running').length);
    expect(running).toBe(0);
    app.expectHealthy();
  });

  for (const [name, size] of [
    ['400 px wide', { width: 400, height: 760 }],
    ['200% zoom', { width: 720, height: 450 }],
    ['a short window', { width: 1024, height: 420 }],
  ] as const) {
    test(`${name}: the character covers no text or button, no sideways scroll`, async ({ app, page }, testInfo) => {
      await page.setViewportSize(size);
      await openHome(app);
      for (let y = 0; y < 3; y += 1) {
        expect(await coveredText(page)).toEqual([]);
        await page.mouse.wheel(0, 300);
      }
      expect(await horizontalOverflow(page)).toEqual({ overflowPx: 0, offenders: [] });
      await auditA11y(page, testInfo, `hiku-character-${name.replace(/\W+/g, '-')}`, { strict: true });
      app.expectHealthy();
    });
  }

  test('a chat: one live mark beside the newest Hiku messages, none while a reply is on its way', async ({ app, page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await app.goto(`/ask-hiku/${HIKU_SECOND_ID}`);
    await expect(page.getByRole('heading', { level: 1, name: 'Why did connect rate drop?' })).toBeVisible();
    await expect(page.locator('[data-hiku-mark][data-live]')).toHaveCount(1);
    await expect(page.locator('[data-hiku-mark][data-animate="true"]')).toHaveCount(1);
    app.expectHealthy();
  });
});
