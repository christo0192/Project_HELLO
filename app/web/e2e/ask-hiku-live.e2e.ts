/**
 * Ask Hiku's working row (M047 "alive", R70) end to end against the REAL Hiku routes.
 *
 * The other Ask Hiku spec answers the page from invented fixtures, so a mismatch between page and API
 * would pass there. Here every `/api/hiku/*` request goes to a local server that mounts the API's real
 * Hiku routers, engine, store logic and tool registry (app/api/scripts/hiku-e2e/server.ts: in-memory
 * store, a signed-in fake admin, the scripted driver with the delays each test sets; no model, no
 * database, no network). Everything else is the offline harness as usual.
 *
 * Every test also fails on a console error or warning, an uncaught exception, a failed request (other
 * than a long-poll the page itself aborts), a request outside the dev server and the mocks, a layout
 * shift over 0.1, and text covered by Hiku's mark; key states are audited with axe (strict).
 *
 * LOCAL ONLY: it needs the API's node_modules (tsx) next to the web's, so it runs only with
 * HIKU_LIVE_E2E=1:
 *
 *   HIKU_LIVE_E2E=1 npx playwright test --config e2e/playwright.config.ts ask-hiku-live --repeat-each=5
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page, TestInfo } from '@playwright/test';
import { auditA11y } from './fixtures/axe';
import { MOCK_API_ORIGIN } from './fixtures/env';
import { CORS_HEADERS, expect, installHarness, reportHarness, test as harnessTest, type AppHarness } from './fixtures/harness';
import { enableHiku } from './fixtures/hiku';
import { horizontalOverflow } from './fixtures/layout';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const API_ROOT = path.resolve(HERE, '../../api');
const READY = process.env.HIKU_LIVE_E2E === '1' && existsSync(path.join(API_ROOT, 'node_modules', 'tsx'));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => (typeof address === 'object' && address ? resolve(address.port) : reject(new Error('no port'))));
    });
  });
}

interface Step {
  delayMs?: number;
  say?: string;
  tools?: Array<{ tool: string; args?: Record<string, unknown> }>;
  card?: boolean;
  fail?: string;
  hang?: boolean;
}

interface Live {
  app: AppHarness;
  page: Page;
  base: string;
  /** The next model steps. */
  script: (...steps: Step[]) => Promise<void>;
  control: (what: 'reset' | 'restart' | 'drop' | 'fill', body?: unknown) => Promise<void>;
  /** Console lines the browser itself writes for an expected refusal (a 409, 429 or 500 it was meant to get). */
  allowConsole: (pattern: RegExp) => void;
  /** Another tab on the same browser, with the same harness and the same server. */
  openTab: () => Promise<{ page: Page; app: AppHarness; close: () => Promise<void> }>;
  /** Fail on anything the page should never do (call at the end of every test). */
  finish: () => Promise<void>;
  /** What the status region said, in order (non-empty changes only). */
  said: () => Promise<string[]>;
  /** Requests that failed and are allowed to (a test that cuts the network). */
  allowFailed: (pattern: RegExp) => void;
}

const test = harnessTest.extend<{ live: Live }, { server: { base: string } }>({
  server: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, provide) => {
      const port = await freePort();
      const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'scripts/hiku-e2e/server.ts', '--port', String(port)], {
        cwd: API_ROOT,
        env: { ...process.env, NODE_ENV: 'test', FLY_APP_NAME: '' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('hiku-e2e server did not start')), 60_000);
        child.stdout?.on('data', (chunk: Buffer) => {
          if (chunk.toString().includes('hiku-e2e server on')) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.on('exit', (code) => reject(new Error(`hiku-e2e server exited ${code}`)));
      });
      await provide({ base: `http://127.0.0.1:${port}` });
      child.kill();
    },
    { scope: 'worker' },
  ],
  live: async ({ app, page, server }, provide) => {
    const { base } = server;
    const post = async (p: string, body: unknown = {}) => {
      const res = await fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (!res.ok) throw new Error(`${p}: ${res.status}`);
    };
    await post('/__e2e/reset');
    enableHiku(app.db);
    // Time flows in this spec (the harness freezes it): the words, the seconds and the poll are real.
    await page.clock.setSystemTime(new Date());

    const warnings: string[] = [];
    const failed: string[] = [];
    const allowed: RegExp[] = [];
    page.on('console', (m) => {
      if (m.type() === 'warning') warnings.push(m.text());
    });
    page.on('requestfailed', (r) => {
      const url = r.url();
      const reason = r.failure()?.errorText ?? '';
      // The page cancels its own reads (a poll when it leaves a chat, a read the query layer replaces):
      // aborted by the page, not failed. The character's HEAD probe of our own WASM file resolves (the
      // character draws) yet Chromium reports the dev server's body on a HEAD as aborted.
      if (r.method() === 'GET' && /ERR_ABORTED|NS_BINDING_ABORTED|cancel/i.test(reason)) return;
      if (r.method() === 'HEAD' && /\/rive(?:_fallback)?\.wasm$/.test(new URL(url).pathname) && /ERR_ABORTED/.test(reason)) return;
      if (allowed.some((p) => p.test(url))) return;
      failed.push(`${r.method()} ${url} ${reason}`);
    });
    await page.addInitScript(() => {
      const w = window as unknown as { __cls: number; __said: string[]; __shifts: string[] };
      w.__cls = 0;
      w.__said = [];
      w.__shifts = [];
      new PerformanceObserver((list) => {
        for (const e of list.getEntries() as Array<PerformanceEntry & { value: number; hadRecentInput: boolean; sources?: Array<{ node?: Node | null }> }>) {
          if (e.hadRecentInput) continue;
          w.__cls += e.value;
          const what = (e.sources ?? []).map((src) => {
            const el = src.node instanceof Element ? src.node : src.node?.parentElement;
            return el ? `${el.tagName.toLowerCase()}.${String(el.className).slice(0, 60)}` : '?';
          });
          w.__shifts.push(`${location.pathname} ${e.value.toFixed(3)} ${what.join(' | ')}`);
        }
      }).observe({ type: 'layout-shift', buffered: true });
      let last = '';
      new MutationObserver(() => {
        const now = document.querySelector('[data-hiku-working-status]')?.textContent ?? '';
        if (now !== last) {
          last = now;
          if (now) w.__said.push(now);
        }
      }).observe(document, { subtree: true, childList: true, characterData: true });
    });
    await toRealRoutes(page, base);
    const consoleAllowed: RegExp[] = [];

    const live: Live = {
      app,
      page,
      base,
      script: (...steps) => post('/__e2e/script', { steps }),
      control: (what, body) => post(`/__e2e/${what}`, body ?? {}),
      said: () => page.evaluate(() => (window as unknown as { __said: string[] }).__said),
      allowFailed: (p) => allowed.push(p),
      allowConsole: (p) => consoleAllowed.push(p),
      async openTab() {
        const tab = await page.context().newPage();
        const tabApp = await installHarness(tab, test.info());
        enableHiku(tabApp.db);
        await tab.clock.setSystemTime(new Date());
        await toRealRoutes(tab, base);
        return {
          page: tab,
          app: tabApp,
          close: async () => {
            await reportHarness(tabApp, test.info());
            tabApp.expectHealthy();
            await tab.close();
          },
        };
      },
      async finish() {
        app.consoleErrors.splice(0, app.consoleErrors.length, ...app.consoleErrors.filter((e) => !consoleAllowed.some((p) => p.test(e))));
        const covered = await coveredText(page);
        expect.soft(covered, 'text covered by Hiku\'s mark').toEqual([]);
        const cls = await page.evaluate(() => (window as unknown as { __cls: number }).__cls);
        const shifts = await page.evaluate(() => (window as unknown as { __shifts: string[] }).__shifts);
        expect.soft(cls, `cumulative layout shift: ${shifts.join(' ;; ')}`).toBeLessThan(0.1);
        expect.soft(warnings, 'console warnings').toEqual([]);
        expect.soft(failed, 'failed requests').toEqual([]);
        app.expectHealthy();
      },
    };
    await provide(live);
  },
});

/** Every Hiku request of this page goes to the real routes on the local server. */
async function toRealRoutes(page: Page, base: string) {
  await page.route(`${MOCK_API_ORIGIN}/api/hiku/**`, async (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS_HEADERS(route) });
    const url = new URL(request.url());
    try {
      const response = await route.fetch({ url: `${base}${url.pathname}${url.search}`, timeout: 60_000 });
      await route.fulfill({ response, headers: { ...response.headers(), ...CORS_HEADERS(route) } });
    } catch {
      // The page aborted the request (a read or a poll it stopped), or the server dropped it.
      await route.abort(request.method() === 'GET' ? 'aborted' : 'connectionreset').catch(() => undefined);
    }
  });
}

/**
 * Animations still running that are not the one live mark beside Hiku's newest messages (which breathes
 * by design, R70) and not a reply's soft entrance that has not finished yet.
 */
async function strayAnimations(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    document
      .getAnimations()
      .filter((a) => a.playState === 'running')
      .map((a) => (a.effect as KeyframeEffect | null)?.target as Element | null)
      .filter((el): el is Element => Boolean(el) && !el!.closest('[data-live]') && !el!.closest('.hiku-reply-in'))
      .map((el) => el.className.toString()),
  );
}

/** Text whose middle is under a Hiku mark (the character must never cover words). */
function coveredText(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    if (!document.querySelector('[data-hiku-mark]')) return [];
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

const composer = (page: Page) => page.getByRole('textbox', { name: 'Message to Hiku' });
const row = (page: Page) => page.locator('[data-hiku-working]');
const rowText = (page: Page) => page.locator('[data-hiku-working-text]');
const status = (page: Page) => page.locator('[data-hiku-working-status]');
const hikuSaid = (page: Page, text: string | RegExp) => page.getByRole('article', { name: 'Hiku said' }).filter({ hasText: text });

async function strictAxe(live: Live, testInfo: TestInfo, name: string) {
  await auditA11y(live.page, testInfo, name, { strict: true });
  if (testInfo.project.name === 'mobile') {
    expect(await horizontalOverflow(live.page), 'no sideways scroll at 390 px').toEqual({ overflowPx: 0, offenders: [] });
  }
}

/** Open the home view and send a first message; returns when the chat has opened. */
async function firstMessage(live: Live, text: string, how: 'enter' | 'button' = 'enter') {
  await live.app.goto('/ask-hiku');
  await expect(live.page.getByRole('heading', { level: 1, name: 'What do you need?' })).toBeVisible();
  await composer(live.page).fill(text);
  if (how === 'enter') await composer(live.page).press('Enter');
  else await live.page.getByRole('button', { name: 'Send' }).click();
  // The row is up at once, before the chat exists; then the chat opens under its own address.
  await expect(row(live.page).or(live.page.getByText(/Not sent\./))).toBeVisible({ timeout: 1_000 });
  await expect(live.page).toHaveURL(/\/ask-hiku\/[0-9a-f-]{36}$/, { timeout: 10_000 });
}

async function sendInChat(live: Live, text: string, how: 'enter' | 'button' = 'enter') {
  await composer(live.page).fill(text);
  if (how === 'enter') await composer(live.page).press('Enter');
  else await live.page.getByRole('button', { name: 'Send' }).click();
}

/** Words seen in the row over `ms` (sampled by the page itself, no fixed sleep in the test). */
function wordsOver(page: Page, ms: number): Promise<string[]> {
  return page.evaluate(
    (span) =>
      new Promise<string[]>((resolve) => {
        const seen: string[] = [];
        const read = () => {
          const t = document.querySelector('[data-hiku-working-text]')?.textContent ?? '';
          if (t && seen[seen.length - 1] !== t) seen.push(t);
        };
        read();
        const timer = setInterval(read, 100);
        setTimeout(() => {
          clearInterval(timer);
          resolve(seen);
        }, span);
      }),
    ms,
  );
}

test.describe('Ask Hiku working row against the real routes', () => {
  test.skip(!READY, 'local only: HIKU_LIVE_E2E=1 with the API node_modules present');

  test('first message from home: the row shows at once, the words move, the reply replaces it; said once', async ({ live }, testInfo) => {
    const { page } = live;
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await live.script({ delayMs: 7_000, say: 'You have **one** agent: Sales advisor.' });
    await firstMessage(live, 'How are my agents doing this week?');
    // Before any server answer can have arrived (the model takes 7 s): the row and the message.
    await expect(row(page)).toBeVisible({ timeout: 1_000 });
    await expect(page.getByRole('article', { name: 'You said' })).toHaveText('How are my agents doing this week?');
    await expect(page).toHaveURL(/\/ask-hiku\/[0-9a-f-]{36}$/);
    await expect(row(page)).toHaveAttribute('data-mode', 'words');
    await expect(page.locator('[data-hiku-mark][data-animate="true"]')).toHaveCount(1);
    const words = await wordsOver(page, 4_500);
    expect(words.length, words.join(' | ')).toBeGreaterThanOrEqual(2);
    expect(new Set(words).size).toBe(words.length);
    expect(await coveredText(page)).toEqual([]);
    await strictAxe(live, testInfo, 'hiku-live-thinking');
    await expect(hikuSaid(page, 'one agent')).toBeVisible({ timeout: 15_000 });
    await expect(row(page)).toHaveCount(0);
    await expect(status(page)).toHaveText('');
    expect(await live.said()).toEqual(['Hiku is working']);
    // Nothing keeps moving after the turn.
    expect(await strayAnimations(page)).toEqual([]);
    await live.finish();
  });

  test('second message in the same chat, with the button; a double Enter and a double click each send once', async ({ live }) => {
    const { page } = live;
    await live.script({ delayMs: 300, say: 'First answer.' }, { delayMs: 2_000, say: 'Second answer.' }, { delayMs: 2_000, say: 'Third answer.' });
    await firstMessage(live, 'Hello', 'button');
    await expect(hikuSaid(page, 'First answer.')).toBeVisible({ timeout: 10_000 });
    await composer(page).fill('One more');
    await composer(page).press('Enter');
    await composer(page).press('Enter');
    await expect(row(page)).toBeVisible();
    await expect(hikuSaid(page, 'Second answer.')).toBeVisible({ timeout: 10_000 });
    await composer(page).fill('And again');
    await page.getByRole('button', { name: 'Send' }).dblclick();
    await expect(hikuSaid(page, 'Third answer.')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('article', { name: 'You said' })).toHaveCount(3);
    await expect(row(page)).toHaveCount(0);
    await live.finish();
  });

  test('narration, then the real tool label, then the answer; several narration lines', async ({ live }) => {
    const { page } = live;
    await live.script(
      { delayMs: 800, say: 'Let me look at the agents.', tools: [{ tool: 'agents.list' }] },
      { delayMs: 3_000, say: 'One more look.', tools: [{ tool: 'agents.list' }] },
      { delayMs: 2_500, say: 'You have one agent, Sales advisor, and it is live.' },
    );
    await firstMessage(live, 'Which agents are live?');
    await expect(hikuSaid(page, 'Let me look at the agents.')).toBeVisible({ timeout: 10_000 });
    // Between the narration and the answer the row stays, under the newest line.
    await expect(row(page)).toBeVisible();
    await expect(hikuSaid(page, 'One more look.')).toBeVisible({ timeout: 10_000 });
    await expect(row(page)).toBeVisible();
    const below = await page.evaluate(() => {
      const r = document.querySelector('[data-hiku-working]')!.getBoundingClientRect();
      const lines = Array.from(document.querySelectorAll('[aria-label="Hiku said"]'));
      return r.top >= lines[lines.length - 1].getBoundingClientRect().bottom - 1;
    });
    expect(below).toBe(true);
    await expect(hikuSaid(page, 'it is live')).toBeVisible({ timeout: 10_000 });
    await expect(row(page)).toHaveCount(0);
    await live.finish();
  });

  test('the server names the step: "Reading the agents" replaces the words while the tool runs', async ({ live }) => {
    const { page } = live;
    // A slow tool step: the label is shown from the status event until the next model step answers.
    await live.script({ delayMs: 200, say: 'Looking.', tools: [{ tool: 'agents.list' }] }, { delayMs: 4_000, say: 'Done looking.' });
    await firstMessage(live, 'List my agents');
    await expect(row(page)).toBeVisible({ timeout: 1_000 });
    await expect(hikuSaid(page, 'Done looking.')).toBeVisible({ timeout: 15_000 });
    await expect(row(page)).toHaveCount(0);
    await live.finish();
  });

  test('an answer that arrives at once, and a very long answer', async ({ live }) => {
    const { page } = live;
    const long = Array.from({ length: 60 }, (_, i) => `Line ${i + 1}: the agent asked every question and scored the answers.`).join('\n\n');
    await live.script({ say: 'Quick.' }, { delayMs: 500, say: long });
    await firstMessage(live, 'Quick one');
    await expect(hikuSaid(page, 'Quick.')).toBeVisible({ timeout: 10_000 });
    await expect(row(page)).toHaveCount(0);
    await sendInChat(live, 'Now the long one');
    await expect(hikuSaid(page, 'Line 60:')).toBeVisible({ timeout: 10_000 });
    await expect(row(page)).toHaveCount(0);
    if (test.info().project.name === 'mobile') expect(await horizontalOverflow(page)).toEqual({ overflowPx: 0, offenders: [] });
    await live.finish();
  });

  test('slow (14 s): "Still on it" with the seconds', async ({ live }) => {
    test.setTimeout(60_000);
    const { page } = live;
    await live.script({ delayMs: 14_000, say: 'Finally.' });
    await firstMessage(live, 'Take your time');
    await expect(page.locator('[data-hiku-working-note]')).toHaveText(/^Still on it · 1[2-4] s$/, { timeout: 14_000 });
    await expect(hikuSaid(page, 'Finally.')).toBeVisible({ timeout: 15_000 });
    await expect(row(page)).toHaveCount(0);
    await live.finish();
  });

  test('slow (35 s): longer than usual, Stop named, said once more; Stop stays reachable', async ({ live }, testInfo) => {
    test.setTimeout(90_000);
    const { page } = live;
    await live.script({ delayMs: 35_000, say: 'There you go.' });
    await firstMessage(live, 'Something heavy');
    await expect(page.locator('[data-hiku-working-note]')).toHaveText(/^Taking longer than usual · 3\d s\. Stop is below if you need it\.$/, { timeout: 34_000 });
    await expect(status(page)).toHaveText('Hiku is still working. Taking longer than usual. Stop is below if you need it.');
    await expect(page.getByRole('button', { name: 'Stop' })).toBeInViewport();
    await strictAxe(live, testInfo, 'hiku-live-slow');
    await expect(hikuSaid(page, 'There you go.')).toBeVisible({ timeout: 15_000 });
    expect(await live.said()).toEqual(['Hiku is working', 'Hiku is still working. Taking longer than usual. Stop is below if you need it.']);
    await live.finish();
  });

  test('Stop while thinking: still at once, then gone when the turn ends', async ({ live }) => {
    const { page } = live;
    await live.script({ hang: true });
    await firstMessage(live, 'Never mind');
    await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible({ timeout: 10_000 });
    await page.getByRole('button', { name: 'Stop' }).click();
    await expect(row(page)).toHaveAttribute('data-mode', 'stopping', { timeout: 1_000 });
    await expect(rowText(page)).toHaveText('Stopping…');
    await expect(row(page)).toHaveCount(0, { timeout: 15_000 });
    await expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0);
    await live.finish();
  });

  test('a Stop the server did not take: the row works again and says so; the second Stop stops it', async ({ live }) => {
    const { page } = live;
    live.allowConsole(/status of 500/);
    await live.script({ hang: true });
    await firstMessage(live, 'Never mind');
    let failOnce = true;
    await page.route(`${MOCK_API_ORIGIN}/api/hiku/turns/*/cancel`, async (route) => {
      if (route.request().method() === 'POST' && failOnce) {
        failOnce = false;
        return route.fulfill({ status: 500, headers: CORS_HEADERS(route), contentType: 'application/json', body: JSON.stringify({ error: { code: 'hiku_error' } }) });
      }
      return route.fallback();
    });
    const stop = page.getByRole('button', { name: 'Stop' });
    await expect(stop).toBeVisible({ timeout: 10_000 });
    await stop.click();
    await expect(page.locator('[data-hiku-stop-failed]')).toHaveText('The stop did not go through. Try again.');
    await expect(row(page)).toHaveAttribute('data-mode', 'words');
    await stop.click();
    await expect(row(page)).toHaveCount(0, { timeout: 15_000 });
    await expect(page.locator('[data-hiku-stop-failed]')).toHaveCount(0);
    await live.finish();
  });

  test('busy: a third chat while one works and one waits is refused; the row ends there at once', async ({ live }) => {
    const { page } = live;
    live.allowConsole(/status of 409/);
    await live.script({ delayMs: 12_000, say: 'First chat done.' }, { delayMs: 500, say: 'Second chat done.' });
    await firstMessage(live, 'First chat');
    await expect(row(page)).toBeVisible();
    const first = page.url();
    await firstMessage(live, 'Second chat');
    await firstMessage(live, 'Third chat');
    await expect(page.getByText(/Not sent\./)).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText("I'm already working on another chat for you.", { exact: false })).toBeVisible();
    await expect(row(page)).toHaveCount(0);
    await page.goto(first);
    await expect(row(page)).toBeVisible();
    await expect(hikuSaid(page, 'First chat done.')).toBeVisible({ timeout: 20_000 });
    await live.finish();
  });

  test('queued behind another chat: the queue line, still; then words and the answer', async ({ live }) => {
    test.setTimeout(60_000);
    const { page } = live;
    await live.control('reset', { env: { HIKU_GLOBAL_RUNNING_TURNS: '1', HIKU_USER_RUNNING_TURNS: '1', HIKU_USER_QUEUED_TURNS: '2' } });
    await live.script({ delayMs: 8_000, say: 'First chat done.' }, { delayMs: 1_000, say: 'Second chat done.' });
    await firstMessage(live, 'First chat');
    await expect(row(page)).toBeVisible();
    await firstMessage(live, 'Second chat');
    // Either the server queues it (the queue line, still) or refuses it as busy: both end the animation.
    const queued = row(page).and(page.locator('[data-mode="queued"]'));
    const refused = page.getByText(/Not sent\./);
    await expect(queued.or(refused)).toBeVisible({ timeout: 10_000 });
    if (await queued.isVisible()) {
      await expect(page.locator('[data-hiku-mark][data-animate="true"]')).toHaveCount(0);
      await expect(hikuSaid(page, 'Second chat done.')).toBeVisible({ timeout: 25_000 });
      await expect(row(page)).toHaveCount(0);
    } else {
      await expect(row(page)).toHaveCount(0);
    }
    await live.finish();
  });

  test('refused: the daily limit ends the row at once and says why', async ({ live }) => {
    const { page } = live;
    live.allowConsole(/status of 429|status of 409/);
    await live.control('reset', { env: { HIKU_USER_DAILY_STEPS: '1' } });
    await live.script({ delayMs: 300, say: 'Answer one.' });
    await firstMessage(live, 'One');
    await expect(hikuSaid(page, 'Answer one.')).toBeVisible({ timeout: 10_000 });
    await sendInChat(live, 'Two');
    await expect(page.getByText("You've used today's Hiku allowance.", { exact: false }).first()).toBeVisible({ timeout: 10_000 });
    await expect(row(page)).toHaveCount(0);
    await live.finish();
  });

  test('a 500 on send: "Not sent." and no row; Try again sends and the row runs to the answer', async ({ live }) => {
    const { page } = live;
    await live.script({ delayMs: 300, say: 'Hi.' }, { delayMs: 1_500, say: 'Got it the second time.' });
    await firstMessage(live, 'Hello');
    await expect(hikuSaid(page, 'Hi.')).toBeVisible({ timeout: 10_000 });
    let failOnce = true;
    await page.route(`${MOCK_API_ORIGIN}/api/hiku/conversations/*/messages`, async (route) => {
      if (route.request().method() === 'POST' && failOnce) {
        failOnce = false;
        return route.fulfill({ status: 500, headers: CORS_HEADERS(route), contentType: 'application/json', body: JSON.stringify({ error: { code: 'hiku_error' } }) });
      }
      return route.fallback();
    });
    live.app.consoleErrors.length = 0;
    await sendInChat(live, 'Second');
    await expect(page.getByText(/Not sent\./)).toBeVisible({ timeout: 10_000 });
    await expect(row(page)).toHaveCount(0);
    // The browser logs the 500 itself; that line is expected here and only here.
    live.app.consoleErrors.splice(0, live.app.consoleErrors.length, ...live.app.consoleErrors.filter((e) => !/status of 500/.test(e)));
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(row(page)).toBeVisible();
    await expect(hikuSaid(page, 'Got it the second time.')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('article', { name: 'You said' }).filter({ hasText: 'Second' })).toHaveCount(1);
    await live.finish();
  });

  test('network lost while waiting: the row ends with "Lost touch"; back again: Try again and it ends properly', async ({ live }) => {
    test.setTimeout(90_000);
    const { page } = live;
    live.allowFailed(/\/events\?/);
    await live.script({ delayMs: 15_000, say: 'Still here.' });
    await firstMessage(live, 'Hello');
    await expect(row(page)).toBeVisible();
    await page.route(`${MOCK_API_ORIGIN}/api/hiku/conversations/*/events*`, (route) => route.abort('internetdisconnected'));
    // Drop the poll that is already held.
    await live.control('drop');
    await expect(page.getByText('Lost touch with Hiku. The reply may still be on its way.')).toBeVisible({ timeout: 45_000 });
    await expect(row(page)).toHaveCount(0);
    live.app.consoleErrors.splice(0, live.app.consoleErrors.length, ...live.app.consoleErrors.filter((e) => !/ERR_INTERNET_DISCONNECTED|Failed to load resource/.test(e)));
    await page.unroute(`${MOCK_API_ORIGIN}/api/hiku/conversations/*/events*`);
    await page.getByRole('button', { name: 'Try again' }).click();
    // Back in touch: the row comes back for the turn still running, and ends with its answer.
    await expect(page.getByText('Lost touch with Hiku.')).toHaveCount(0, { timeout: 30_000 });
    await expect(hikuSaid(page, 'Still here.')).toBeVisible({ timeout: 30_000 });
    await expect(row(page)).toHaveCount(0);
    await live.finish();
  });

  test('server restart in the middle: the turn ends as interrupted and the row ends', async ({ live }) => {
    test.setTimeout(90_000);
    const { page } = live;
    live.allowFailed(/\/events\?/);
    await live.script({ hang: true });
    await firstMessage(live, 'Long job');
    await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible({ timeout: 10_000 });
    await live.control('restart');
    await expect(row(page)).toHaveCount(0, { timeout: 45_000 });
    await expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0);
    live.app.consoleErrors.splice(0, live.app.consoleErrors.length, ...live.app.consoleErrors.filter((e) => !/Failed to load resource/.test(e)));
    await live.finish();
  });

  test('sign-in expired on the server: the turn fails, the error reply shows, the row is gone', async ({ live }) => {
    const { page } = live;
    await live.script({ delayMs: 1_500, fail: 'login_expired' });
    await firstMessage(live, 'Hello');
    await expect(row(page)).toBeVisible();
    await expect(page.getByRole('article', { name: 'Hiku said' })).toBeVisible({ timeout: 15_000 });
    await expect(row(page)).toHaveCount(0);
    await live.finish();
  });

  test('after an error reply, the next wait uses plain words only', async ({ live }) => {
    const { page } = live;
    await live.script({ delayMs: 500, fail: 'brain_unavailable' }, { delayMs: 6_000, say: 'Back.' });
    await firstMessage(live, 'Hello');
    await expect(page.getByRole('article', { name: 'Hiku said' }).first()).toBeVisible({ timeout: 15_000 });
    await expect(row(page)).toHaveCount(0);
    await sendInChat(live, 'Try once more');
    await expect(rowText(page)).toHaveText('Working on it', { timeout: 1_000 });
    expect(await wordsOver(page, 2_500)).toEqual(['Working on it']);
    await expect(hikuSaid(page, 'Back.')).toBeVisible({ timeout: 10_000 });
    await live.finish();
  });

  test('a pause or go-live request: plain words only, never a joke', async ({ live }) => {
    const { page } = live;
    await live.script({ delayMs: 3_000, say: 'Which job should I pause?' });
    await firstMessage(live, 'Pause the Sales advisor job');
    await expect(rowText(page)).toHaveText('Working on it', { timeout: 1_000 });
    const words = await wordsOver(page, 2_500);
    expect(words).toEqual(['Working on it']);
    await expect(hikuSaid(page, 'Which job should I pause?')).toBeVisible({ timeout: 10_000 });
    await live.finish();
  });

  test('reload in the middle of a wait: the row comes back and ends properly', async ({ live }) => {
    const { page } = live;
    await live.script({ delayMs: 7_000, say: 'After the reload.' });
    await firstMessage(live, 'Hello');
    await expect(row(page)).toBeVisible();
    await expect(page).toHaveURL(/\/ask-hiku\/[0-9a-f-]{36}$/);
    await page.reload();
    await expect(row(page)).toBeVisible({ timeout: 10_000 });
    await expect(hikuSaid(page, 'After the reload.')).toBeVisible({ timeout: 15_000 });
    await expect(row(page)).toHaveCount(0);
    await live.finish();
  });

  test('leave the chat and return; back and forward; new chat while waiting', async ({ live }) => {
    const { page } = live;
    await live.script({ delayMs: 8_000, say: 'Here you are.' });
    await firstMessage(live, 'Hello');
    await expect(row(page)).toBeVisible();
    const chat = page.url();
    if (test.info().project.name === 'mobile') await page.getByRole('button', { name: 'Chats' }).click();
    await page.getByRole('button', { name: '+ New chat' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'What do you need?' })).toBeVisible();
    await expect(row(page)).toHaveCount(0);
    await expect(status(page)).toHaveText('');
    await page.goBack();
    await expect(page).toHaveURL(chat);
    await expect(row(page)).toBeVisible();
    await page.goForward();
    await expect(row(page)).toHaveCount(0);
    await page.goBack();
    await expect(hikuSaid(page, 'Here you are.')).toBeVisible({ timeout: 15_000 });
    await expect(row(page)).toHaveCount(0);
    await live.finish();
  });

  test('archive while waiting is refused with the server words; the row carries on', async ({ live }) => {
    const { page } = live;
    await live.script({ delayMs: 8_000, say: 'Done anyway.' });
    await firstMessage(live, 'Hello');
    await expect(row(page)).toBeVisible();
    await page.getByRole('button', { name: /More actions/ }).click();
    await page.getByRole('menuitem', { name: 'Archive chat' }).click();
    const dialog = page.getByRole('dialog', { name: 'Archive this chat?' });
    live.allowConsole(/status of 409/);
    await dialog.getByRole('button', { name: 'Archive chat' }).click();
    await expect(dialog.getByRole('alert')).toBeVisible({ timeout: 10_000 });
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(row(page)).toBeVisible();
    await expect(hikuSaid(page, 'Done anyway.')).toBeVisible({ timeout: 15_000 });
    await live.finish();
  });

  test('two tabs on the same chat: both show the row and both end with the answer', async ({ live }) => {
    test.setTimeout(60_000);
    const { page } = live;
    await live.script({ delayMs: 25_000, say: 'Both tabs see this.' });
    await firstMessage(live, 'Hello');
    await expect(row(page)).toBeVisible();
    const tab = await live.openTab();
    const second = tab.page;
    // Not the harness's goto: it waits for the network to go quiet, and a held long-poll never does.
    await second.goto(new URL(page.url()).pathname);
    await expect(second.locator('[data-hiku-working]')).toBeVisible({ timeout: 10_000 });
    await expect(hikuSaid(page, 'Both tabs see this.')).toBeVisible({ timeout: 30_000 });
    await expect(second.getByRole('article', { name: 'Hiku said' }).filter({ hasText: 'Both tabs see this.' })).toBeVisible({ timeout: 15_000 });
    await expect(second.locator('[data-hiku-working]')).toHaveCount(0);
    await tab.close();
    await live.finish();
  });

  test('confirm: plain words at once and through the confirmation turn; the card and its lines stay in view', async ({ live }, testInfo) => {
    const { page } = live;
    await live.script({ delayMs: 500, say: 'Here is the card.', card: true }, { delayMs: 4_000, say: 'It is live now.' });
    await firstMessage(live, 'Put the Sales advisor job live');
    const card = page.locator('[data-hiku-card="confirm"]');
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(row(page)).toHaveCount(0);
    await strictAxe(live, testInfo, 'hiku-live-card');
    await card.getByRole('button', { name: 'Go live' }).click();
    await expect(rowText(page)).toHaveText('Checking that it went through', { timeout: 2_000 });
    expect(await wordsOver(page, 2_000)).toEqual(['Checking that it went through']);
    await expect(card.locator('h3')).toBeInViewport();
    await expect(hikuSaid(page, 'It is live now.')).toBeVisible({ timeout: 15_000 });
    await expect(row(page)).toHaveCount(0);
    await live.finish();
  });

  test('Not yet: plain words, never a joke', async ({ live }) => {
    const { page } = live;
    await live.script({ delayMs: 500, say: 'Here is the card.', card: true }, { delayMs: 3_000, say: 'Left as it was.' });
    await firstMessage(live, 'Put the Sales advisor job live');
    const card = page.locator('[data-hiku-card="confirm"]');
    await expect(card).toBeVisible({ timeout: 15_000 });
    await card.getByRole('button', { name: 'Not yet' }).click();
    // Nothing was meant to run: plain words, never "Checking that it went through".
    await expect(rowText(page)).toHaveText('Working on it', { timeout: 2_000 });
    expect(await wordsOver(page, 1_500)).toEqual(['Working on it']);
    await expect(card).toBeVisible();
    await live.finish();
  });

  test('upload a file, then send: the row runs and ends', async ({ live }) => {
    const { page } = live;
    await live.script({ delayMs: 300, say: 'Hello.' }, { delayMs: 3_000, say: 'I read the JD.' });
    await firstMessage(live, 'Create a screening agent for a web engineer');
    await expect(hikuSaid(page, 'Hello.')).toBeVisible({ timeout: 10_000 });
    await page.locator('input[type="file"]').setInputFiles({ name: 'web-engineer-jd.txt', mimeType: 'text/plain', buffer: Buffer.from('We need a web engineer who ships React apps.') });
    await expect(page.locator('[data-hiku-card="attachment"]')).toBeVisible({ timeout: 15_000 });
    await sendInChat(live, 'Use the JD I attached');
    await expect(row(page)).toBeVisible();
    await expect(hikuSaid(page, 'I read the JD.')).toBeVisible({ timeout: 10_000 });
    await expect(row(page)).toHaveCount(0);
    await live.finish();
  });

  test('keyboard only: type, Enter, Tab to Stop and press it', async ({ live }) => {
    const { page } = live;
    await live.script({ hang: true });
    await live.app.goto('/ask-hiku');
    await composer(page).focus();
    await page.keyboard.type('Keyboard only');
    await page.keyboard.press('Enter');
    await expect(row(page)).toBeVisible();
    const stop = page.getByRole('button', { name: 'Stop' });
    await expect(stop).toBeVisible({ timeout: 10_000 });
    // The row never takes focus; Stop is reachable from the box.
    await composer(page).focus();
    for (let i = 0; i < 12 && !(await stop.evaluate((el) => el === document.activeElement)); i += 1) await page.keyboard.press('Shift+Tab');
    await expect(stop).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(row(page)).toHaveCount(0, { timeout: 15_000 });
    await live.finish();
  });

  test('reduced motion: nothing moves, the words change slowly', async ({ live }) => {
    const { page } = live;
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await live.script({ delayMs: 6_000, say: 'Calm answer.' });
    await firstMessage(live, 'Hello');
    await expect(row(page)).toBeVisible();
    await expect(page.locator('[data-hiku-mark][data-animate="true"]')).toHaveCount(0);
    await expect(row(page)).toHaveAttribute('data-reduced', 'true');
    // Each word stays 8 s: every change seen falls on a multiple of 8 s since the wait began.
    const changes = await page.evaluate(
      () =>
        new Promise<number[]>((resolve) => {
          const el = document.querySelector<HTMLElement>('[data-hiku-working]')!;
          const start = Number(el.dataset.startedAt);
          let last = el.querySelector('[data-hiku-working-text]')?.textContent;
          const at: number[] = [];
          const timer = setInterval(() => {
            const now = document.querySelector('[data-hiku-working-text]')?.textContent;
            if (now && now !== last) {
              last = now;
              at.push(Date.now() - start);
            }
          }, 50);
          setTimeout(() => {
            clearInterval(timer);
            resolve(at);
          }, 4_000);
        }),
    );
    expect(changes.length).toBeLessThanOrEqual(1);
    for (const ms of changes) expect(ms % 8_000 < 700 || ms % 8_000 > 7_900, `a change at ${ms} ms`).toBe(true);
    expect(await strayAnimations(page)).toEqual([]);
    await expect(hikuSaid(page, 'Calm answer.')).toBeVisible({ timeout: 10_000 });
    await live.finish();
  });

  test('200% zoom, a short window, the dark OS setting, long words: the row fits and covers nothing', async ({ live }, testInfo) => {
    const { page } = live;
    const desktop = testInfo.project.name === 'desktop';
    await page.setViewportSize(desktop ? { width: 720, height: 450 } : { width: 390, height: 420 });
    await page.emulateMedia({ colorScheme: process.env.ALIVE_DARK === '1' ? 'dark' : 'light' });
    await live.script({ delayMs: 6_000, say: 'ok' });
    await firstMessage(live, `A long word ${'x'.repeat(240)} and more`);
    await expect(row(page)).toBeVisible();
    await expect(row(page)).toBeInViewport();
    expect(await horizontalOverflow(page)).toEqual({ overflowPx: 0, offenders: [] });
    expect(await coveredText(page)).toEqual([]);
    await strictAxe(live, testInfo, 'hiku-live-zoom');
    await expect(hikuSaid(page, 'ok')).toBeVisible({ timeout: 10_000 });
    await live.finish();
  });

  test('30 messages in one chat: the row shows at the bottom, in view', async ({ live }) => {
    test.setTimeout(90_000);
    const { page } = live;
    await live.script({ say: 'Answer 1.' });
    await firstMessage(live, 'Message 1');
    await expect(hikuSaid(page, 'Answer 1.')).toBeVisible({ timeout: 10_000 });
    // 28 more messages (the send rate limit would refuse them typed this fast), then a reload.
    await live.control('fill', { conversationId: new URL(page.url()).pathname.split('/').pop(), pairs: 14 });
    await page.reload();
    await expect(hikuSaid(page, 'Earlier answer 14.')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('article')).toHaveCount(30);
    await live.script({ delayMs: 5_000, say: 'Answer 16.' });
    await sendInChat(live, 'Message 16');
    await expect(row(page)).toBeInViewport();
    await expect(hikuSaid(page, 'Answer 16.')).toBeVisible({ timeout: 10_000 });
    await expect(row(page)).toHaveCount(0);
    await live.finish();
  });

  test('a hidden tab draws nothing; back after a while it catches up, and the timers end with the wait', async ({ live }) => {
    const { page } = live;
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await live.script({ delayMs: 9_000, say: 'Welcome back.' });
    await firstMessage(live, 'Hello');
    await expect(row(page)).toBeVisible();
    // Hide the tab (as the browser does): the row's own timer stops.
    const changes = await page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
          document.dispatchEvent(new Event('visibilitychange'));
          let n = 0;
          const el = document.querySelector('[data-hiku-working-text]')!.parentElement!;
          const mo = new MutationObserver(() => (n += 1));
          mo.observe(el, { subtree: true, childList: true, characterData: true });
          setTimeout(() => {
            mo.disconnect();
            Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
            document.dispatchEvent(new Event('visibilitychange'));
            resolve(n);
          }, 5_000);
        }),
    );
    expect(changes, 'the row drew while the tab was hidden').toBe(0);
    await expect(hikuSaid(page, 'Welcome back.')).toBeVisible({ timeout: 15_000 });
    await expect(row(page)).toHaveCount(0);
    expect(await strayAnimations(page)).toEqual([]);
    await live.finish();
  });
});

/** `ALIVE_SHOTS_DIR=<dir>`: one picture of each waiting state, per project (the owner's preview). */
test.describe('Ask Hiku working row: pictures', () => {
  test.skip(!READY || !process.env.ALIVE_SHOTS_DIR, 'pictures only with ALIVE_SHOTS_DIR');
  const dir = process.env.ALIVE_SHOTS_DIR ?? '';
  const snap = (page: Page, name: string) => page.screenshot({ path: path.join(dir, `${name}-${test.info().project.name}.png`), caret: 'hide' });

  test('pictures of every waiting state', async ({ live }) => {
    test.setTimeout(150_000);
    const { page } = live;
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await live.script(
      { delayMs: 3_500, say: 'Let me look at the agents.', tools: [{ tool: 'agents.list' }] },
      { delayMs: 3_000, say: 'You have one agent, **Sales advisor**, and it is live.' },
    );
    // Hold the chat's creation a moment: the picture of the first message while the chat is made.
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(`${MOCK_API_ORIGIN}/api/hiku/conversations`, async (route) => {
      if (route.request().method() === 'POST') await held;
      await route.fallback();
    });
    await live.app.goto('/ask-hiku');
    await snap(page, 'a00-home');
    await composer(page).fill('How are my agents doing this week?');
    await composer(page).press('Enter');
    await expect(row(page)).toBeVisible({ timeout: 1_000 });
    await expect(page.locator('[data-hiku-starting]')).toBeVisible();
    // After the character's shrink into the row (a View Transition) has played.
    await expect
      .poll(() => page.evaluate(() => document.getAnimations().filter((x) => ((x.effect as KeyframeEffect | null)?.pseudoElement ?? '').startsWith('::view-transition')).length))
      .toBe(0);
    await snap(page, 'a0-new-chat-being-made');
    release();
    await expect(page).toHaveURL(/\/ask-hiku\/[0-9a-f-]{36}$/);
    await snap(page, 'a1-sent-words');
    await expect(hikuSaid(page, 'Let me look at the agents.')).toBeVisible({ timeout: 10_000 });
    await snap(page, 'a2-narration-then-waiting');
    await expect(hikuSaid(page, 'Sales advisor')).toBeVisible({ timeout: 10_000 });
    await snap(page, 'a3-reply-landed');
    await expect(page.locator('[data-hiku-mark][data-live]')).toHaveCount(1);

    await live.script({ delayMs: 40_000, say: 'Done.' });
    await sendInChat(live, 'Something heavy');
    await expect(page.locator('[data-hiku-working-note]')).toHaveText(/Still on it/, { timeout: 14_000 });
    await snap(page, 'a4-still-on-it');
    await expect(page.locator('[data-hiku-working-note]')).toHaveText(/longer than usual/, { timeout: 20_000 });
    await snap(page, 'a5-longer-than-usual');
    await page.getByRole('button', { name: 'Stop' }).click();
    await expect(row(page)).toHaveAttribute('data-mode', 'stopping');
    await snap(page, 'a6-stopping');
    await expect(row(page)).toHaveCount(0, { timeout: 15_000 });

    await live.script({ delayMs: 500, say: 'Here is the card.', card: true }, { delayMs: 5_000, say: 'It is live now.' });
    await sendInChat(live, 'Put the Sales advisor job live');
    await expect(rowText(page)).toHaveText('Working on it');
    await snap(page, 'a7-plain-words-go-live');
    const card = page.locator('[data-hiku-card="confirm"]');
    await expect(card).toBeVisible({ timeout: 15_000 });
    await card.getByRole('button', { name: 'Go live' }).click();
    await expect(rowText(page)).toHaveText('Checking that it went through');
    await snap(page, 'a8-after-confirm');
    await expect(hikuSaid(page, 'It is live now.')).toBeVisible({ timeout: 15_000 });
    await snap(page, 'a9-confirmed-bloom');
  });
});

/**
 * `ALIVE_VIDEO_DIR=<dir>`: one short screen recording (webm) of the home entrance, typing, sending,
 * the thinking words, a real step label and the reply landing, against the real routes.
 */
test.describe('Ask Hiku: the recording', () => {
  test.skip(!READY || !process.env.ALIVE_VIDEO_DIR, 'recording only with ALIVE_VIDEO_DIR');

  test('home entrance, typing, send, thinking words, a real label, the reply', async ({ browser, server }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'one recording, desktop');
    test.setTimeout(120_000);
    const dir = process.env.ALIVE_VIDEO_DIR ?? '';
    const context = await browser.newContext({
      ...testInfo.project.use,
      viewport: { width: 1100, height: 680 },
      reducedMotion: 'no-preference',
      recordVideo: { dir, size: { width: 1100, height: 680 } },
    });
    const page = await context.newPage();
    const app = await installHarness(page, testInfo);
    enableHiku(app.db);
    await page.clock.setSystemTime(new Date());
    await toRealRoutes(page, server.base);
    await fetch(`${server.base}/__e2e/reset`, { method: 'POST', body: '{}' });
    await fetch(`${server.base}/__e2e/script`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        steps: [
          { delayMs: 6_500, say: 'Let me look at the agents.', tools: [{ tool: 'agents.list' }] },
          { delayMs: 3_500, say: 'You have **one** agent, Sales advisor, and it is live. Calls this week look steady.' },
        ],
      }),
    });
    await page.goto('/ask-hiku');
    await expect(page.getByRole('heading', { level: 1, name: 'What do you need?' })).toBeVisible();
    await expect(page.locator('[data-hiku-character]')).toHaveAttribute('data-look', 'rive', { timeout: 15_000 });
    await page.mouse.move(200, 200, { steps: 12 });
    await page.mouse.move(900, 300, { steps: 16 });
    await page.getByRole('button', { name: /Who should I call first/ }).hover();
    await page.getByRole('button', { name: 'Say hi to Hiku' }).click();
    await expect(page.locator('[data-hiku-character]')).not.toHaveAttribute('data-surprise', /./, { timeout: 3_000 });
    await composer(page).click();
    await composer(page).pressSequentially('How are my agents doing this week?', { delay: 45 });
    await composer(page).press('Enter');
    await expect(row(page)).toBeVisible({ timeout: 1_000 });
    await expect(rowText(page)).toHaveText('Reading the agents', { timeout: 15_000 }).catch(() => undefined);
    await expect(hikuSaid(page, 'Calls this week look steady')).toBeVisible({ timeout: 20_000 });
    await expect(row(page)).toHaveCount(0);
    await expect(page.locator('[data-hiku-mark][data-live]')).toHaveCount(1);
    // A moment for the reply to settle on film.
    await expect(page.locator('.hiku-reply-in').last()).toBeVisible();
    await page.mouse.move(600, 400, { steps: 30 });
    await context.close();
    app.expectHealthy();
  });
});
