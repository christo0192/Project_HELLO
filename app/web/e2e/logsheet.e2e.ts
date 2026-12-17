/**
 * Logsheet rendering checks that jsdom cannot make: real layout boxes, focus
 * rings and forced colours. The defects below were invisible to the unit suite
 * and to the screenshot run, because Playwright hides scrollbars, captures with
 * the default colour scheme and never presses Tab.
 *
 * Selectors are roles and accessible names where the element has one, as in
 * fixtures/flows.ts; a pressed chip and a bar segment use their data hooks.
 */

import type { Locator, Page } from '@playwright/test';
import { SEEK_CANDIDATE_ID } from './fixtures/data';
import { KEY_STATES, openRoute, pickSession } from './fixtures/flows';
import { expect, test, type AppHarness } from './fixtures/harness';
import { ROUTES } from './fixtures/routes';

const routeNamed = (name: string) => {
  const route = ROUTES.find((candidate) => candidate.name === name);
  if (!route) throw new Error(`no route called ${name}`);
  return route;
};

type Rgb = [number, number, number];

const parseRgb = (value: string): Rgb => {
  const hit = /rgba?\((\d+), (\d+), (\d+)/.exec(value);
  if (!hit) throw new Error(`not an rgb colour: ${value}`);
  return [Number(hit[1]), Number(hit[2]), Number(hit[3])];
};

const luminance = (rgb: Rgb): number => {
  const [r, g, b] = rgb
    .map((channel) => channel / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

const ratio = (a: string, b: string): number => {
  const [x, y] = [luminance(parseRgb(a)), luminance(parseRgb(b))];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

/**
 * A border or outline as drawn on screen. At 1024px and wider the app is drawn at 0.8 of its CSS pixels
 * (`.app-scale-80`), and the browser snaps a border to whole screen pixels, so a computed width is not
 * what the eye gets: 2px reads back as 1.25px, one screen pixel.
 */
const drawnWidth = (subject: Locator, property: 'borderLeftWidth' | 'borderTopWidth' | 'outlineWidth'): Promise<number> =>
  subject.evaluate((el, prop) => {
    const style = getComputedStyle(el);
    const own = Number.parseFloat(style.height);
    const scale = own ? el.getBoundingClientRect().height / own : 1;
    return Number.parseFloat(style[prop]) * scale;
  }, property);

/** The page's `Canvas`: the body is the one fill forcing always replaces. */
const canvasOf = (page: Page): Promise<string> =>
  page.evaluate(() => getComputedStyle(document.body).backgroundColor);

const fillOf = (subject: Locator): Promise<string> =>
  subject.evaluate((el) => getComputedStyle(el).backgroundColor);

/** A token's colour with nothing forcing it, as a canvas draws it. */
const tokenColour = (page: Page, name: string): Promise<string> =>
  page.evaluate((token) => {
    const probe = document.createElement('span');
    probe.style.forcedColorAdjust = 'none';
    probe.style.color = `var(${token})`;
    document.body.append(probe);
    const colour = getComputedStyle(probe).color;
    probe.remove();
    return colour;
  }, name);

interface Ink {
  ink: string;
  ground: string;
  adjust: string;
}

/**
 * Every piece of text inside `subject`, with the fill it actually sits on: the
 * nearest painted ground, so a boxed child inside a selection is measured against
 * its own box. Icons count too.
 */
function inks(subject: Locator): Promise<Ink[]> {
  return subject.evaluate((el) => {
    const painted = (node: Element): string => {
      for (let at: Element | null = node; at; at = at.parentElement) {
        const fill = getComputedStyle(at).backgroundColor;
        if (!/, 0\)$/.test(fill) && fill !== 'transparent') return fill;
      }
      return 'rgb(255, 255, 255)';
    };
    return [el, ...Array.from(el.querySelectorAll('*'))]
      .filter(
        (node) =>
          node.tagName.toLowerCase() === 'svg' ||
          Array.from(node.childNodes).some((n) => n.nodeType === 3 && n.textContent?.trim()),
      )
      .map((node) => ({
        ink: getComputedStyle(node).color,
        ground: painted(node),
        adjust: getComputedStyle(node).forcedColorAdjust,
      }));
  });
}

/**
 * Text is readable on its fill, and no backplate gets in the way. Forced text is
 * painted on a `Canvas` backplate that computed style does not report, so a
 * selection that passes on colours alone can still print white on a white box:
 * only `forced-color-adjust` says the backplate is gone. An icon keeps the UA's
 * `preserve-parent-color`, and icons have no backplate.
 */
function expectReadable(pairs: Ink[]): void {
  expect(pairs.length).toBeGreaterThan(0);
  for (const { ink, ground, adjust } of pairs) {
    expect(ratio(ink, ground), `${ink} on ${ground}`).toBeGreaterThanOrEqual(4.5);
    expect(adjust, 'a backplate would sit behind this text').not.toBe('auto');
  }
}

/** Keyboard focus: `.focus()` alone is not `:focus-visible` after a pointer click. */
async function tabTo(page: Page, subject: Locator): Promise<void> {
  await subject.focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(subject).toBeFocused();
}

/** How many pixels of a screenshot of `subject` are exactly `colour`. */
async function pixelsOf(page: Page, subject: Locator, colour: string): Promise<number> {
  const png = (await subject.screenshot()).toString('base64');
  return page.evaluate(
    async ({ data, rgb }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d')!;
      context.drawImage(image, 0, 0);
      const pixels = context.getImageData(0, 0, image.width, image.height).data;
      let count = 0;
      for (let at = 0; at < pixels.length; at += 4) {
        if (pixels[at] === rgb[0] && pixels[at + 1] === rgb[1] && pixels[at + 2] === rgb[2]) count += 1;
      }
      return count;
    },
    { data: png, rgb: parseRgb(colour) },
  );
}

/** Open the Review tab and start a transcript turn, which marks it `aria-current`. */
async function playTurn(app: AppHarness, page: Page): Promise<Locator> {
  await app.goto(`/candidates/${SEEK_CANDIDATE_ID}`);
  await page.getByRole('tab', { name: 'Phone screening' }).click();
  const panel = page.getByRole('tabpanel', { name: 'Phone screening' });
  await pickSession(panel, /Recorded 2m 0s/);
  const turn = panel.getByRole('group', { name: 'Call 1 of 2 · first call' }).getByRole('button', { name: /Turn 2:/ });
  await turn.click();
  await expect(turn).toHaveAttribute('aria-current', 'true');
  return turn;
}

const VIEWPORTS = [{ width: 1440, height: 900 }, { width: 1366, height: 768 }];

test.describe('the sheet at both desk sizes', () => {
  for (const viewport of VIEWPORTS) {
    test(`at ${viewport.width} the Candidates table fits its panel, with no sideways scroll`, async ({ app, page }) => {
      await page.setViewportSize(viewport);
      await openRoute(app, routeNamed('candidates'));
      const box = await page.getByRole('table').evaluate((table) => {
        const scroller = table.parentElement!;
        return { table: table.scrollWidth, panel: scroller.clientWidth, scrolled: scroller.scrollWidth };
      });
      expect(box.table, 'the table against its panel').toBeLessThanOrEqual(box.panel);
      expect(box.scrolled).toBeLessThanOrEqual(box.panel);
    });

    test(`at ${viewport.width} the longest status label still fits the Candidates panel`, async ({ app, page }) => {
      await page.setViewportSize(viewport);
      // The widest words a row's status cell carries (2026-12-16): Disconnected, with the routing work's
      // reason "Not called: moved between New Lead and Hello Christy" under it.
      Object.assign(app.db.candidates[0], { status: 'stage_conflict', phone_state: null, phone_state_reason: null, latest_recommendation: null });
      await openRoute(app, routeNamed('candidates'));
      await expect(page.getByRole('table').locator('[data-group-sub-text]', { hasText: 'Not called: moved between New Lead and Hello Christy' })).toBeVisible();
      const box = await page.getByRole('table').evaluate((table) => {
        const scroller = table.parentElement!;
        return { table: table.scrollWidth, panel: scroller.clientWidth, scrolled: scroller.scrollWidth };
      });
      expect(box.table, 'the table against its panel').toBeLessThanOrEqual(box.panel);
      expect(box.scrolled).toBeLessThanOrEqual(box.panel);
    });

    test(`at ${viewport.width} the phone filter band keeps its height when the week lands`, async ({ page }) => {
      await page.setViewportSize(viewport);
      // Held until the first measure is taken, so nothing here depends on a timer.
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      await page.route(/\/api\/phone\/calendar\?/, async (route) => {
        await held;
        await route.fallback();
      });
      await page.goto('/phone-calendar');
      await expect(page.getByText('Loading the phone calendar…')).toBeVisible();
      const toolbar = page.locator('[data-phone-toolbar]');
      const loading = (await toolbar.boundingBox())!;

      release();
      await expect(page.getByRole('group', { name: 'Engagement' })).toBeVisible();
      await expect(page.getByRole('table').first()).toBeVisible();
      const loaded = (await toolbar.boundingBox())!;
      expect(loaded.height, 'the band, loading against loaded').toBe(loading.height);
    });

    test(`at ${viewport.width} no page scrolls sideways`, async ({ app, page }) => {
      test.setTimeout(120_000);
      await page.setViewportSize(viewport);
      for (const name of [
        'candidates',
        'roles',
        'phone-calendar',
        'mission-control',
        'mission-control-sessions',
        'mission-control-access',
        'mission-control-audit',
        'ashby-mission-control',
        'session-v2',
      ]) {
        await openRoute(app, routeNamed(name));
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect(overflow, name).toBeLessThanOrEqual(0);
      }
    });
  }

  test('at 1366 Mission Control Sessions shows every column inside its own column', async ({ app, page }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await openRoute(app, routeNamed('mission-control-sessions'));
    const box = await page.getByRole('table').evaluate((table) => ({
      table: table.scrollWidth,
      panel: table.parentElement!.clientWidth,
    }));
    expect(box.table).toBeLessThanOrEqual(box.panel);
  });

  test('a toolbar picker floats, so opening it moves nothing', async ({ app, page }) => {
    await openRoute(app, routeNamed('candidates'));
    const table = page.getByRole('table');
    const before = (await table.boundingBox())!;
    await page.getByRole('button', { name: /^Filter by Ashby job/ }).click();
    await expect(page.getByRole('listbox').first()).toBeVisible();
    expect((await table.boundingBox())!.y).toBe(before.y);
  });

  test('the first Candidates row is on the first screen at 1366x768', async ({ app, page }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await openRoute(app, routeNamed('candidates'));
    await expect(page.getByRole('table').getByRole('row').nth(1)).toBeInViewport();
  });

  test('a page number survives a trip to a candidate and back', async ({ app, page }) => {
    await openRoute(app, routeNamed('candidates'));
    await page.getByRole('button', { name: 'Next page' }).click();
    await expect(page).toHaveURL(/page=2/);
    // The address changes before the rows do (the router renders the change as a transition): wait for the
    // rows of page 2, or the first link is still page 1's, and it carries page 1's address.
    await expect(page.getByRole('navigation', { name: 'candidates pagination' })).toContainText(/11–20/);
    await page.getByRole('table').getByRole('link').first().click();
    await page.getByRole('link', { name: /Back to candidates/ }).click();
    await expect(page).toHaveURL(/page=2/);
    await expect(page.getByRole('navigation', { name: 'candidates pagination' })).toContainText(/11–20/);
  });

  test('a page number survives a change of tab on the candidate', async ({ app, page }) => {
    await openRoute(app, routeNamed('candidates'));
    await page.getByRole('button', { name: 'Next page' }).click();
    await expect(page).toHaveURL(/page=2/);
    // The address changes before the rows do (the router renders the change as a transition): wait for the
    // rows of page 2, or the first link is still page 1's, and it carries page 1's address.
    await expect(page.getByRole('navigation', { name: 'candidates pagination' })).toContainText(/11–20/);
    await page.getByRole('table').getByRole('link').first().click();
    for (const name of ['Profile', 'Phone screening']) {
      await page.getByRole('tab', { name }).click();
      await expect(page.getByRole('tab', { name })).toHaveAttribute('aria-selected', 'true');
    }
    await page.getByRole('link', { name: /Back to candidates/ }).click();
    await expect(page).toHaveURL(/page=2/);
    await expect(page.getByRole('navigation', { name: 'candidates pagination' })).toContainText(/11–20/);
  });

  test('the audit log names what the database stores in plain words', async ({ app, page }) => {
    await openRoute(app, routeNamed('mission-control-audit'));
    const table = page.getByRole('table');
    for (const label of ['Access entry added', 'Session status changed', 'Quota policy changed', 'Maintenance mode changed']) {
      await expect(table.getByText(label).first()).toBeVisible();
    }
    await expect(table.getByText(/^Admin /)).toHaveCount(0);
  });

  test('a verdict is a circle and a word, in its family', async ({ app, page }) => {
    await openRoute(app, routeNamed('candidates'));
    for (const [value, shape, mark, text] of [
      ['advance', 'full', '--ready', '--ready-text'],
      ['hold', 'half', '--unresolved', '--unresolved-text'],
      ['reject', 'empty', '--closed', '--closed-text'],
    ]) {
      const verdict = page.locator(`tbody [data-recommendation="${value}"]`).first();
      await expect(verdict).toBeVisible();
      await expect(verdict.locator('[data-verdict-mark]')).toHaveAttribute('data-verdict-mark', shape);
      expect(await verdict.locator('circle').evaluate((el) => getComputedStyle(el).stroke), value).toBe(await tokenColour(page, mark));
      expect(await verdict.evaluate((el) => getComputedStyle(el).color), value).toBe(await tokenColour(page, text));
    }
  });
});

test.describe('colour that carries meaning', () => {
  /** A token as a fill, resolved the way the browser resolves the page. */
  const tokenFill = (page: Page, name: string): Promise<string> =>
    page.evaluate((token) => {
      const probe = document.createElement('span');
      probe.style.backgroundColor = `var(${token})`;
      document.body.append(probe);
      const colour = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return colour;
    }, name);

  test('a row badge is its family wash, text shade and dot, and the verdict beside it takes its own', async ({ app, page }) => {
    await openRoute(app, routeNamed('candidates'));
    const badge = page.locator('tbody [data-status-badge="success"]').first();
    await expect(badge).toBeVisible();
    expect(await badge.evaluate((el) => getComputedStyle(el).color)).toBe(await tokenColour(page, '--ready-text'));
    expect(await fillOf(badge)).toBe(await tokenFill(page, '--ready-soft'));
    expect(await fillOf(badge.locator('[aria-hidden="true"]').first())).toBe(await tokenFill(page, '--ready'));
    const stroke = await page
      .locator('tbody [data-recommendation="reject"] circle')
      .first()
      .evaluate((el) => getComputedStyle(el).stroke);
    expect(stroke).toBe(await tokenColour(page, '--closed'));
  });

  test('the colour bar draws each group in its step, keeps its 2px gap, and is never the voice hue', async ({ app, page }) => {
    // The eight groups (owner, 2026-12-16): Select, Borderline and Reject in the verdict families.
    await openRoute(app, routeNamed('candidates'));
    const segment = (key: string) => page.locator(`[data-group-segment="${key}"]`);
    for (const [key, token] of [
      ['in_process', '--moving-light'],
      ['select', '--ready'],
      ['borderline', '--unresolved'],
      ['reject', '--closed'],
      ['no_response', '--unresolved-light'],
      ['disconnected', '--closed-light'],
      ['advanced', '--moving'],
      ['hired', '--moving-deep'],
    ]) {
      expect(await fillOf(segment(key)), key).toBe(await tokenFill(page, token));
    }
    expect(await fillOf(segment('hired'))).not.toBe(await tokenFill(page, '--voice-mark'));
    expect(await drawnWidth(segment('select'), 'borderLeftWidth'), 'the gap, on screen').toBeCloseTo(2, 2);
  });

  test('the recommendation bar gives Select, Borderline and Reject their families', async ({ app, page }) => {
    await openRoute(app, routeNamed('candidates'));
    // The recommendation bar lives in the Filters panel now (owner-approved picture "Filter A").
    await page.getByRole('button', { name: /^Filters/ }).click();
    const panel = page.getByRole('dialog', { name: 'Filters' });
    const segment = (key: string) => panel.locator(`[data-pipeline-segment="${key}"]`);
    for (const [key, token] of [
      ['advance', '--ready'],
      ['hold', '--unresolved'],
      ['reject', '--closed'],
    ]) {
      expect(await fillOf(segment(key)), key).toBe(await tokenFill(page, token));
    }
  });

  test('on the Dashboard a plain total is ink and a figure with a meaning is its text shade', async ({ app, page }) => {
    await openRoute(app, routeNamed('dashboard'));
    const figure = (name: RegExp) => page.getByRole('link', { name }).locator('p').nth(1);
    expect(await figure(/^Candidates: /).evaluate((el) => getComputedStyle(el).color)).toBe(await tokenColour(page, '--ink'));
    expect(await figure(/^In screening: /).evaluate((el) => getComputedStyle(el).color)).toBe(await tokenColour(page, '--moving-text'));
    expect(await figure(/^Awaiting decision: /).evaluate((el) => getComputedStyle(el).color)).toBe(await tokenColour(page, '--ready-text'));
    const stage = (name: RegExp) => page.getByRole('rowheader', { name }).locator('.data-fill');
    expect(await fillOf(stage(/^Screening/).first())).toBe(await tokenFill(page, '--moving-deep'));
  });

  test('the public status page keeps the ink it has always had', async ({ app, page }) => {
    await app.goto('/status');
    const badge = page.locator('[data-status-badge]').first();
    await expect(badge).toBeVisible();
    expect(await badge.evaluate((el) => getComputedStyle(el).color)).toBe(await tokenColour(page, '--ink-2'));
    expect(await fillOf(badge)).toBe(await tokenFill(page, '--field'));
  });
});

test.describe('tab rows', () => {
  for (const name of ['candidate-detail', 'mission-control', 'ashby-scoped-review']) {
    for (const viewport of [{ width: 1440, height: 900 }, { width: 1366, height: 768 }]) {
      test(`${name} at ${viewport.width}: the row has no height to scroll`, async ({ app, page }) => {
        await page.setViewportSize(viewport);
        await openRoute(app, routeNamed(name));
        const rows = page.getByRole('tablist');
        expect(await rows.count()).toBeGreaterThan(0);
        for (const row of await rows.all()) {
          // A row 1px taller than its box reserves a classic Windows scrollbar.
          const box = await row.evaluate((el) => ({ scroll: el.scrollHeight, client: el.clientHeight }));
          expect(box.scroll, 'scrollHeight against clientHeight').toBeLessThanOrEqual(box.client);
        }
      });
    }
  }
});

test.describe('focus', () => {
  // The short window scrolls the nav, and focus scrolling sets a link's box against
  // the edge. Each direction meets the other edge, so the walk goes down and back.
  // At 1100x320 the nav scrolls: sidebar B's 30px rows, drawn at 0.8, fit a 380px window, so the short
  // window is shorter than it was.
  for (const viewport of [{ width: 1366, height: 768 }, { width: 1100, height: 320 }]) {
    test(`at ${viewport.width}x${viewport.height} every nav link keeps its whole ring inside the nav`, async ({ app, page }) => {
      await page.setViewportSize(viewport);
      await openRoute(app, routeNamed('dashboard'));
      const nav = page.getByRole('navigation', { name: 'Main navigation' });
      const links = await nav.getByRole('link').all();
      expect(links.length).toBeGreaterThan(0);
      if (viewport.height < 400) {
        expect(await nav.evaluate((el) => el.scrollHeight > el.clientHeight), 'the nav scrolls here').toBe(true);
      }
      await page.keyboard.press('Tab'); // the skip link
      const walks = [
        { key: 'Tab', stops: links },
        { key: 'Shift+Tab', stops: [...links].reverse().slice(1) },
      ];
      for (const { key, stops } of walks) {
        for (const link of stops) {
          await page.keyboard.press(key);
          await expect(link).toBeFocused();
          const room = await link.evaluate((el) => {
            // The nav is the scroller, so it clips at its own box. It has no border.
            const clip = el.closest('nav')!.getBoundingClientRect();
            const box = el.getBoundingClientRect();
            // A spread is in the link's own pixels; at 1024px and wider the app is drawn at 0.8 of them.
            const scale = (el as HTMLElement).offsetHeight ? box.height / (el as HTMLElement).offsetHeight : 1;
            // Each shadow is "colour x y blur spread [inset]". The current page's ring is outside it, over a desk
            // gap (the gap is the narrower shadow); a plain row's is inset, inside its own box, reaching nothing.
            const parts = getComputedStyle(el).boxShadow.replace(/rgba?\([^)]*\)/g, '').split(',').map((part) => ({
              spread: Number.parseFloat((part.match(/-?[\d.]+px/g) ?? [])[3] ?? '0'),
              inset: /inset/.test(part),
            })).filter((part) => part.spread > 0);
            const outer = parts.filter((part) => !part.inset).map((part) => part.spread);
            const inner = parts.filter((part) => part.inset).map((part) => part.spread);
            const reach = (outer.length ? Math.max(...outer) : 0) * scale;
            const ring = (inner.length ? Math.max(...inner) : outer.length > 1 ? Math.max(...outer) - Math.min(...outer) : Math.max(0, ...outer)) * scale;
            return {
              reach,
              ring,
              left: box.left - reach - clip.left,
              right: clip.right - box.right - reach,
              top: box.top - reach - clip.top,
              bottom: clip.bottom - box.bottom - reach,
            };
          });
          // The ring itself stays 2px on screen at any scale (a 2px ring drawn at 0.8 would be 1.6).
          expect(room.ring, 'the ring').toBeGreaterThanOrEqual(2 - 0.01);
          for (const side of ['left', 'right', 'top', 'bottom'] as const) {
            expect(room[side], `${key}: room on the ${side}`).toBeGreaterThanOrEqual(0);
          }
        }
      }
    });
  }

  /**
   * Every shadow in a computed `box-shadow` list, for the ticked-filter test below: its colour, its
   * spread (decimal too: the shell drawn at 80% turns a 2px ring into 2.5px) and whether it is inset,
   * in whatever order the browser writes colour and lengths.
   */
  const filterShadows = (value: string) =>
    value === 'none'
      ? []
      : value.split(/,(?![^(]*\))/).map((part) => {
          const colour = part.match(/rgba?\([^)]*\)/)?.[0] ?? '';
          const lengths = [...part.replace(colour, '').matchAll(/(-?[\d.]+)px/g)].map((m) => Number(m[1]));
          return { colour, spread: lengths[3] ?? 0, inset: /\binset\b/.test(part) };
        });

  test('a ticked filter shows a focus ring against the Filters panel', async ({ app, page }) => {
    // The status chips are checkboxes in the Filters panel now (owner-approved picture "Filter A"): the
    // selected state is the tick itself, and keyboard focus on it must still show, against the panel.
    await openRoute(app, routeNamed('candidates-filtered'));
    await page.getByRole('button', { name: /^Filters/ }).click();
    const panel = page.getByRole('dialog', { name: 'Filters' });
    const chip = panel.getByRole('group', { name: 'Status' }).getByRole('checkbox', { checked: true }).first();
    await expect(chip).toBeChecked();
    await tabTo(page, chip);
    const fill = await panel.evaluate((el) => getComputedStyle(el).backgroundColor);
    const { shadow, scale } = await chip.evaluate((el) => ({
      shadow: getComputedStyle(el).boxShadow,
      // The shell may draw the page at 80% (`--app-zoom`): widths are measured as drawn.
      scale: Number.parseFloat(getComputedStyle(el).getPropertyValue('--app-zoom')) || 1,
    }));
    // The ring is the outermost shadow; the one under it (if any) is its offset, in the ground's colour.
    const outer = filterShadows(shadow)
      .filter((one) => !one.inset && one.spread > 0)
      .sort((a, b) => b.spread - a.spread);
    expect(outer.length, shadow).toBeGreaterThan(0);
    const [ring, offset] = outer;
    expect(ratio(ring!.colour, fill), shadow).toBeGreaterThanOrEqual(3);
    expect((ring!.spread - (offset?.spread ?? 0)) * scale, `${shadow} at scale ${scale}`).toBeGreaterThanOrEqual(2 - 0.01);
  });
});

test.describe('forced colours', () => {
  test('a selected phone chip keeps its words readable', async ({ app, page }) => {
    await KEY_STATES.find((state) => state.name === 'phone-calendar-appointment-detail')!.run(app);
    await page.emulateMedia({ forcedColors: 'active' });
    const chip = page.locator('[data-appointment-id][aria-pressed="true"]').first();
    await expect(chip).toBeVisible();
    expectReadable(await inks(chip));
  });

  test('the active nav item keeps its label and its icon readable', async ({ app, page }) => {
    await openRoute(app, routeNamed('dashboard'));
    await page.emulateMedia({ forcedColors: 'active' });
    const item = page.getByRole('navigation', { name: 'Main navigation' }).locator('[aria-current="page"]');
    expectReadable(await inks(item));
  });

  test('a filled button keeps an edge, and a data fill stays drawn', async ({ app, page }) => {
    await openRoute(app, routeNamed('mission-control'));
    await page.emulateMedia({ forcedColors: 'active' });
    const canvas = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const primary = page.getByRole('button', { name: 'Halt all calling' }).first();
    const edge = await primary.evaluate((el) => {
      const style = getComputedStyle(el);
      return { colour: style.borderTopColor };
    });
    // One screen pixel at any scale: a hairline drawn at 0.8 snaps to a whole pixel, never to none.
    expect(await drawnWidth(primary, 'borderTopWidth'), 'the edge, on screen').toBeCloseTo(1, 2);
    expect(ratio(edge.colour, canvas), `${edge.colour} on ${canvas}`).toBeGreaterThanOrEqual(3);

    await openRoute(app, routeNamed('candidates'));
    await page.emulateMedia({ forcedColors: 'active' });
    const fill = await page
      .locator('[data-pipeline-segment]')
      .first()
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(fill).not.toBe('rgba(0, 0, 0, 0)');
    expect(ratio(fill, canvas), `${fill} on ${canvas}`).toBeGreaterThanOrEqual(3);
  });

  test('the option the arrow keys are on keeps a mark when its shadow goes', async ({ app, page }) => {
    const listbox = await KEY_STATES.find((state) => state.name === 'ashby-add-mapping-job-picker')!.run(app);
    await page.keyboard.press('ArrowDown');
    await page.emulateMedia({ forcedColors: 'active' });
    const option = listbox.locator('[role="option"][data-active="true"]');
    await expect(option).toHaveCount(1);
    const cue = await option.evaluate((el) => {
      const style = getComputedStyle(el);
      return { line: style.outlineStyle, colour: style.outlineColor };
    });
    expect(cue.line).toBe('solid');
    expect(await drawnWidth(option, 'outlineWidth'), 'the mark, on screen').toBeCloseTo(2, 2);
    const canvas = await canvasOf(page);
    expect(ratio(cue.colour, canvas), `${cue.colour} on ${canvas}`).toBeGreaterThanOrEqual(3);
  });

  test('the transcript turn being played reads as a selection, its dot still drawn', async ({ app, page }) => {
    const turn = await playTurn(app, page);
    await page.emulateMedia({ forcedColors: 'active' });
    expectReadable(await inks(turn));
    const [canvas, fill] = [await canvasOf(page), await fillOf(turn)];
    expect(ratio(fill, canvas), `${fill} on ${canvas}`).toBeGreaterThanOrEqual(3);
    const dot = await fillOf(turn.locator('[data-active-turn-marker]'));
    expect(ratio(dot, fill), `${dot} on ${fill}`).toBeGreaterThanOrEqual(3);
  });

  test('in a dark theme a chart, its legend key keep their own ground, and the logo is readable', async ({ app, page }) => {
    await openRoute(app, routeNamed('dashboard'));
    await page.emulateMedia({ colorScheme: 'dark', forcedColors: 'active' });
    const canvas = await canvasOf(page);
    expect(ratio(canvas, 'rgb(0, 0, 0)'), `${canvas} is not a dark theme`).toBeLessThan(1.5);
    const ink = await tokenColour(page, '--ink');
    for (const drawn of [page.locator('.chart-paper').first(), page.locator('[data-series-key]').first()]) {
      await expect(drawn).toBeVisible();
      const ground = await fillOf(drawn);
      expect(ratio(ink, ground), `${ink} on ${ground}`).toBeGreaterThanOrEqual(4.5);
    }
    // The logo has no plate: its letters take the theme's text colour, the bolt keeps its terracotta.
    const logo = page.getByRole('img', { name: 'HIKU' }).first();
    await expect(logo).toBeVisible();
    for (const path of await logo.locator('path').all()) {
      const painted = await path.evaluate((el) => getComputedStyle(el).fill);
      expect(ratio(painted, canvas), `${painted} on ${canvas}`).toBeGreaterThanOrEqual(3);
    }
  });

  test('in a dark theme the completion ring keeps its arc', async ({ app, page }) => {
    await openRoute(app, routeNamed('dashboard'));
    await page.emulateMedia({ colorScheme: 'dark', forcedColors: 'active' });
    const ring = page.getByText(/% complete/).locator('svg');
    await expect(ring).toBeVisible();
    const arc = await ring.locator('circle').last().evaluate((el) => getComputedStyle(el).stroke);
    const ground = await fillOf(ring);
    expect(ratio(arc, ground), `${arc} on ${ground}`).toBeGreaterThanOrEqual(3);
  });

  /**
   * `forced-color-adjust: none` on a selection stops the browser forcing its focus
   * outline too, so computed style alone can pass a line nobody sees: the pixels
   * have to change as well.
   */
  const SELECTIONS: { name: string; open: (app: AppHarness, page: Page) => Promise<Locator> }[] = [
    {
      name: 'a selected tab',
      open: async (app, page) => {
        await openRoute(app, routeNamed('mission-control'));
        return page.getByRole('tab', { selected: true }).first();
      },
    },
    {
      name: 'a pressed segment',
      open: async (app, page) => {
        await openRoute(app, routeNamed('roles'));
        return page.getByRole('group', { name: 'Filter agents by status' }).locator('[aria-pressed="true"]');
      },
    },
    {
      name: 'the current nav item',
      open: async (app, page) => {
        await openRoute(app, routeNamed('dashboard'));
        return page.getByRole('navigation', { name: 'Main navigation' }).locator('[aria-current="page"]');
      },
    },
    { name: 'the transcript turn being played', open: playTurn },
  ];

  for (const colorScheme of ['light', 'dark'] as const) {
    for (const { name, open } of SELECTIONS) {
      test(`in a ${colorScheme} theme, keyboard focus shows on ${name}`, async ({ app, page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        const subject = await open(app, page);
        await page.emulateMedia({ colorScheme, forcedColors: 'active' });
        await tabTo(page, subject);

        const cue = await subject.evaluate((el) => {
          const style = getComputedStyle(el);
          return {
            line: style.outlineStyle,
            width: parseFloat(style.outlineWidth),
            offset: parseFloat(style.outlineOffset),
            colour: style.outlineColor,
            fill: style.backgroundColor,
          };
        });
        expect(cue.line).toBe('solid');
        expect(cue.width).toBeGreaterThanOrEqual(2);
        expect(cue.colour, 'a transparent outline').not.toBe('rgba(0, 0, 0, 0)');
        // Drawn on the fill: the rows these sit in scroll, and would clip it outside.
        expect(cue.offset, 'the outline is inset').toBeLessThanOrEqual(-cue.width);
        expect(ratio(cue.colour, cue.fill), `${cue.colour} on ${cue.fill}`).toBeGreaterThanOrEqual(3);
        expectReadable(await inks(subject));
        // The outline ends where its offset says, in the control's own pixels (4px in, or its own width in on
        // the candidate page drawn at 0.8), so anything closer than that runs under it.
        const room = await subject.evaluate((el) => {
          const contents = document.createRange();
          contents.selectNodeContents(el);
          const [edge, words] = [el.getBoundingClientRect(), contents.getBoundingClientRect()];
          const drawn = (el as HTMLElement).offsetHeight ? edge.height / (el as HTMLElement).offsetHeight : 1;
          return Math.min(words.left - edge.left, edge.right - words.right, words.top - edge.top, edge.bottom - words.bottom) / drawn;
        });
        expect(room, 'room between the edge and the words').toBeGreaterThanOrEqual(-cue.offset);

        const box = (await subject.boundingBox())!;
        const focused = await pixelsOf(page, subject, cue.colour);
        await subject.evaluate((el) => (el as HTMLElement).blur());
        const resting = await pixelsOf(page, subject, cue.colour);
        expect(focused - resting, 'pixels the outline adds').toBeGreaterThan(box.width + box.height);
      });
    }
  }
});
