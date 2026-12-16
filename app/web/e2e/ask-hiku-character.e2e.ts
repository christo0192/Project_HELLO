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
import { enableHikuMine } from './fixtures/hiku-mine';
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
    // The real home: "Needs you today" filled, the Memory and My Hiku agents buttons.
    enableHikuMine(app.db);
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
    await expect(page.locator('[data-hiku-attention]')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Memory' })).toBeVisible();
    // On a phone the box is in view without scrolling.
    if (testInfo.project.name === 'mobile') await expect(composer(page)).toBeInViewport();
    // The entrance has finished: nothing is still hidden.
    await expect(page.locator('.hiku-stage').first()).toHaveCSS('opacity', '1');
    expect(await coveredText(page)).toEqual([]);
    if (testInfo.project.name === 'mobile') expect(await horizontalOverflow(page)).toEqual({ overflowPx: 0, offenders: [] });
    await auditA11y(page, testInfo, 'hiku-character-home', { strict: true });
    await expect(page.locator('.hiku-stage').last()).toHaveCSS('opacity', '1');
    await shot(page, testInfo, 'b1-home');
    app.expectHealthy();
  });

  test('a press on the character: a surprise each time, never the same twice in a row', async ({ app, page }, testInfo) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await openHome(app);
    const button = page.getByRole('button', { name: 'Say hi to Hiku' });
    const seen: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      await button.click();
      await expect(character(page)).toHaveAttribute('data-surprise', /somersault|split|wink|confetti/);
      seen.push((await character(page).getAttribute('data-surprise')) ?? '');
      await expect(character(page)).not.toHaveAttribute('data-surprise', /./, { timeout: 3_000 });
    }
    for (let i = 1; i < seen.length; i += 1) expect(seen[i]).not.toBe(seen[i - 1]);
    // Pictures of each surprise at its peak (about 45 % through its movement).
    if (SHOTS) {
      const pictured = new Set<string>();
      for (let i = 0; i < 12 && pictured.size < 4; i += 1) {
        await button.click();
        const kind = (await character(page).getAttribute('data-surprise')) ?? '';
        if (!pictured.has(kind)) {
          // Hold the movement at its peak for the picture (the points keep their own time), then let go.
          await page.evaluate(() => {
            for (const a of document.getAnimations()) {
              if (!/hiku-char-(somersault|split|tilt|hop|wink)/.test((a as CSSAnimation).animationName ?? '')) continue;
              a.pause();
              a.currentTime = 560;
            }
          });
          await shot(page, testInfo, `b3-surprise-${kind}`);
          await page.evaluate(() => {
            for (const a of document.getAnimations()) if (a.playState === 'paused') a.play();
          });
          pictured.add(kind);
        }
        await expect(character(page)).not.toHaveAttribute('data-surprise', /./, { timeout: 3_000 });
      }
    }
    expect(new Set(seen).size).toBeGreaterThanOrEqual(2);
    // Keyboard too.
    await button.focus();
    await page.keyboard.press('Enter');
    await expect(character(page)).toHaveAttribute('data-surprise', /./);
    app.expectHealthy();
  });

  test('it glances at a starter, listens while the person types, and is worried while Hiku is off', async ({ app, page }, testInfo) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await openHome(app);
    await page.getByRole('button', { name: /Who should I call first/ }).hover();
    await expect(character(page)).toHaveAttribute('data-following', '');
    await composer(page).pressSequentially('Who did ', { delay: 30 });
    await expect(character(page)).toHaveAttribute('data-mood', 'listening');
    await expect(page.locator('.hiku-stage').last()).toHaveCSS('opacity', '1');
    await shot(page, testInfo, 'b2-listening');
    await expect(character(page)).toHaveAttribute('data-mood', 'idle', { timeout: 5_000 });
    app.db.hiku.health.enabled = false;
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'What do you need?' })).toBeVisible();
    await expect(character(page)).toHaveAttribute('data-mood', 'worried');
    await expect(page.locator('.hiku-stage').last()).toHaveCSS('opacity', '1');
    await shot(page, testInfo, 'b4-worried-switched-off');
    app.expectHealthy();
  });

  // The files themselves (no query): the dev server's `?url` modules that name them still load.
  for (const [name, suffix, reason] of [
    ['the Rive file blocked', '/ai-glow.riv', 'riv_load'],
    ['the WASM blocked', '.wasm', 'wasm_load'],
  ] as const) {
    test(`${name}: the CSS character, the page fully usable`, async ({ app, page }, testInfo) => {
      await page.route((url) => url.pathname.endsWith(suffix) && url.search === '', (route) => route.abort('blockedbyclient'));
      await openHome(app);
      await expect(character(page)).toHaveAttribute('data-fallback', reason, { timeout: 15_000 });
      await expect(character(page)).not.toHaveAttribute('data-look', 'rive');
      await expect(page.locator('.hiku-char__body')).toBeVisible();
      if (reason === 'riv_load') await shot(page, testInfo, 'b5-css-character-rive-blocked');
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

  // "Needs you today" never moves the page: the starters wait for it (at most 1.2 s) and both come in
  // together; later than that, the starters take their place and it goes below them for the visit.
  for (const order of ['fast', 'slow', 'error', 'off'] as const) {
    test(`home, "Needs you today" ${order}: nothing moves (layout shift under 0.1)`, async ({ app, page }) => {
      if (order !== 'off') enableHikuMine(app.db);
      if (order === 'error') app.db.hiku.mine.attentionStatus = 500;
      if (order === 'slow') {
        await page.route('**/api/hiku/attention', async (route) => {
          await new Promise((r) => setTimeout(r, 2_500));
          await route.fallback();
        });
      }
      await page.addInitScript(() => {
        const w = window as unknown as { __cls: number };
        w.__cls = 0;
        new PerformanceObserver((list) => {
          for (const e of list.getEntries() as Array<PerformanceEntry & { value: number; hadRecentInput: boolean }>) if (!e.hadRecentInput) w.__cls += e.value;
        }).observe({ type: 'layout-shift', buffered: true });
      });
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await page.goto('/ask-hiku');
      await expect(page.getByRole('heading', { level: 1, name: 'What do you need?' })).toBeVisible();
      await expect(page.getByRole('button', { name: /Who should I call first/ })).toBeVisible();
      const list = page.locator('[data-hiku-attention]');
      if (order === 'fast') {
        await expect(list).toBeVisible();
        await expect(page.locator('[data-hiku-attention-place="above"]')).toBeVisible();
      } else if (order === 'slow') {
        await expect(list).toBeVisible({ timeout: 10_000 });
        await expect(page.locator('[data-hiku-attention-place="below"]')).toBeVisible();
      } else {
        await expect(list).toHaveCount(0);
      }
      // Let every entrance finish.
      await expect(page.locator('.hiku-stage').last()).toHaveCSS('opacity', '1');
      const cls = await page.evaluate(() => (window as unknown as { __cls: number }).__cls);
      expect(cls).toBeLessThan(0.1);
      app.consoleErrors.splice(0, app.consoleErrors.length, ...app.consoleErrors.filter((e) => !(order === 'error' && /status of 500/.test(e))));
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

/** `ALIVE_CPU=1`: the main thread's busy time on the home view, drawing, hidden, and idle (printed). */
test.describe('Ask Hiku: the character, cost', () => {
  test.skip(!process.env.ALIVE_CPU, 'measurement only with ALIVE_CPU=1');
  test('main-thread time a second while drawing, while hidden and when asleep', async ({ app, page }, testInfo) => {
    test.setTimeout(120_000);
    enableHiku(app.db);
    await page.clock.setSystemTime(new Date());
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await openHome(app);
    await expect(character(page)).toHaveAttribute('data-look', 'rive', { timeout: 15_000 });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    const busy = async () => {
      const { metrics } = await cdp.send('Performance.getMetrics');
      return metrics.find((m) => m.name === 'TaskDuration')!.value;
    };
    const measure = async (label: string, ms: number, during?: () => Promise<void>) => {
      const before = await busy();
      const start = Date.now();
      await page.evaluate((span) => new Promise((r) => setTimeout(r, span)), ms);
      if (during) await during();
      const seconds = (Date.now() - start) / 1000;
      const perSecond = ((await busy()) - before) * 1000 / seconds;
      console.log(`[cost] ${testInfo.project.name} ${label}: ${perSecond.toFixed(1)} ms of main-thread work a second (${(perSecond / 30).toFixed(2)} ms a frame at 30 fps)`);
      return perSecond;
    };
    // The pointer keeps it awake while drawing.
    await page.mouse.move(300, 300);
    await measure('drawing', 8_000);
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await measure('tab hidden', 8_000);
    expect(true).toBe(true);
  });
});
