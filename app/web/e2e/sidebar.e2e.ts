/**
 * Sidebar B "Pill" (the owner's pick, 2026-12-10): the current page is a fully rounded ink pill with
 * paper text and icon, hover is a faint tint pill, at every width. What only a browser shows is pinned
 * here: the pill's shape and colours, the contrast, the focus ring on the pill and beside it, and that
 * under 1024px the drawer keeps its sizes.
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

/** The ring as drawn: the widest box-shadow spread less the offset under it, in screen pixels. */
const drawnRing = (link: Locator) =>
  link.evaluate((el) => {
    const style = getComputedStyle(el);
    const scale = el.getBoundingClientRect().height / Number.parseFloat(style.height);
    const spreads = [...style.boxShadow.matchAll(/([\d.]+)px(?:,|$)/g)].map((m) => Number(m[1])).filter((s) => s > 0);
    const ring = spreads.length > 1 ? Math.max(...spreads) - Math.min(...spreads) : Math.max(0, ...spreads);
    const offset = spreads.length > 1 ? Math.min(...spreads) : 0;
    return { ring: ring * scale, offset: offset * scale };
  });

test.describe('the current page is an ink pill', () => {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    test(`at ${viewport.width} wide: fully rounded, ink with paper words and icon, every other row flat`, async ({ app, page }, testInfo) => {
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
      const [ink, paper] = [await token(page, '--ink'), await token(page, '--paper')];
      expect(look.fill).toBe(ink);
      expect(look.words).toBe(paper);
      expect(look.icon).toBe(paper);
      // Fully rounded: the corner is at least half the row's height.
      expect(look.radius).toBeGreaterThanOrEqual(look.height / 2);
      expect(contrast(look.words, look.fill)).toBeGreaterThanOrEqual(4.5);
      // Sidebar B rows are 30px at 1024px and wider; the drawer keeps today's 32px.
      expect(look.height).toBe(viewport.width >= 1024 ? 30 : 32);

      const other = nav(page).getByRole('link', { name: 'Dashboard' });
      const plain = await other.evaluate((el) => ({ fill: getComputedStyle(el).backgroundColor, words: getComputedStyle(el).color }));
      expect(plain.fill).toBe('rgba(0, 0, 0, 0)');
      const desk = await token(page, '--desk');
      expect(contrast(plain.words, desk)).toBeGreaterThanOrEqual(4.5);
    });
  }

  test('hover is a faint tint pill under ink words, and the current pill does not change', async ({ app, page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'hover is a pointer check on the wide sidebar');
    await openRoute(app, routeNamed('dashboard'));
    const other = nav(page).getByRole('link', { name: 'Candidates' });
    await other.hover();
    await expect.poll(() => other.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)');
    const hovered = await other.evaluate((el) => ({ fill: getComputedStyle(el).backgroundColor, words: getComputedStyle(el).color }));
    expect(hovered.words).toBe(await token(page, '--ink'));
    // A tint of ink over the desk: the words keep their contrast on it.
    expect(contrast(hovered.words, await token(page, '--desk'))).toBeGreaterThanOrEqual(4.5);
    const current = nav(page).locator('[aria-current="page"]');
    expect(await current.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(await token(page, '--ink'));
  });
});

test.describe('keyboard focus on the pill and beside it', () => {
  for (const name of ['Dashboard', 'Candidates']) {
    test(`focus on ${name === 'Dashboard' ? 'the current page' : 'a plain row'} is a 2px ink ring set off by the desk`, async ({ app, page }, testInfo) => {
      test.skip(testInfo.project.name !== 'desktop', 'the wide sidebar is a desktop check');
      await page.setViewportSize({ width: 1440, height: 900 });
      await openRoute(app, routeNamed('dashboard'));
      const link = nav(page).getByRole('link', { name });
      await link.focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      await expect(link).toBeFocused();
      const { ring, offset } = await drawnRing(link);
      expect(ring, 'the ring, on screen').toBeGreaterThanOrEqual(2 - 0.01);
      expect(offset, 'the desk gap between the row and its ring').toBeGreaterThanOrEqual(1.5);
      const colours = await link.evaluate((el) => [...getComputedStyle(el).boxShadow.matchAll(/rgba?\([^)]*\)/g)].map((m) => m[0]));
      const [ink, desk] = [await token(page, '--ink'), await token(page, '--desk')];
      // The ring is ink and its gap is the desk, so it reads against the ink pill and against the desk.
      expect(colours).toContain(ink);
      expect(colours).toContain(desk);
      expect(contrast(ink, desk)).toBeGreaterThanOrEqual(3);
    });
  }
});
