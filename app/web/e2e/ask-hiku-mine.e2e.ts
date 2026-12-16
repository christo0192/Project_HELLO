/**
 * Ask Hiku slice M (R71 items 3 to 5) offline, on desktop and at 390 px, axe STRICT on every state, no
 * sideways scroll on the phone, focus returning after every panel and dialog:
 *
 *   - off by default (as in production today): the page asks nothing of slice M;
 *   - "Needs you today": names, a source that could not be checked, Refresh; a failed read leaves the
 *     home page exactly as before;
 *   - Memory: add, edit, forget, the refused sentence, forget everything behind its confirmation;
 *   - My Hiku agents: create from a template, edit, copy, archive, restore and delete; "Use in a chat";
 *     the "@" menu from the keyboard; the agent shown on the chat and removed.
 *
 * Invented data only (fixtures/hiku-mine.ts).
 */
import type { Locator, Page, TestInfo } from '@playwright/test';
import { auditA11y } from './fixtures/axe';
import { expect, test, type AppHarness } from './fixtures/harness';
import { horizontalOverflow } from './fixtures/layout';
import { HIKU_SECOND_ID, enableHiku } from './fixtures/hiku';
import { enableHikuMine, seedAgent } from './fixtures/hiku-mine';

const CHAT = `/ask-hiku/${HIKU_SECOND_ID}`;
const REFUSED = "I don't keep hiring preferences about age, gender, religion, caste or similar. If one slips through, I still won't use it.";
const composer = (page: Page) => page.getByRole('textbox', { name: 'Message to Hiku' });
const MINE_PATHS = ['/api/hiku/attention', '/api/hiku/memories', '/api/hiku/my-agents', '/agent'];

/** Chromium logs a deliberate failed request itself. Clear only that line; anything else still fails the test. */
function forgetFailedResponse(app: AppHarness, status: number): void {
  const line = `Failed to load resource: the server responded with a status of ${status} `;
  const others = app.consoleErrors.filter((error) => !error.startsWith(line));
  app.consoleErrors.splice(0, app.consoleErrors.length, ...others);
}

async function strictAxe(app: AppHarness, testInfo: TestInfo, name: string) {
  await auditA11y(app.page, testInfo, name, { strict: true });
  if (testInfo.project.name === 'mobile') {
    expect(await horizontalOverflow(app.page), 'no sideways scroll at 390 px').toEqual({ overflowPx: 0, offenders: [] });
  }
}

/** Our own dropdown (never the browser's): open by its label, Escape closes the list only, then pick an option. */
async function pick(app: AppHarness, testInfo: TestInfo, panel: Locator, label: string, option: string, shot?: string) {
  const trigger = panel.getByRole('button', { name: new RegExp(`^${label}\\b`) });
  await trigger.click();
  await expect(panel.getByRole('listbox', { name: label })).toBeVisible();
  await app.page.keyboard.press('Escape');
  await expect(panel.getByRole('listbox', { name: label })).toHaveCount(0);
  await expect(panel, 'Escape closes the list, not the panel around it').toBeVisible();
  await trigger.click();
  if (shot) await strictAxe(app, testInfo, shot);
  await panel.getByRole('option', { name: option, exact: true }).click();
  await expect(trigger).toContainText(option);
}

async function openHome(app: AppHarness) {
  await app.goto('/ask-hiku');
  await expect(composer(app.page)).toBeVisible();
  await app.settle();
}

/** In a chat: the header button on desktop, the "More" menu's item on a phone. */
async function openFromChat(page: Page, testInfo: TestInfo, name: string) {
  if (testInfo.project.name === 'mobile') {
    await page.getByRole('button', { name: /^More actions/ }).click();
    await page.getByRole('menuitem', { name }).click();
  } else {
    await page.getByRole('button', { name }).click();
  }
}

async function openChat(app: AppHarness) {
  await app.goto(CHAT);
  await expect(app.page.getByRole('heading', { level: 1, name: 'Why did connect rate drop?' })).toBeVisible();
  await app.settle();
}

test.describe('slice M is off by default', () => {
  test.beforeEach(({ app }) => enableHiku(app.db));

  test('home and chat ask nothing of the attention list, memory or agents', async ({ app, page }) => {
    await openHome(app);
    await openChat(app);
    expect(app.calls.filter((c) => MINE_PATHS.some((p) => new URL(c.url).pathname.includes(p)))).toEqual([]);
    await expect(page.getByRole('button', { name: 'Memory' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'My Hiku agents' })).toHaveCount(0);
    app.expectHealthy();
  });
});

test.describe('slice M switched on (axe strict)', () => {
  test.beforeEach(({ app }) => {
    enableHiku(app.db);
    enableHikuMine(app.db);
  });

  test('Needs you today: names, a source that could not be checked, Refresh', async ({ app, page }, testInfo) => {
    await openHome(app);
    const block = page.getByRole('region', { name: 'Needs you today' });
    await expect(block).toBeVisible();
    await expect(block.getByText('Selects nobody has reviewed')).toBeVisible();
    await expect(block.getByText(/Aarav Example, Bela Example, Chirag Example, Divya Example, Esha Example, and 2 more/)).toBeVisible();
    await expect(block.getByText('Failed Ashby operations')).toBeVisible();
    await expect(block.getByText('could not check')).toBeVisible();
    // A zero is not news.
    await expect(block.getByText('Meet bookings today')).toHaveCount(0);
    await strictAxe(app, testInfo, 'ask-hiku-attention');
    const asked = app.db.hiku.mine.attentionAsked;
    await block.getByRole('button', { name: 'Refresh what needs you today' }).click();
    await expect.poll(() => app.db.hiku.mine.attentionAsked).toBe(asked + 1);
    app.expectHealthy();
  });

  test('a failed attention read leaves the home page as it was', async ({ app, page }) => {
    app.db.hiku.mine.attentionStatus = 500;
    await openHome(app);
    await expect.poll(() => app.db.hiku.mine.attentionAsked).toBeGreaterThan(0);
    await expect(page.getByRole('region', { name: 'Needs you today' })).toHaveCount(0);
    await expect(composer(page)).toBeVisible();
  });

  test('Memory: add, edit, the refused sentence, forget, forget everything; focus comes back', async ({ app, page }, testInfo) => {
    await openHome(app);
    const opener = page.getByRole('button', { name: 'Memory' });
    await opener.click();
    const panel = page.getByRole('dialog', { name: 'Memory' });
    await expect(panel.getByText('Nothing remembered yet.', { exact: false })).toBeVisible();
    await strictAxe(app, testInfo, 'ask-hiku-memory-empty');

    await panel.getByRole('button', { name: 'Add to memory' }).click();
    await panel.getByRole('textbox', { name: 'What to remember' }).fill('Always ask about notice period first');
    await pick(app, testInfo, panel, 'Kind', 'Job', 'ask-hiku-memory-kind-open');
    await pick(app, testInfo, panel, 'Kind', 'Preference');
    await panel.getByRole('button', { name: 'Save' }).click();
    await expect(panel.getByText('Always ask about notice period first')).toBeVisible();

    await panel.getByRole('button', { name: 'Add to memory' }).click();
    await panel.getByRole('textbox', { name: 'What to remember' }).fill('Only hire women for this role');
    await panel.getByRole('button', { name: 'Save' }).click();
    await expect(panel.getByRole('alert')).toHaveText(REFUSED);
    // The refusal is a deliberate 422.
    forgetFailedResponse(app, 422);
    await strictAxe(app, testInfo, 'ask-hiku-memory-refused');
    await panel.getByRole('button', { name: 'Cancel' }).click();

    await panel.getByRole('button', { name: 'Edit: Always ask about notice period first' }).click();
    await panel.getByRole('textbox', { name: 'What to remember' }).fill('Ask about notice period and current CTC');
    await panel.getByRole('button', { name: 'Save' }).click();
    await expect(panel.getByText('Ask about notice period and current CTC')).toBeVisible();
    await strictAxe(app, testInfo, 'ask-hiku-memory-list');

    await panel.getByRole('button', { name: 'Forget: Ask about notice period and current CTC' }).click();
    await expect(panel.getByText('Nothing remembered yet.', { exact: false })).toBeVisible();
    expect(app.db.hiku.mine.memories).toEqual([]);

    // Forget everything asks first, and focus goes back to its button.
    app.db.hiku.mine.memories.push({ id: '0202dddd-0000-4000-8000-000000000999', kind: 'note', subject: 'general', text: 'Lead with the split', created_at: 'x', updated_at: 'x' });
    await panel.getByRole('searchbox', { name: 'Search memory' }).fill('split');
    await expect(panel.getByText('Lead with the split')).toBeVisible();
    await panel.getByRole('button', { name: 'Forget everything' }).click();
    const confirm = page.getByRole('dialog', { name: 'Forget everything?' });
    await expect(confirm).toBeVisible();
    await strictAxe(app, testInfo, 'ask-hiku-memory-forget-all');
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(panel.getByRole('button', { name: 'Forget everything' })).toBeFocused();
    await panel.getByRole('button', { name: 'Forget everything' }).click();
    await page.getByRole('dialog', { name: 'Forget everything?' }).getByRole('button', { name: 'Forget everything' }).click();
    await expect.poll(() => app.db.hiku.mine.memories.length).toBe(0);
    await expect(page.getByRole('dialog', { name: 'Forget everything?' })).toHaveCount(0);

    await panel.getByRole('button', { name: 'Close' }).click();
    await expect(opener).toBeFocused();
    app.expectHealthy();
  });

  test('My Hiku agents: from a template, edit, copy, archive, restore, delete', async ({ app, page }, testInfo) => {
    await openHome(app);
    const opener = page.getByRole('button', { name: 'My Hiku agents' });
    await opener.click();
    const panel = page.getByRole('dialog', { name: 'My Hiku agents' });
    await expect(panel.getByText('No agents yet.', { exact: false })).toBeVisible();
    await strictAxe(app, testInfo, 'ask-hiku-agents-empty');

    await panel.getByRole('button', { name: /Interview brief/ }).click();
    await expect(panel.getByRole('textbox', { name: 'Name' })).toHaveValue('Interview brief');
    await strictAxe(app, testInfo, 'ask-hiku-agent-form');
    await panel.getByRole('button', { name: 'Save' }).click();
    await expect(panel.getByRole('button', { name: 'Use Interview brief' })).toBeVisible();

    await panel.getByRole('button', { name: 'Edit Interview brief' }).click();
    await panel.getByRole('textbox', { name: 'Name' }).fill('Interview brief, short');
    await pick(app, testInfo, panel, 'Answer style', 'Table');
    await pick(app, testInfo, panel, 'Icon', 'Compass');
    await pick(app, testInfo, panel, 'Colour', 'Violet', 'ask-hiku-agent-colour-open');
    await panel.getByRole('button', { name: 'Save' }).click();
    await expect(panel.getByRole('button', { name: 'Use Interview brief, short' })).toBeVisible();

    await panel.getByRole('button', { name: 'Copy Interview brief, short' }).click();
    await expect(panel.getByRole('button', { name: 'Use Interview brief, short (copy)' })).toBeVisible();
    await panel.getByRole('button', { name: 'Archive Interview brief, short (copy)' }).click();
    await expect(panel.getByRole('heading', { name: 'Archived' })).toBeVisible();
    await strictAxe(app, testInfo, 'ask-hiku-agents-list');
    await panel.getByRole('button', { name: 'Restore Interview brief, short (copy)' }).click();
    await expect(panel.getByRole('button', { name: 'Use Interview brief, short (copy)' })).toBeVisible();
    await panel.getByRole('button', { name: 'Archive Interview brief, short (copy)' }).click();
    await panel.getByRole('button', { name: 'Delete Interview brief, short (copy)' }).click();
    await expect(panel.getByRole('heading', { name: 'Archived' })).toHaveCount(0);
    expect(app.db.hiku.mine.agents.map((a) => a.name)).toEqual(['Interview brief, short']);

    await panel.getByRole('button', { name: 'Close' }).click();
    await expect(opener).toBeFocused();
    app.expectHealthy();
  });

  test('an agent picked from the list answers in the chat; the chip shows it and removes it', async ({ app, page }, testInfo) => {
    seedAgent(app.db, 'Weekly brief');
    await openChat(app);
    await openFromChat(page, testInfo, 'My Hiku agents');
    await page.getByRole('dialog', { name: 'My Hiku agents' }).getByRole('button', { name: 'Use Weekly brief' }).click();
    const chip = page.locator('[data-hiku-agent-chip]');
    await expect(chip).toContainText('Answering as');
    await expect(chip).toContainText('Weekly brief');
    expect(Object.values(app.db.hiku.mine.chatAgent)).toHaveLength(1);
    await strictAxe(app, testInfo, 'ask-hiku-agent-chip');
    await chip.getByRole('button', { name: 'Stop using Weekly brief in this chat' }).click();
    await expect(page.locator('[data-hiku-agent-chip]')).toHaveCount(0);
    expect(app.db.hiku.mine.chatAgent).toEqual({});
    app.expectHealthy();
  });

  test('the @ menu: arrows, Enter picks, Escape closes; named for a screen reader', async ({ app, page }, testInfo) => {
    seedAgent(app.db, 'Weekly brief');
    seedAgent(app.db, 'Compare these');
    await openChat(app);
    const box = composer(page);
    await box.click();
    await box.pressSequentially('show me @');
    const list = page.getByRole('listbox', { name: 'Choose one of your agents. Enter picks, Escape closes.' });
    await expect(list).toBeVisible();
    await expect(box).toHaveAttribute('aria-controls', /.+/);
    await strictAxe(app, testInfo, 'ask-hiku-mention');
    await box.press('ArrowDown');
    const active = await box.getAttribute('aria-activedescendant');
    expect(active).toBeTruthy();
    await expect(page.locator(`[id="${active}"]`)).toHaveAttribute('aria-selected', 'true');
    await box.press('Escape');
    await expect(list).toHaveCount(0);
    await box.pressSequentially('W');
    await expect(page.getByRole('option', { name: 'Weekly brief' })).toBeVisible();
    await box.press('Enter');
    await expect(page.locator('[data-hiku-agent-chip]')).toContainText('Weekly brief');
    await expect(box).toHaveValue('show me ');
    // Picking sent nothing.
    expect(app.db.hiku.sent).toEqual([]);
    app.expectHealthy();
  });
});
