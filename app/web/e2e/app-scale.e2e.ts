/**
 * The app drawn at 80% (owner, 2026-12-10): at 1024px and wider every staff page looks as it does at 80%
 * browser zoom, and below that nothing changes. What jsdom cannot see is pinned here: the drawn sizes, the
 * window-high sidebar, overlays that still cover the window, pop-ups that open at their triggers, charts
 * that answer the pointer where it is, and focus that stays 2px on screen.
 */
import type { Locator, Page } from '@playwright/test';
import { openRoute } from './fixtures/flows';
import { expect, test } from './fixtures/harness';
import { ROUTES } from './fixtures/routes';

const routeNamed = (name: string) => {
  const route = ROUTES.find((candidate) => candidate.name === name);
  if (!route) throw new Error(`no route called ${name}`);
  return route;
};

/** How large `subject` is drawn against its own CSS pixels (its computed height is unrounded, unlike `offsetHeight`). */
const drawnScale = (subject: Locator): Promise<number> =>
  subject.evaluate((el) => {
    const own = Number.parseFloat(getComputedStyle(el).height);
    return own ? el.getBoundingClientRect().height / own : 1;
  });

const windowSize = (page: Page) =>
  page.evaluate(() => ({ width: document.documentElement.clientWidth, height: window.innerHeight }));

const STAFF_ROUTES = [
  'dashboard',
  'impact',
  'candidates',
  'candidate-detail',
  'r1-interviews',
  'r1-meet-bookings',
  'r1-review-recording',
  'roles',
  'phone-calendar',
  'session-v2',
  'screening-console',
  'mission-control',
  'admin-r1-settings',
  'ashby-mission-control',
];

/** The 80% look is for screens 1024px and wider: the phone project has nothing to scale. */
const wideOnly = () =>
  test.beforeEach(({}, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'the 80% look is for screens 1024px and wider');
  });

test.describe('every staff page, drawn at 80%', () => {
  wideOnly();
  for (const viewport of [{ width: 1440, height: 900 }, { width: 1366, height: 768 }]) {
    test(`at ${viewport.width}x${viewport.height} the shell is drawn at 0.8, fills the window and never scrolls sideways`, async ({ app, page }) => {
      test.setTimeout(180_000);
      await page.setViewportSize(viewport);
      for (const name of STAFF_ROUTES) {
        await openRoute(app, routeNamed(name));
        const sidebar = page.locator('#app-sidebar');
        expect(await drawnScale(sidebar), name).toBeCloseTo(0.8, 2);
        const box = (await sidebar.boundingBox())!;
        // 212 CSS pixels (sidebar B), drawn at 0.8.
        expect(box.width, name).toBeCloseTo(212 * 0.8, 0);
        expect(box.y, name).toBeCloseTo(0, 0);
        expect(box.height, `${name}: the sidebar is the window's height`).toBeCloseTo((await windowSize(page)).height, 0);
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect(overflow, name).toBeLessThanOrEqual(0);
      }
    });
  }

  test('the Ashby review, outside the app frame, is drawn at 0.8 too and never scrolls sideways', async ({ app, page }) => {
    await openRoute(app, routeNamed('ashby-scoped-review'));
    expect(await drawnScale(page.getByRole('main'))).toBeCloseTo(0.8, 2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  });

  test('the sidebar stays where it is while the page scrolls', async ({ app, page }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await openRoute(app, routeNamed('candidate-detail'));
    const scrolled = await page.evaluate(() => {
      window.scrollTo(0, document.documentElement.scrollHeight);
      return window.scrollY;
    });
    expect(scrolled, 'the page is long enough to scroll').toBeGreaterThan(100);
    const box = (await page.locator('#app-sidebar').boundingBox())!;
    expect(box.y).toBeCloseTo(0, 0);
    expect(box.y + box.height).toBeCloseTo(768, 0);
  });
});

test.describe('pop-ups at the page scale', () => {
  wideOnly();
  test('a dialog covers the whole window and sits a tenth of the window down', async ({ app, page }) => {
    await app.goto('/ashby-mission-control');
    await page.getByRole('button', { name: 'Add mapping', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Add job mapping' });
    await expect(dialog).toBeVisible();
    expect(await drawnScale(dialog)).toBeCloseTo(0.8, 2);
    const overlay = await dialog.evaluate((el) => {
      let at: HTMLElement | null = el as HTMLElement;
      while (at && getComputedStyle(at).position !== 'fixed') at = at.parentElement;
      const box = at!.getBoundingClientRect();
      return { x: box.x, y: box.y, width: box.width, height: box.height };
    });
    const size = await windowSize(page);
    expect(overlay.x).toBeCloseTo(0, 0);
    expect(overlay.y).toBeCloseTo(0, 0);
    expect(overlay.width).toBeGreaterThanOrEqual(size.width - 1);
    expect(overlay.height).toBeGreaterThanOrEqual(size.height - 1);
    // `sm:pt-[10vh]` means the window's height, not 80% of it.
    expect(Math.abs((await dialog.boundingBox())!.y - size.height * 0.1)).toBeLessThanOrEqual(1);
  });

  test('the job picker opens attached under its trigger, at the page scale', async ({ app, page }) => {
    await openRoute(app, routeNamed('candidates'));
    const trigger = page.getByRole('button', { name: /^Filter by Ashby job/ });
    const at = (await trigger.boundingBox())!;
    await trigger.click();
    const list = page.getByRole('listbox').first();
    await expect(list).toBeVisible();
    // The floating panel the list sits in (its search box comes first).
    const panel = list.locator('xpath=ancestor::*[contains(@class, "top-full")][1]');
    const box = (await panel.boundingBox())!;
    expect(Math.abs(box.x - at.x)).toBeLessThanOrEqual(1);
    // The list shares its trigger's bottom edge (`-mt-px`).
    expect(Math.abs(box.y - (at.y + at.height))).toBeLessThanOrEqual(2);
    expect(await drawnScale(list)).toBeCloseTo(0.8, 2);
  });

  test('a row menu opens 6px from its trigger, lined up with its end, at the page scale', async ({ app, page }) => {
    const job = app.db.ashby.jobs.find((j) => j.status === 'Open' && !app.db.ashby.mappings.some((m) => m.externalJobId === j.id))!;
    app.db.ashby.mappings.push({ id: 'e2e-scale-1', externalJobId: job.id, status: 'enabled', statusReason: null, deliveryMode: 'manual',
      hasAiStage: false, hasTaStage: false, label: job.title, roleId: null, kind: 'r1_interview', updatedAt: '2026-12-01T00:00:00.000Z' } as never);
    await app.goto('/ashby-mission-control');
    await page.getByRole('button', { name: 'AI Screening · Lexy' }).click();
    const row = page.getByRole('list', { name: 'AI screening jobs' }).getByRole('listitem').first();
    const trigger = row.getByRole('button', { name: /^More actions for / });
    await trigger.scrollIntoViewIfNeeded();
    await trigger.click();
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();
    // Both measured with the menu open, so a row that moved while it opened is measured where it now is.
    const at = (await trigger.boundingBox())!;
    const box = (await menu.boundingBox())!;
    // Below the trigger, or above it when the window has no room below (it flips): 6 screen pixels either way.
    const gap = (await menu.getAttribute('data-side')) === 'top' ? at.y - (box.y + box.height) : box.y - (at.y + at.height);
    expect(Math.abs(gap - 6)).toBeLessThanOrEqual(1);
    expect(Math.abs(box.x + box.width - (at.x + at.width))).toBeLessThanOrEqual(1);
    expect(await drawnScale(menu)).toBeCloseTo(0.8, 2);
  });
});

test.describe('a pop-up opened by a human press', () => {
  wideOnly();
  // The press shrink is switched off under reduced motion (`motion-reduce:active:scale-100`), which this
  // suite sets by default: a reader with motion on is who meets it.
  test.use({ reducedMotion: 'no-preference' });
  // A person holds the button for a moment, and for those 120ms it is drawn at 0.97 (`active:scale-[0.97]`).
  // Playwright's click has no hold, so this presses the way a hand does.
  test('a row menu opened with a held press still opens at its trigger', async ({ app, page }) => {
    const job = app.db.ashby.jobs.find((j) => j.status === 'Open' && !app.db.ashby.mappings.some((m) => m.externalJobId === j.id))!;
    app.db.ashby.mappings.push({ id: 'e2e-scale-2', externalJobId: job.id, status: 'enabled', statusReason: null, deliveryMode: 'manual',
      hasAiStage: false, hasTaStage: false, label: job.title, roleId: null, kind: 'r1_interview', updatedAt: '2026-12-01T00:00:00.000Z' } as never);
    await app.goto('/ashby-mission-control');
    await page.getByRole('button', { name: 'AI Screening · Lexy' }).click();
    const row = page.getByRole('list', { name: 'AI screening jobs' }).getByRole('listitem').first();
    const trigger = row.getByRole('button', { name: /^More actions for / });
    await trigger.scrollIntoViewIfNeeded();
    const at = (await trigger.boundingBox())!;
    await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(100);
    await page.mouse.up();
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();
    await page.waitForTimeout(250);
    const rest = (await trigger.boundingBox())!;
    const box = (await menu.boundingBox())!;
    const gap = (await menu.getAttribute('data-side')) === 'top' ? rest.y - (box.y + box.height) : box.y - (rest.y + rest.height);
    // Placed from the trigger's box while it is pressed (0.97 about its centre), so a pixel of give; the
    // old factor read the press as the page's scale and put the menu 6 to 40 pixels off.
    expect(Math.abs(gap - 6), 'the gap to the trigger').toBeLessThanOrEqual(2);
    expect(Math.abs(box.x + box.width - (rest.x + rest.width)), 'lined up with its end').toBeLessThanOrEqual(2);
    expect(box.x + box.width, 'inside the window').toBeLessThanOrEqual((await page.evaluate(() => document.documentElement.clientWidth)) + 0.5);
  });
});

test.describe('charts answer the pointer where it is', () => {
  wideOnly();
  // ECharts maps the pointer into the chart with the canvas's own CSS pixels. Under the shell's zoom a
  // wrong mapping would name a day to the left of the pointer, and the last days could never be reached.
  test('on the Dashboard a sweep across the intake chart names every day in order, and the bubble stays at the pointer', async ({ app, page }) => {
    await openRoute(app, routeNamed('dashboard'));
    const table = page.getByRole('table', { name: 'Candidates added per day data' });
    const figure = page.locator('figure').filter({ has: table });
    const days = (await table.getByRole('row').evaluateAll((rows) =>
      rows.slice(1).map((row) => (row.querySelector('th, td')?.textContent ?? '').trim()),
    ));
    expect(days.length).toBeGreaterThan(5);

    const canvas = figure.locator('canvas').first();
    await canvas.scrollIntoViewIfNeeded();
    const box = (await canvas.boundingBox())!;
    const y = box.y + box.height * 0.5;
    const bubble = () =>
      figure.evaluate((el) => {
        const tip = [...el.querySelectorAll<HTMLElement>('div')].find((d) => /z-index: 9999999/.test(d.getAttribute('style') ?? ''));
        if (!tip || getComputedStyle(tip).display === 'none' || getComputedStyle(tip).visibility === 'hidden') return null;
        return (tip.textContent ?? '').trim();
      });

    const seen: string[] = [];
    for (let x = box.x + 1; x < box.x + box.width - 1; x += 2) {
      await page.mouse.move(x, y);
      const text = await bubble();
      const day = text === null ? undefined : days.find((d) => text.startsWith(d));
      if (day !== undefined && seen[seen.length - 1] !== day) seen.push(day);
    }
    expect(seen, 'every day, left to right, each once').toEqual(days);

    // At rest the bubble sits by the pointer (or flips to its other side at an edge).
    for (const fraction of [0.3, 0.9]) {
      const x = box.x + box.width * fraction;
      await page.mouse.move(x, y);
      const tooltip = figure.locator('div[style*="z-index: 9999999"]');
      await expect(tooltip).toBeVisible();
      await expect.poll(async () => {
        const tip = (await tooltip.boundingBox())!;
        const gapX = Math.max(tip.x - x, x - (tip.x + tip.width), 0);
        const gapY = Math.max(tip.y - y, y - (tip.y + tip.height), 0);
        return Math.hypot(gapX, gapY);
      }, { message: `the bubble beside the pointer at ${fraction}` }).toBeLessThan(40);
    }
  });
});

test.describe('focus stays 2px on screen', () => {
  wideOnly();
  test('a button ring on the Dashboard is 2px as drawn', async ({ app, page }) => {
    await openRoute(app, routeNamed('dashboard'));
    const button = page.getByRole('button', { name: 'Refresh' });
    await button.focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(button).toBeFocused();
    const ring = await button.evaluate((el) => {
      const scale = el.getBoundingClientRect().height / (el as HTMLElement).offsetHeight;
      const spreads = [...getComputedStyle(el).boxShadow.matchAll(/([\d.]+)px(?:,|$)/g)].map((m) => Number(m[1])).filter((s) => s > 0);
      return (spreads.length > 1 ? Math.max(...spreads) - Math.min(...spreads) : Math.max(...spreads)) * scale;
    });
    expect(ring).toBeGreaterThanOrEqual(2 - 0.01);
  });
});

test.describe('the list keyboard cue stays 2px on screen', () => {
  wideOnly();
  // In a list, focus stays in the search field: the option the arrows are on is marked by an inset ring,
  // the only cue there is.
  test('arrowing through the job picker marks the option with a 2px ring as drawn', async ({ app, page }) => {
    await openRoute(app, routeNamed('candidates'));
    await page.getByRole('button', { name: /^Filter by Ashby job/ }).click();
    const list = page.getByRole('listbox').first();
    await expect(list).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    const option = list.locator('[role="option"][data-active="true"]');
    await expect(option).toHaveCount(1);
    const ring = await option.evaluate((el) => {
      const style = getComputedStyle(el);
      const scale = el.getBoundingClientRect().height / Number.parseFloat(style.height);
      // Each shadow is "colour x y blur spread [inset]": its fourth length is the spread.
      const shadows = style.boxShadow.replace(/rgba?\([^)]*\)/g, '').split(',');
      const spreads = shadows.map((shadow) => Number.parseFloat((shadow.match(/-?[\d.]+px/g) ?? [])[3] ?? '0'));
      return { widest: Math.max(...spreads) * scale, inset: /inset/.test(style.boxShadow) };
    });
    expect(ring.inset).toBe(true);
    expect(ring.widest, 'the ring, on screen').toBeGreaterThanOrEqual(2 - 0.01);
  });
});

test.describe('where nothing is scaled', () => {
  test('a public page is not scaled', async ({ app, page }) => {
    await app.goto('/status');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    expect(await drawnScale(page.getByRole('heading', { level: 1 }))).toBeCloseTo(1, 2);
  });

  test('below 1024px nothing is scaled', async ({ app, page }) => {
    await page.setViewportSize({ width: 1000, height: 800 });
    await openRoute(app, routeNamed('dashboard'));
    expect(await drawnScale(page.getByRole('heading', { level: 1 }))).toBeCloseTo(1, 2);
  });
});
