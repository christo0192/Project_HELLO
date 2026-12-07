/**
 * The agent editor's screening questions, in a REAL browser.
 *
 * jsdom proves the rules; it cannot prove that Chromium starts a drag from the
 * grip, lets it land in the gap where the insertion line is drawn, or keeps
 * the payload out of a text field. This does, against the real app with the
 * offline backends, and then checks that Save sends exactly what was left on
 * screen: the array order is the order the phone bot asks.
 */
import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures/harness';

const SHOTS = process.env.QUESTION_ORDER_SHOTS;

async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

function questionInputs(page: Page): Locator {
  return page.getByRole('textbox', { name: /^Question \d+$/ });
}

async function questionTexts(page: Page): Promise<string[]> {
  return questionInputs(page).evaluateAll((els) => els.map((el) => (el as HTMLInputElement).value));
}

async function centre(locator: Locator): Promise<{ x: number; y: number; top: number; height: number }> {
  const box = await locator.boundingBox();
  if (!box) throw new Error('element has no box');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, top: box.y, height: box.height };
}

/**
 * Press the grip of one card and carry it, as a person does, to a point inside
 * another element (`fraction` of the way down it). Both must be on screen at
 * once: the boxes are read AFTER scrolling, and the carry is refused otherwise,
 * so a stale coordinate can never pass for a drop.
 */
async function carry(page: Page, from: Locator, onto: Locator, fraction = 0.5): Promise<void> {
  await onto.scrollIntoViewIfNeeded();
  const start = await centre(from);
  const target = await centre(onto);
  const viewport = page.viewportSize()!;
  const to = { x: target.x, y: target.top + target.height * fraction };
  for (const point of [start, to]) {
    expect(point.y, 'both ends of the drag are on screen').toBeGreaterThan(0);
    expect(point.y, 'both ends of the drag are on screen').toBeLessThan(viewport.height);
  }
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 4, start.y + 4, { steps: 2 });
  await page.mouse.move(to.x, to.y, { steps: 12 });
  // A second small move: a browser sends `dragover` for a position only once
  // the pointer moves again over the same element.
  await page.mouse.move(to.x + 1, to.y + 1, { steps: 2 });
}

test.describe('Agents: screening question order', () => {
  test('arrows, insert and section picker; Save sends the order left on screen', async ({ app, page }) => {
    await app.goto('/roles');
    await page.getByRole('button', { name: 'Edit', exact: true }).first().click();
    await expect(questionInputs(page).first()).toBeVisible();
    const role = app.db.roles[0];
    const before = await questionTexts(page);
    expect(before).toEqual(role.screening_template.map((q) => q.question));
    await shot(page, '1-editor-open');

    // Inside a section: questions 2 and 3 are both Profile relevance, so they swap.
    await page.getByRole('button', { name: 'Move question 2 down' }).click();
    let now = await questionTexts(page);
    expect(now.slice(0, 3)).toEqual([before[0], before[2], before[1]]);
    await expect(page.getByRole('button', { name: 'Move question 3 down' })).toBeFocused();

    // At a boundary the first press joins the next section in place.
    await expect(page.getByRole('heading', { level: 4, name: 'Introduction' })).toHaveCount(1);
    await page.getByRole('button', { name: 'Move question 1 down' }).click();
    expect(await questionTexts(page)).toEqual(now);
    await expect(page.getByRole('heading', { level: 4, name: 'Introduction' })).toHaveCount(0);

    // A new question in the middle, focused, in that row's section.
    await page.getByRole('button', { name: 'Insert below question 2' }).click();
    await expect(questionInputs(page).nth(2)).toBeFocused();
    await page.keyboard.type('Which monitoring tools have you used in production?');
    now = await questionTexts(page);
    expect(now).toHaveLength(before.length + 1);
    expect(now[2]).toBe('Which monitoring tools have you used in production?');

    // The section picker changes the section where the row stands.
    const picker = page.getByRole('button', { name: /^Section for question 3\b/ });
    await picker.click();
    await page.getByRole('option', { name: 'Shift fit', exact: true }).click();
    await expect(page.getByRole('button', { name: /^Section for question 3\b/ })).toContainText('Shift fit');
    expect(await questionTexts(page)).toEqual(now);
    await shot(page, '2-after-arrows-insert-section');

    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect.poll(() => app.db.roles.find((r) => r.id === role.id)?.screening_template.map((q) => q.question)).toEqual(now);
    const saved = app.db.roles.find((r) => r.id === role.id)!.screening_template;
    const ids = saved.map((q) => q.id.toLowerCase());
    expect(new Set(ids).size, 'every saved question has its own id').toBe(ids.length);
    expect(saved[0].category).toBe('profile_relevance');
    expect(saved[2].category).toBe('shift_fit');
  });

  test('a real mouse drag: onto a card, onto the insertion line, and never into a text field', async ({ app, page }, testInfo) => {
    test.skip(testInfo.project.name === 'mobile', 'the drag grip is the mouse path; touch uses the arrows');
    await app.goto('/roles');
    await page.getByRole('button', { name: 'Edit', exact: true }).first().click();
    await expect(questionInputs(page).first()).toBeVisible();
    const role = app.db.roles[0];
    const before = await questionTexts(page);
    const cards = page.locator('[data-question-card]');
    const grips = page.locator('[data-drag-handle]');

    // 1. The third question, dropped on the upper half of the second card.
    await carry(page, grips.nth(2), cards.nth(1), 0.25);
    await expect(page.locator('[data-drop-indicator]')).toHaveCount(1);
    await shot(page, '3-dragging-line-shown');
    await page.mouse.up();
    let expected = [before[0], before[2], before[1], ...before.slice(3)];
    await expect.poll(() => questionTexts(page)).toEqual(expected);
    await expect(page.locator('[data-drop-indicator]')).toHaveCount(0);

    // 2. Released ON the insertion line, in the gap between two cards.
    await carry(page, grips.nth(0), cards.nth(2), 0.25);
    const line = page.locator('[data-drop-indicator]');
    await expect(line).toHaveCount(1);
    const onLine = await centre(line);
    await page.mouse.move(onLine.x, onLine.y, { steps: 4 });
    await page.mouse.move(onLine.x + 1, onLine.y, { steps: 2 });
    await expect(line).toHaveCount(1);
    await page.mouse.up();
    expected = [expected[1], expected[0], ...expected.slice(2)];
    await expect.poll(() => questionTexts(page)).toEqual(expected);

    // 3. Released over a text field: nothing is typed into it and nothing moves.
    const skills = page.getByRole('textbox', { name: /Required skills/ });
    const skillsBefore = await skills.inputValue();
    await carry(page, grips.nth(0), skills);
    await page.mouse.up();
    await expect(skills).toHaveValue(skillsBefore);
    expect(await questionTexts(page)).toEqual(expected);
    await expect(page.locator('[data-drop-indicator]')).toHaveCount(0);
    await shot(page, '4-after-drags');

    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect.poll(() => app.db.roles.find((r) => r.id === role.id)?.screening_template.map((q) => q.question)).toEqual(expected);
  });
});
