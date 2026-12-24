/**
 * The Priority assistant launcher on the Candidates page (M059; the breathing-glow pill, owner request
 * 2026-12-23), in a real browser on invented people.
 *
 * - Off (the router's default): nothing of it is drawn.
 * - On: the terracotta pill keeps its name and count, its box keeps still on hover (only the face lifts),
 *   the label and the count read at AA, the glow breathes on opacity and transform only, and none of it
 *   moves under reduced motion. One request: the examples give way and the conversation takes their room.
 * - `@shots`: pictures for a person to look at, in `$PILL_SHOTS_DIR` (default `.artifacts/screenshots/
 *   priority-assistant`) as `<state>-<project>.png`. `npm run e2e` skips them, `npm run e2e:shots` runs them.
 *
 * The words and every state of the panel are pinned in components/ta-pending-agent/PriorityAssistant.test.tsx.
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { ARTIFACTS_DIR, auditA11y } from './fixtures/axe';
import { expect, test, type AppHarness } from './fixtures/harness';
import { armPriorityAssistant, paRequests } from './fixtures/ta-pending-agent';

const LAUNCHER = { name: 'Priority assistant: sort TA-pending candidates' };
const REQUEST = 'Sales Program Advisor US: real B2C sales first';
const SHOTS = process.env.PILL_SHOTS_DIR ?? path.join(ARTIFACTS_DIR, 'screenshots', 'priority-assistant');

async function openCandidates(app: AppHarness): Promise<Locator> {
  armPriorityAssistant(app.db, { pending: 128 });
  await app.goto('/candidates');
  await expect(app.page.getByRole('heading', { name: /^All candidates/ })).toBeVisible();
  const launcher = app.page.getByRole('button', LAUNCHER);
  await expect(launcher).toBeVisible();
  return launcher;
}

/** WCAG contrast of two `rgb(...)` colours as computed. */
function ratio(a: string, b: string): number {
  const lum = (rgb: string) => {
    const [r, g, bl] = (rgb.match(/[\d.]+/g) ?? []).slice(0, 3).map((v) => Number(v) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [x, y] = [lum(a), lum(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

type Box = { x: number; y: number; width: number; height: number };
const overlaps = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** The document is what scrolls (Layout's sheet grows with the page), so scroll it to its end. */
async function scrollToBottom(page: Page): Promise<void> {
  await page.evaluate(() => window.scrollTo(0, document.scrollingElement?.scrollHeight ?? 0));
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
}

async function sendOne(page: Page): Promise<Locator> {
  const dialog = page.getByRole('dialog', { name: 'Priority assistant' });
  await dialog.getByRole('textbox', { name: 'Your request' }).fill(REQUEST);
  await dialog.getByRole('button', { name: 'Send' }).click();
  await expect(dialog.getByRole('button', { name: 'High 21 candidates, open the bucket' })).toBeVisible();
  return dialog;
}

test.describe('the Priority assistant launcher', () => {
  test('is not drawn while the API says it is off', async ({ app, page }) => {
    await app.goto('/candidates');
    await expect(page.getByRole('heading', { name: /^All candidates/ })).toBeVisible();
    await expect(page.getByRole('button', LAUNCHER)).toHaveCount(0);
    await expect(page.locator('.assistant-launcher')).toHaveCount(0);
    // Nor its room under the page: the layout is today's.
    await expect(page.locator('[data-assistant-room]')).toHaveCount(0);
    app.expectHealthy();
  });

  test('a terracotta pill that keeps its name, reads at AA and never moves its box', async ({ app, page }, testInfo) => {
    const launcher = await openCandidates(app);
    await expect(launcher).toHaveAccessibleDescription('128 pending');
    await expect(launcher).toHaveAttribute('aria-expanded', 'false');
    await expect(launcher.locator('svg')).toHaveAttribute('aria-hidden', 'true');

    const colours = await launcher.evaluate((button) => {
      const fill = button.querySelector('.bg-info-text');
      const count = button.querySelector('.assistant-launcher__count');
      const glow = button.querySelector('.assistant-launcher__glow');
      return {
        fill: fill ? getComputedStyle(fill).backgroundColor : '',
        label: getComputedStyle(button).color,
        countText: count ? getComputedStyle(count).color : '',
        countFill: count ? getComputedStyle(count).backgroundColor : '',
        // Under reduced motion (this project's setting) the glow is still: no animation at all.
        glowAnimation: glow ? getComputedStyle(glow).animationName : '',
        voice: getComputedStyle(document.documentElement).getPropertyValue('--voice').trim(),
      };
    });
    expect(colours.voice).toBe('#9c563f');
    expect(colours.fill).toBe('rgb(156, 86, 63)');
    expect(ratio(colours.label, colours.fill), 'white label on the fill').toBeGreaterThanOrEqual(4.5);
    expect(ratio(colours.countText, colours.countFill), 'the count on its chip').toBeGreaterThanOrEqual(4.5);
    expect(colours.glowAnimation).toBe('none');

    // The click target keeps still on hover; the face does not lift under reduced motion either.
    const before = await launcher.boundingBox();
    const face = launcher.locator('.assistant-launcher__body');
    const faceBefore = await face.boundingBox();
    await launcher.hover();
    expect(await launcher.boundingBox()).toEqual(before);
    expect(await face.boundingBox()).toEqual(faceBefore);

    // Every layer inside lets clicks through: the button's own box is the whole target, never the glow around it.
    const layers = await launcher.evaluate((button) =>
      ['body', 'glow', 'lift', 'fill'].map((part) => {
        const el = button.querySelector(`.assistant-launcher__${part}`);
        return [part, el ? getComputedStyle(el).pointerEvents : 'missing'];
      }),
    );
    expect(Object.fromEntries(layers)).toEqual({ body: 'none', glow: 'none', lift: 'none', fill: 'none' });
    const outside = await launcher.evaluate((button) => {
      const box = button.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top - 2);
      return Boolean(hit && button.contains(hit));
    });
    expect(outside, 'a point in the glow just above the pill is not the button').toBe(false);

    await auditA11y(page, testInfo, 'priority-assistant-launcher', { strict: true });
    app.expectHealthy();
  });

  test('one request: the examples give way and the conversation takes their room', async ({ app, page }, testInfo) => {
    const launcher = await openCandidates(app);
    await launcher.click();
    const dialog = page.getByRole('dialog', { name: 'Priority assistant' });
    const examples = dialog.getByRole('group', { name: 'Examples' });
    await expect(examples).toBeVisible();
    const conversation = dialog.locator('.overflow-y-auto').first();
    const roomBefore = (await conversation.boundingBox())?.height ?? 0;

    await sendOne(page);
    expect(paRequests(app.db)).toEqual([REQUEST]);
    await expect(examples).toHaveCount(0);
    await expect(dialog.getByRole('textbox', { name: 'Your request' })).toBeVisible();
    // The answer is longer than the room, so the conversation grows into what the examples left.
    expect((await conversation.boundingBox())?.height ?? 0).toBeGreaterThan(roomBefore);
    // The panel's top, with Close, stays on screen.
    const box = await dialog.boundingBox();
    expect(box?.y ?? -1).toBeGreaterThanOrEqual(0);
    await expect(dialog.getByRole('button', { name: 'Close' })).toBeInViewport();

    await auditA11y(page, testInfo, 'priority-assistant-answer', { strict: true });
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(launcher).toBeFocused();
    app.expectHealthy();
  });

  test('scrolled to the bottom, the pagination and the last row are clear of the launcher', async ({ app, page }) => {
    const launcher = await openCandidates(app);
    await scrollToBottom(page);
    const next = page.getByRole('button', { name: 'Next page' });
    await expect(next).toBeVisible();
    const pill = await launcher.boundingBox();
    const arrow = await next.boundingBox();
    expect(pill && arrow, 'both are drawn').toBeTruthy();
    expect(overlaps(pill!, arrow!), `Next page ${JSON.stringify(arrow)} under the launcher ${JSON.stringify(pill)}`).toBe(false);
    // Nothing of the list (its pagination is its last line) reaches down to the launcher's top edge.
    const nav = await page.getByRole('navigation', { name: /pagination$/ }).boundingBox();
    expect((nav?.y ?? 0) + (nav?.height ?? 0)).toBeLessThanOrEqual(pill!.y);
    app.expectHealthy();
  });

  test('breathes and lifts when motion is allowed, on opacity and transform only', async ({ app, page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const launcher = await openCandidates(app);
    const animations = await launcher.evaluate((button) =>
      button.getAnimations({ subtree: true }).map((a) => {
        const effect = a.effect as KeyframeEffect;
        const props = effect.getKeyframes().flatMap((k) => Object.keys(k).filter((key) => !['offset', 'computedOffset', 'easing', 'composite'].includes(key)));
        return { name: (a as CSSAnimation).animationName, props: [...new Set(props)].sort(), iterations: effect.getComputedTiming().iterations };
      }),
    );
    expect(animations).toEqual([{ name: 'assistant-breathe', props: ['opacity', 'transform'], iterations: Infinity }]);

    const before = await launcher.boundingBox();
    const face = launcher.locator('.assistant-launcher__body');
    const faceBefore = await face.boundingBox();
    const lifted = async () => Math.round(((await face.boundingBox())?.y ?? 0) - (faceBefore?.y ?? 0));
    const canHover = await page.evaluate(() => matchMedia('(hover: hover)').matches);
    await launcher.hover();
    if (canHover) {
      await expect.poll(lifted).toBeLessThan(0);
    } else {
      // A touch screen: a tap must not leave the pill stuck lifted.
      await page.waitForTimeout(250);
      expect(await lifted(), 'no hover lift on a touch screen').toBe(0);
    }
    expect(await launcher.boundingBox(), 'the click target never moves').toEqual(before);
    // Keyboard focus lifts it everywhere.
    await page.mouse.move(1, 1);
    await launcher.focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(launcher).toBeFocused();
    await expect.poll(lifted).toBeLessThan(0);
    expect(await launcher.boundingBox(), 'the click target never moves').toEqual(before);
    app.expectHealthy();
  });
});

test.describe('pictures of the launcher @shots', () => {
  test.use({ reducedMotion: 'no-preference' });

  async function shoot(page: Page, project: string, name: string, clip?: Locator): Promise<void> {
    mkdirSync(SHOTS, { recursive: true });
    const file = path.join(SHOTS, `${name}-${project}.png`);
    if (!clip) {
      await page.screenshot({ path: file, caret: 'hide' });
      return;
    }
    const box = await clip.boundingBox();
    if (!box) throw new Error(`${name}: nothing to clip`);
    const view = page.viewportSize() ?? { width: 1440, height: 900 };
    const pad = 36;
    const x = Math.max(0, box.x - pad);
    const y = Math.max(0, box.y - pad);
    await page.screenshot({
      path: file,
      caret: 'hide',
      clip: { x, y, width: Math.min(view.width - x, box.width + pad * 2), height: Math.min(view.height - y, box.height + pad * 2) },
    });
  }

  /** Wait for the panel's own finite animations (its entrance) to end. */
  async function settled(panel: Locator): Promise<void> {
    await panel.evaluate((el) =>
      Promise.all(el.getAnimations({ subtree: true }).filter((a) => Number.isFinite(Number(a.effect?.getComputedTiming().endTime))).map((a) => a.finished)),
    );
  }

  test('at rest, breathing, on hover, and the panel on a short window', async ({ app, page }, testInfo) => {
    const project = testInfo.project.name;
    const launcher = await openCandidates(app);
    const glow = launcher.locator('.assistant-launcher__glow');
    // Wait for each end of the 3.6 s breath, so the two close-ups show its range.
    const opacity = async () => Number(await glow.evaluate((el) => getComputedStyle(el).opacity));
    const at = async (phase: 'low' | 'high') => {
      const poll = expect.poll(opacity, { timeout: 8_000, intervals: [50] });
      if (phase === 'low') await poll.toBeLessThan(0.5);
      else await poll.toBeGreaterThan(0.95);
    };
    await page.mouse.move(5, 5);
    await at('low');
    await shoot(page, project, 'a-rest-page-top');
    // Scrolled to the end: the pagination sits clear above the launcher.
    await scrollToBottom(page);
    await at('low');
    await shoot(page, project, 'a-rest-page');
    await shoot(page, project, 'a-rest-closeup-breath-low', launcher);
    await at('high');
    await shoot(page, project, 'a-rest-closeup-breath-high', launcher);

    const lift = launcher.locator('.assistant-launcher__lift');
    const liftOpacity = async () => Number(await lift.evaluate((el) => getComputedStyle(el).opacity));
    const canHover = await page.evaluate(() => matchMedia('(hover: hover)').matches);
    await launcher.hover();
    if (canHover) await expect.poll(liftOpacity).toBe(1);
    await shoot(page, project, 'b-hover-closeup', launcher);
    await shoot(page, project, 'b-hover-page');
    await page.mouse.move(5, 5);

    await launcher.focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(launcher).toBeFocused();
    await expect.poll(liftOpacity).toBe(1);
    await shoot(page, project, 'b-keyboard-focus-closeup', launcher);

    if (project === 'desktop') await page.setViewportSize({ width: 1280, height: 500 });
    await launcher.click();
    const dialog = page.getByRole('dialog', { name: 'Priority assistant' });
    await expect(dialog.getByRole('group', { name: 'Examples' })).toBeVisible();
    await settled(dialog);
    await shoot(page, project, project === 'desktop' ? 'c-panel-empty-1280x500' : 'c-panel-empty');
    const conversation = dialog.locator('.overflow-y-auto').first();
    const roomEmpty = (await conversation.boundingBox())?.height ?? 0;
    await sendOne(page);
    await expect(dialog.getByRole('group', { name: 'Examples' })).toHaveCount(0);
    await settled(dialog);
    await shoot(page, project, project === 'desktop' ? 'c-panel-after-request-1280x500' : 'c-panel-after-request');
    const panel = await dialog.boundingBox();
    const room = (await conversation.boundingBox())?.height ?? 0;
    testInfo.annotations.push({
      type: 'measured',
      description: `${project}: panel top ${Math.round(panel?.y ?? -1)}px, height ${Math.round(panel?.height ?? 0)}px; conversation ${Math.round(roomEmpty)}px empty, ${Math.round(room)}px after one request`,
    });
    app.expectHealthy();
  });
});
