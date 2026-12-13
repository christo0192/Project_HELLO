/**
 * Sidebar B "Pill" (the owner's pick, 2026-12-10): the current page is a fully rounded pill with
 * paper text and icon, hover is a faint tint pill, at every width. Since theme Option B (the owner's
 * pick, 2026-12-13) the pill is the terracotta accent with white words, 3.12:1, his recorded exception
 * ("white text, as pictured"). What only a browser shows is pinned here: the pill's shape and colours,
 * the contrast, the ink focus ring on the pill and beside it, and that under 1024px the drawer keeps
 * its sizes.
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

const nav = (page: Page) => page.getByRole('navigation', { name: 'Main navigation' });

type Rgb = [number, number, number];
const rgb = (value: string): Rgb => {
  const hit = /rgba?\((\d+), (\d+), (\d+)/.exec(value);
  if (!hit) throw new Error(`not an rgb colour: ${value}`);
  return [Number(hit[1]), Number(hit[2]), Number(hit[3])];
};
const luminance = ([r, g, b]: Rgb) => {
  const c = [r, g, b].map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const contrast = (a: string, b: string) => {
  const [x, y] = [luminance(rgb(a)), luminance(rgb(b))];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
const token = (page: Page, name: string) =>
  page.evaluate((t) => {
    const probe = document.createElement('span');
    probe.style.color = `var(${t})`;
    document.body.append(probe);
    const colour = getComputedStyle(probe).color;
    probe.remove();
    return colour;
  }, name);

/** White on the accent fill: the owner's exception of 2026-12-13, 3.12:1, and nothing lower. */
const ACCENT_TEXT_FLOOR = 3;

test.describe('the current page is an accent pill', () => {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    test(`at ${viewport.width} wide: fully rounded, the accent with paper words and icon, every other row flat`, async ({ app, page }, testInfo) => {
      test.skip(viewport.width >= 1024 && testInfo.project.name !== 'desktop', 'the wide sidebar is a desktop check');
      await page.setViewportSize(viewport);
      await openRoute(app, routeNamed('candidates'));
      if (viewport.width < 1024) await page.getByRole('button', { name: 'Open navigation menu' }).click();
      const current = nav(page).locator('[aria-current="page"]');
      await expect(current).toHaveCount(1);
      await expect(current).toHaveAccessibleName('Candidates');
      const look = await current.evaluate((el) => {
        const style = getComputedStyle(el);
        const icon = getComputedStyle(el.querySelector('span[aria-hidden="true"]')!);
        const box = el.getBoundingClientRect();
        return {
          fill: style.backgroundColor,
          words: style.color,
          icon: icon.color,
          radius: Number.parseFloat(style.borderTopLeftRadius),
          height: Number.parseFloat(style.height),
          drawnHeight: box.height,
        };
      });
      const [accent, paper] = [await token(page, '--info'), await token(page, '--paper')];
      expect(look.fill).toBe(accent);
      expect(look.words).toBe(paper);
      expect(look.icon).toBe(paper);
      // Fully rounded: the corner is at least half the row's height.
      expect(look.radius).toBeGreaterThanOrEqual(look.height / 2);
      expect(contrast(look.words, look.fill)).toBeGreaterThanOrEqual(ACCENT_TEXT_FLOOR);
      // Sidebar B rows are 30px at 1024px and wider; the drawer keeps today's 32px.
      expect(look.height).toBe(viewport.width >= 1024 ? 30 : 32);

      const other = nav(page).getByRole('link', { name: 'Dashboard' });
      const plain = await other.evaluate((el) => ({ fill: getComputedStyle(el).backgroundColor, words: getComputedStyle(el).color }));
      expect(plain.fill).toBe('rgba(0, 0, 0, 0)');
      const desk = await token(page, '--desk');
      expect(contrast(plain.words, desk)).toBeGreaterThanOrEqual(4.5);
    });
  }

});

/** Each box-shadow as drawn: colour, spread in screen pixels, inset or not. */
const shadows = (link: Locator) =>
  link.evaluate((el) => {
    const style = getComputedStyle(el);
    const scale = el.getBoundingClientRect().height / Number.parseFloat(style.height);
    const colours = [...style.boxShadow.matchAll(/rgba?\([^)]*\)/g)].map((m) => m[0]);
    const rest = style.boxShadow.replace(/rgba?\([^)]*\)/g, '').split(',');
    return rest
      .map((part, i) => ({
        colour: colours[i],
        spread: Number.parseFloat((part.match(/-?[\d.]+px/g) ?? [])[3] ?? '0') * scale,
        inset: /inset/.test(part),
      }))
      .filter((shadow) => shadow.spread > 0);
  });

/** An rgba() over an opaque rgb(), as the eye gets it. */
const over = (top: string, under: string): string => {
  const t = /rgba?\((\d+), (\d+), (\d+)(?:, ([\d.]+))?\)/.exec(top)!;
  const u = rgb(under);
  const a = t[4] === undefined ? 1 : Number(t[4]);
  const mix = [1, 2, 3].map((i, k) => Math.round(Number(t[i]) * a + u[k] * (1 - a)));
  return `rgb(${mix[0]}, ${mix[1]}, ${mix[2]})`;
};

/** The sidebar at 1440 on the desktop project, the open drawer at 390 on the phone project. */
const openNav = async (app: Parameters<typeof openRoute>[0], page: Page, route: string, phone: boolean) => {
  await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1440, height: 900 });
  await openRoute(app, routeNamed(route));
  if (phone) await page.getByRole('button', { name: 'Open navigation menu' }).click();
};

const focusByKeyboard = async (page: Page, link: Locator) => {
  await link.focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(link).toBeFocused();
};

test.describe('hover', () => {
  test('a plain row hovered is a faint tint pill, and its words keep 4.5:1 on the tint as drawn', async ({ app, page }, testInfo) => {
    const phone = testInfo.project.name !== 'desktop';
    await openNav(app, page, 'dashboard', phone);
    const other = nav(page).getByRole('link', { name: 'Candidates' });
    await other.hover();
    await expect.poll(() => other.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)');
    const hovered = await other.evaluate((el) => ({ fill: getComputedStyle(el).backgroundColor, words: getComputedStyle(el).color }));
    expect(hovered.words).toBe(await token(page, '--ink'));
    // The tint is ink at 6% over the desk: measured against that blend, not against the plain desk.
    const drawnFill = over(hovered.fill, await token(page, '--desk'));
    expect(drawnFill).not.toBe(await token(page, '--desk'));
    expect(contrast(hovered.words, drawnFill)).toBeGreaterThanOrEqual(4.5);
  });

  test('the current pill hovered stays the accent with paper words', async ({ app, page }, testInfo) => {
    const phone = testInfo.project.name !== 'desktop';
    await openNav(app, page, 'dashboard', phone);
    const current = nav(page).locator('[aria-current="page"]');
    await current.hover();
    const look = await current.evaluate((el) => ({ fill: getComputedStyle(el).backgroundColor, words: getComputedStyle(el).color }));
    expect(look.fill).toBe(await token(page, '--info'));
    expect(look.words).toBe(await token(page, '--paper'));
  });
});

test.describe('keyboard focus on the pill and beside it', () => {
  test('on the current page: an ink ring outside the pill, set off by a 2px desk gap as drawn', async ({ app, page }, testInfo) => {
    const phone = testInfo.project.name !== 'desktop';
    await openNav(app, page, 'dashboard', phone);
    const link = nav(page).getByRole('link', { name: 'Dashboard' });
    await focusByKeyboard(page, link);
    const drawn = await shadows(link);
    const [ink, desk] = [await token(page, '--ink'), await token(page, '--desk')];
    expect(drawn.every((shadow) => !shadow.inset), JSON.stringify(drawn)).toBe(true);
    const gap = drawn.find((shadow) => shadow.colour === desk)!;
    const ring = drawn.find((shadow) => shadow.colour === ink)!;
    expect(gap.spread, 'the desk gap, on screen').toBeGreaterThanOrEqual(2 - 0.01);
    expect(ring.spread - gap.spread, 'the ring, on screen').toBeGreaterThanOrEqual(2 - 0.01);
    expect(contrast(ink, desk)).toBeGreaterThanOrEqual(3);
  });

  test('on a plain row: an ink ring inside the row, so it never lands on the pill', async ({ app, page }, testInfo) => {
    const phone = testInfo.project.name !== 'desktop';
    await openNav(app, page, 'dashboard', phone);
    const link = nav(page).getByRole('link', { name: 'Candidates' });
    await focusByKeyboard(page, link);
    const drawn = await shadows(link);
    expect(drawn.length, JSON.stringify(drawn)).toBe(1);
    expect(drawn[0].inset).toBe(true);
    expect(drawn[0].colour).toBe(await token(page, '--ink'));
    expect(drawn[0].spread, 'the ring, on screen').toBeGreaterThanOrEqual(2 - 0.01);
    // It clears the icon and the words: they start more than the ring's width inside the row.
    const room = await link.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const icon = el.querySelector('span[aria-hidden="true"]')!.getBoundingClientRect();
      const words = el.querySelector('span.truncate')!.getBoundingClientRect();
      return { left: icon.left - box.left, top: Math.min(icon.top, words.top) - box.top, bottom: box.bottom - Math.max(icon.bottom, words.bottom) };
    });
    for (const [side, value] of Object.entries(room)) expect(value, side).toBeGreaterThan(drawn[0].spread);
  });

  // The rows either side of the pill are 2px from it: an outer ring with its offset would cover that gap and
  // put its whole width on the pill. Inset, it stays in the neighbour's own box.
  for (const side of ['above', 'below'] as const) {
    test(`the row ${side} the current page draws its ring inside itself, clear of the pill`, async ({ app, page }, testInfo) => {
      const phone = testInfo.project.name !== 'desktop';
      await openNav(app, page, 'candidates', phone);
      const links = nav(page).getByRole('link');
      const names = await links.evaluateAll((all) => all.map((el) => (el.textContent ?? '').trim()));
      const at = names.indexOf('Candidates');
      const neighbour = links.nth(side === 'above' ? at - 1 : at + 1);
      await focusByKeyboard(page, neighbour);
      const drawn = await shadows(neighbour);
      expect(drawn.length, JSON.stringify(drawn)).toBe(1);
      expect(drawn[0].inset).toBe(true);
      const pill = (await links.nth(at).boundingBox())!;
      const row = (await neighbour.boundingBox())!;
      // Neither box reaches the other, and nothing of the ring is drawn outside the row.
      expect(side === 'above' ? pill.y - (row.y + row.height) : row.y - (pill.y + pill.height)).toBeGreaterThan(0);
    });
  }
});
