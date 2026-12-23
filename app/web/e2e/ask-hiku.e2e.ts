/**
 * Ask Hiku (M047 S5, design 8.3-8.4): the chat page offline, every state, axe STRICT on each.
 *
 *   - Off by default: the harness user has no `hiku` on /api/me, so there is no nav item and `/ask-hiku`
 *     behaves as before the chat existed (the catch-all: signed in, the dashboard; signed out, the 404
 *     page), and no Hiku endpoint is asked.
 *   - On (`enableHiku`): both catalogued routes, every card, the running-turn status lines, the limit,
 *     halted and sign-in states, an error reply, an empty list, the phone slide-overs, deleting and renaming a chat,
 *     and one flow: send, draft card, confirmation card, confirm, the confirmation turn's message.
 *   - The reports slice, against server-shaped data (src/test/hikuServerFixtures.ts): the report card's
 *     table, its CSV download and its print view (and a print view's 404); the digest card; the morning
 *     digest switch; the go-live card for a resumed job; an `already_done` confirm.
 *
 * `HIKU_SHOTS_DIR=<dir>` also writes one screenshot per state and project (viewport only; a card's own
 * shot is the whole card).
 */
import path from 'node:path';
import { test as base, type Locator, type Page, type TestInfo } from '@playwright/test';
import { auditA11y } from './fixtures/axe';
import { openRoute } from './fixtures/flows';
import { expect, installHarness, reportHarness, test, type AppHarness } from './fixtures/harness';
import { horizontalOverflow } from './fixtures/layout';
import { ROUTES } from './fixtures/routes';
import { serverGoLiveCard, serverHaltCard, serverPauseCard, serverResumeCard, DIALLER, PAUSE } from '../src/test/hikuServerFixtures';
import { GO_LIVE, HIKU_CONFIRM_CARD, HIKU_CONVERSATION_ID, HIKU_REPORT_CARD, HIKU_REPORT_ID, HIKU_SECOND_ID, enableHiku } from './fixtures/hiku';
import type { HikuMessage, HikuPendingCard } from '../src/lib/hiku/types';
import { FROZEN_NOW_MS } from './fixtures/env';

const SHOTS = process.env.HIKU_SHOTS_DIR;

async function shot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  if (!SHOTS) return;
  await page.screenshot({ path: path.join(SHOTS, `${name}-${testInfo.project.name}.png`), animations: 'disabled', caret: 'hide' });
}

/**
 * The whole of one card, however tall. The chat scrolls inside its own box, so a card taller than the
 * window is drawn whole only in a window tall enough to hold it: the window grows for the shot, then
 * goes back.
 */
async function cardShot(locator: Locator, testInfo: TestInfo, name: string): Promise<void> {
  if (!SHOTS) return;
  const page = locator.page();
  const before = page.viewportSize();
  const box = await locator.boundingBox();
  if (before && box && box.height > before.height - 200) await page.setViewportSize({ width: before.width, height: Math.ceil(box.height) + 400 });
  await locator.scrollIntoViewIfNeeded();
  await locator.screenshot({ path: path.join(SHOTS, `${name}-${testInfo.project.name}.png`), animations: 'disabled', caret: 'hide' });
  if (before) await page.setViewportSize(before);
}

const GO_LIVE_TITLE = GO_LIVE.enableTitle;

const route = (name: string) => {
  const found = ROUTES.find((r) => r.name === name);
  if (!found) throw new Error(`no route ${name}`);
  return found;
};

const CHAT = `/ask-hiku/${HIKU_CONVERSATION_ID}`;
const composer = (page: Page) => page.getByRole('textbox', { name: 'Message to Hiku' });

async function openChat(app: AppHarness, path = CHAT, heading = 'Senior Backend Engineer screening') {
  await app.goto(path);
  await expect(app.page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
  await app.settle();
}

async function strictAxe(app: AppHarness, testInfo: TestInfo, name: string) {
  await auditA11y(app.page, testInfo, name, { strict: true });
  if (testInfo.project.name === 'mobile') {
    expect(await horizontalOverflow(app.page), 'no sideways scroll at 390 px').toEqual({ overflowPx: 0, offenders: [] });
  }
}

const at = new Date(FROZEN_NOW_MS).toISOString();
const hikuText = (id: string, seq: number, body: string, turn = 'turn-sent'): HikuMessage => ({
  id, seq, author: 'hiku', kind: 'text', body, card: null, turn_id: turn, created_at: at,
});

test.describe('Ask Hiku is off unless /api/me says so (signed in)', () => {
  test('no nav item; /ask-hiku goes to the dashboard as any unknown path does; nothing of Hiku is asked', async ({ app, page }) => {
    await app.goto('/dashboard');
    if (await page.getByRole('button', { name: 'Open navigation menu' }).isVisible()) {
      await page.getByRole('button', { name: 'Open navigation menu' }).click();
    }
    const nav = page.getByRole('navigation', { name: 'Main navigation' });
    await expect(nav.getByRole('link', { name: 'Dashboard' })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Ask Hiku' })).toHaveCount(0);
    await app.goto(`/ask-hiku/${HIKU_CONVERSATION_ID}`);
    await expect(page).toHaveURL(/\/dashboard$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeVisible();
    expect(app.calls.filter((c) => c.url.includes('/api/hiku'))).toEqual([]);
    app.expectHealthy();
  });

  test('a viewer with hiku true is treated the same', async ({ app, page }) => {
    app.db.me = { ...app.db.me, role: 'viewer', hiku: true };
    await app.goto('/ask-hiku');
    await expect(page).toHaveURL(/\/dashboard$/);
    expect(app.calls.filter((c) => c.url.includes('/api/hiku'))).toEqual([]);
  });
});

const signedOut = base.extend<{ out: AppHarness }>({
  out: async ({ page }, provide, testInfo) => {
    const harness = await installHarness(page, testInfo, { signedIn: false });
    await provide(harness);
    await reportHarness(harness, testInfo);
  },
});

signedOut('signed out: /ask-hiku is the 404 page, as any unknown path, not the sign-in page', async ({ out, page }) => {
  await out.goto('/ask-hiku');
  await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe('/ask-hiku');
  expect(out.calls.filter((c) => c.url.includes('/api/hiku'))).toEqual([]);
  out.expectHealthy();
});

test.describe('Ask Hiku states (axe strict)', () => {
  test.beforeEach(({ app }) => enableHiku(app.db));

  test('JD upload: the attach control, the uploading state, then the notice with the name and the progress lines', async ({ app, page }, testInfo) => {
    app.db.hiku.uploadName = 'Web Engineer JD.txt';
    await openChat(app, `/ask-hiku/${HIKU_SECOND_ID}`, 'Why did connect rate drop?');
    const attach = page.getByRole('button', { name: /\+ Attach a JD/ });
    await expect(attach).toBeVisible();
    await expect(attach).not.toHaveAttribute('aria-disabled');
    await strictAxe(app, testInfo, 'ask-hiku-attach-control');
    await shot(page, testInfo, 'ask-hiku-attach-control');

    // Hold the upload until the busy state has been checked.
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/api/hiku/conversations/*/attachments', async (route) => {
      if (route.request().method() === 'POST') await gate;
      await route.fallback();
    });
    await attach.focus();
    await page.locator('input[data-hiku-attach-input]').setInputFiles({ name: 'Web Engineer JD.txt', mimeType: 'text/plain', buffer: Buffer.from('Web Engineer. Go, PostgreSQL.') });
    await expect(page.getByText('Uploading Web Engineer JD.txt…').first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Cancel upload' })).toBeVisible();
    // The focused Attach button was replaced: focus is on Cancel, not lost to the page.
    await expect(page.getByRole('button', { name: 'Cancel upload' })).toBeFocused();
    await expect(page.locator('[data-hiku-upload-status]')).toHaveText('Uploading Web Engineer JD.txt…');
    await strictAxe(app, testInfo, 'ask-hiku-uploading');
    await shot(page, testInfo, 'ask-hiku-uploading');
    release();

    const notice = page.locator('[data-hiku-card="attachment"]');
    await expect(notice).toContainText('Web Engineer JD.txt');
    await expect(notice).toContainText('1,834 characters');
    await expect(notice).toContainText("Upload job descriptions only: don't add candidate files here.");
    expect(app.db.hiku.uploads).toEqual([HIKU_SECOND_ID]);
    await expect(page.locator('[data-hiku-upload-status]')).toHaveText('Uploaded Web Engineer JD.txt.');
    await expect(page.getByRole('button', { name: /\+ Attach a JD/ })).toBeFocused();
    // One Open in Agents for the page: the header's.
    await expect(page.getByRole('link', { name: 'Open in Agents' })).toHaveCount(1);
    if (testInfo.project.name === 'mobile') await page.getByRole('button', { name: 'Setup progress' }).click();
    const rail = page.getByRole('navigation', { name: 'Setup progress' });
    await expect(rail.getByText('7 saved')).toBeVisible();
    await expect(rail.getByText('Default scorecard')).toBeVisible();
    if (testInfo.project.name === 'mobile') await page.getByRole('dialog', { name: 'Setup progress' }).getByRole('button', { name: 'Close' }).click();
    await notice.scrollIntoViewIfNeeded();
    await strictAxe(app, testInfo, 'ask-hiku-attachment-notice');
    await shot(page, testInfo, 'ask-hiku-attachment-notice');
    app.expectHealthy();
  });

  test('JD upload per chat: an upload in one chat does not follow the person into another', async ({ app, page }, testInfo) => {
    app.db.hiku.uploadName = 'jd.pdf';
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/api/hiku/conversations/*/attachments', async (route) => {
      if (route.request().method() === 'POST') await gate;
      await route.fallback();
    });
    await openChat(app, `/ask-hiku/${HIKU_SECOND_ID}`, 'Why did connect rate drop?');
    await page.locator('input[data-hiku-attach-input]').setInputFiles({ name: 'jd.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 x') });
    await expect(page.getByRole('button', { name: 'Cancel upload' })).toBeVisible();
    // Open the other chat (the list is a slide-over on a phone).
    if (testInfo.project.name === 'mobile') await page.getByRole('button', { name: 'Chats' }).click();
    await page.getByRole('link', { name: /Senior Backend Engineer screening/ }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Senior Backend Engineer screening' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Cancel upload' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /\+ Attach a JD/ })).not.toHaveAttribute('aria-disabled', 'true');
    await strictAxe(app, testInfo, 'ask-hiku-upload-other-chat');
    // Back to the first chat: its upload is still there; let it finish.
    await page.goBack();
    await expect(page.getByRole('heading', { level: 1, name: 'Why did connect rate drop?' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Cancel upload' })).toBeVisible();
    release();
    await expect(page.locator('[data-hiku-card="attachment"]')).toContainText('jd.pdf');
    app.expectHealthy();
  });

  test('JD upload refused: a wrong type before any request, then a server refusal, each with its sentence', async ({ app, page }, testInfo) => {
    await openChat(app, `/ask-hiku/${HIKU_SECOND_ID}`, 'Why did connect rate drop?');
    await page.locator('input[data-hiku-attach-input]').setInputFiles({ name: 'candidate.png', mimeType: 'image/png', buffer: Buffer.from('x') });
    await expect(page.getByRole('alert')).toHaveText('I can read PDF, Word (.docx) or plain text files up to 10 MB.');
    expect(app.db.hiku.uploads).toEqual([]);
    await strictAxe(app, testInfo, 'ask-hiku-upload-error');
    await shot(page, testInfo, 'ask-hiku-upload-error');
    app.db.hiku.uploadRefusal = { status: 422, code: 'not_clean', reason: 'infected', message: "That file didn't pass the virus check, so I didn't keep it." };
    await page.locator('input[data-hiku-attach-input]').setInputFiles({ name: 'jd.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 x') });
    await expect(page.getByRole('alert')).toHaveText("That file didn't pass the virus check, so I didn't keep it.");
    expect(app.db.hiku.uploads).toEqual([HIKU_SECOND_ID]);
    // The browser logs the 422 itself.
    app.consoleErrors.splice(0, app.consoleErrors.length, ...app.consoleErrors.filter((e) => !/status of 422/.test(e)));
    app.expectHealthy();
  });

  test('confirm: the outcome is unknown at first, then the next poll settles it to executed', async ({ app, page }, testInfo) => {
    const sentence = "I couldn't tell yet whether that went through. I'll check before doing anything else.";
    app.db.hiku.confirmStatus = 'unknown';
    // The confirmation turn reports nothing for a few polls, then the card comes back settled.
    const settled: HikuPendingCard = { ...(app.db.hiku.details[HIKU_CONVERSATION_ID].pending_action as HikuPendingCard), state: 'executed' };
    app.db.hiku.afterDecision.push(
      ...Array.from({ length: 3 }, () => ({ events: [{ type: 'status' as const, status: { kind: 'thinking' as const } }] })),
      {
        events: [
          { type: 'message', message: { id: 'u1', seq: 15, author: 'hiku', kind: 'card', body: null, card: settled, turn_id: 'turn-confirmation', created_at: at } },
          { type: 'turn_end', turn_id: 'turn-confirmation', state: 'done' },
        ],
      },
    );
    await openChat(app);
    // The settle brings the card again as a new message: follow the first one.
    const card = page.getByRole('region', { name: GO_LIVE_TITLE }).first();
    await card.getByRole('button', { name: 'Go live' }).click();
    await expect(card.getByRole('status')).toHaveText(sentence);
    await expect(card.getByRole('button')).toHaveCount(0);
    await expect(card).toHaveAttribute('data-hiku-card-state', 'unknown');
    await strictAxe(app, testInfo, 'ask-hiku-confirm-unknown');
    await card.scrollIntoViewIfNeeded();
    await shot(page, testInfo, 'ask-hiku-confirm-unknown');
    await expect(card.getByRole('status')).toHaveText('Done.', { timeout: 15_000 });
    await expect(card).toHaveAttribute('data-hiku-card-state', 'executed');
    await expect(page.locator(`#${'hiku-card-'}${app.db.hiku.decided[0]?.actionId ?? ''}`)).toHaveCount(1);
    expect(app.db.hiku.decided).toEqual([{ actionId: expect.any(String), decision: 'confirm', body: { preview_hash: HIKU_CONFIRM_CARD.preview_hash } }]);
    app.expectHealthy();
  });

  for (const name of ['ask-hiku-home', 'ask-hiku-chat']) {
    test(`route ${name}`, async ({ app }, testInfo) => {
      await openRoute(app, route(name));
      await strictAxe(app, testInfo, name);
      await shot(app.page, testInfo, name);
      app.expectHealthy();
    });
  }

  test('the chat holds every card, the nav item is current, an open card means no status line, and an idle chat does not poll', async ({ app, page }, testInfo) => {
    await openChat(app);
    for (const region of ['Asha · backend screens', 'Test call · 6 min 12 s', HIKU_REPORT_CARD.title, GO_LIVE_TITLE]) {
      await expect(page.getByRole('region', { name: region })).toBeVisible();
    }
    await expect(page.locator('[data-hiku-card="digest"]')).toBeVisible();
    await expect(page.getByText('Expires in 9:12')).toBeVisible();
    await expect(page.getByRole('checkbox')).toHaveCount(0);
    await expect(page.getByText('Sending a message puts this card aside')).toBeVisible();
    await expect(page.locator('[data-hiku-working]')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0);
    await expect(page.getByText('Hiku drafts freely. Anything that goes live waits for your confirmation.')).toBeVisible();
    await expect(page.locator('[data-candidate-chip]')).toHaveText('Meera Iyer');
    // R68: the chip is a link to the candidate's page, reachable by keyboard.
    await expect(page.locator('[data-candidate-chip]')).toHaveAttribute('href', /\/candidates\/[0-9a-f-]{36}$/);
    await page.locator('[data-candidate-chip]').focus();
    await expect(page.locator('[data-candidate-chip]')).toBeFocused();
    expect(app.calls.filter((c) => c.url.includes('/events'))).toEqual([]);
    if (testInfo.project.name === 'desktop') {
      await expect(page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Ask Hiku' })).toHaveAttribute('aria-current', 'page');
      await expect(page.getByRole('navigation', { name: 'Setup progress' }).locator('[aria-current="step"]')).toContainText('Go live in Ashby');
    }
    app.expectHealthy();
  });

  // The working row (R70): playful words while thinking, the server's label for a tool, the queue line
  // still. The page's status region says "Hiku is working" (the queue line when queued).
  const RUNNING: Array<[string, { kind: 'thinking' } | { kind: 'tool'; label: string } | { kind: 'queued'; position: number; text: string }, string | null, string, string]> = [
    ['thinking', { kind: 'thinking' }, null, 'words', 'Hiku is working'],
    ['tool-running', { kind: 'tool', label: 'Reading the agents' }, 'Reading the agents', 'label', 'Hiku is working'],
    ['queued', { kind: 'queued', position: 2, text: "You're 2nd in line" }, "You're 2nd in line", 'queued', "You're 2nd in line"],
  ];
  for (const [name, status, text, mode, spoken] of RUNNING) {
    test(`a running turn: ${name}`, async ({ app, page }, testInfo) => {
      const chat = app.db.hiku.details[HIKU_SECOND_ID];
      chat.turn = { id: 'turn-run', state: 'running', status };
      app.db.hiku.events.push(...Array.from({ length: 4 }, () => ({ events: [{ type: 'status' as const, status }] })));
      await openChat(app, `/ask-hiku/${HIKU_SECOND_ID}`, 'Why did connect rate drop?');
      const row = page.locator('[data-hiku-working]');
      await expect(row).toBeVisible();
      await expect(row).toHaveAttribute('data-mode', mode);
      await expect(row).toHaveAttribute('aria-hidden', 'true');
      if (text) await expect(row.locator('[data-hiku-working-text]')).toHaveText(text);
      else await expect(row.locator('[data-hiku-working-text]')).toHaveText(/…$/);
      await expect(page.locator('[data-hiku-working-status]')).toHaveText(spoken);
      await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible();
      await strictAxe(app, testInfo, `ask-hiku-${name}`);
      await shot(page, testInfo, `ask-hiku-${name}`);
      app.expectHealthy();
    });
  }

  const BLOCKED: Array<[string, (app: AppHarness) => void, string]> = [
    ['limit-reached', (app) => (app.db.hiku.health.today = { steps_used: 100, steps_limit: 100, usd_used: 2, usd_limit: 5 }), "You've used today's Hiku allowance. It resets at midnight IST. Everything else in HIKU still works."],
    ['usage-limit', (app) => (app.db.hiku.health.allowance.utilization = 0.97), 'The Claude subscription Hiku uses has hit its usage limit. Try again later; the Agents and Live Jobs pages still work.'],
    ['halted', (app) => (app.db.hiku.health.halted = true), 'Hiku is switched off right now.'],
    ['login-expired', (app) => (app.db.hiku.health.login_state = 'expired'), "Hiku can't think right now: the Claude sign-in on the server has expired or is no longer valid. An admin needs to renew it. Nothing was changed."],
  ];
  for (const [name, setup, text] of BLOCKED) {
    test(`blocked: ${name}`, async ({ app, page }, testInfo) => {
      setup(app);
      await openChat(app);
      await expect(page.getByRole('status').filter({ hasText: text })).toBeVisible();
      // Said once on screen; the box keeps it only as its (hidden) description.
      const shown = await page.evaluate(
        (t) => [...document.querySelectorAll('body *')].filter((el) => el.children.length === 0 && el.textContent?.trim() === t && !el.closest('.sr-only')).length,
        text,
      );
      expect(shown, 'the block sentence is shown once on screen').toBe(1);
      await expect(composer(page)).toBeDisabled();
      await expect(composer(page)).toHaveAccessibleDescription(text);
      await strictAxe(app, testInfo, `ask-hiku-${name}`);
      await shot(page, testInfo, `ask-hiku-${name}`);
      app.expectHealthy();
    });
  }

  test('an error reply shows the server sentence with Try again', async ({ app, page }, testInfo) => {
    const chat = app.db.hiku.details[HIKU_SECOND_ID];
    chat.messages.push({ ...hikuText('hm-err', 3, 'Something went wrong on my side. Nothing was changed.', 'turn-x'), kind: 'error' });
    chat.last_seq = 3;
    chat.turn = { id: 'turn-x', state: 'failed', status: null };
    await openChat(app, `/ask-hiku/${HIKU_SECOND_ID}`, 'Why did connect rate drop?');
    await expect(page.getByText('Something went wrong on my side. Nothing was changed.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
    await strictAxe(app, testInfo, 'ask-hiku-error');
    await shot(page, testInfo, 'ask-hiku-error');
    app.expectHealthy();
  });

  test('empty: no chats yet', async ({ app, page }, testInfo) => {
    app.db.hiku.conversations = [];
    await app.goto('/ask-hiku');
    await expect(page.getByRole('heading', { level: 1, name: 'What do you need?' })).toBeVisible();
    await expect(page.getByText('No chats yet.')).toBeVisible();
    await strictAxe(app, testInfo, 'ask-hiku-empty');
    await shot(page, testInfo, 'ask-hiku-empty');
    app.expectHealthy();
  });

  test('phone: the chat list and the progress panel are slide-overs', async ({ app, page }, testInfo) => {
    test.skip(testInfo.project.name !== 'mobile', 'phone layout');
    await openChat(app);
    await page.getByRole('button', { name: 'Chats' }).click();
    const chats = page.getByRole('dialog', { name: 'Chats' });
    await expect(chats.getByRole('link', { name: /Why did connect rate drop\?/ })).toBeVisible();
    await strictAxe(app, testInfo, 'ask-hiku-phone-chats');
    await shot(page, testInfo, 'ask-hiku-phone-chats');
    await chats.getByRole('button', { name: 'Close' }).click();
    await page.getByRole('button', { name: 'Setup progress' }).click();
    const progress = page.getByRole('dialog', { name: 'Setup progress' });
    await expect(progress.getByText('What Hiku has done')).toBeVisible();
    await strictAxe(app, testInfo, 'ask-hiku-phone-progress');
    await shot(page, testInfo, 'ask-hiku-phone-progress');
    app.expectHealthy();
  });

  test('delete: the header menu, a plain confirm step, and the chat leaves the list (hidden, never removed)', async ({ app, page }, testInfo) => {
    await openChat(app, `/ask-hiku/${HIKU_SECOND_ID}`, 'Why did connect rate drop?');
    await page.getByRole('button', { name: /^More actions for Why did connect rate drop\?/ }).click();
    await page.getByRole('menuitem', { name: 'Delete chat' }).click();
    const dialog = page.getByRole('dialog', { name: 'Delete this chat?' });
    await expect(dialog.getByText(/It leaves your chat list and cannot be opened again/)).toBeVisible();
    await strictAxe(app, testInfo, 'ask-hiku-delete-confirm');
    await shot(page, testInfo, 'ask-hiku-delete-confirm');
    await dialog.getByRole('button', { name: 'Delete chat' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'What do you need?' })).toBeVisible();
    expect(app.db.hiku.deleted).toEqual([HIKU_SECOND_ID]);
    await expect(page.getByRole('link', { name: /Why did connect rate drop\?/ })).toHaveCount(0);
    // The page asked for nothing of the deleted chat on its way out: no 404 in the console.
    await app.settle();
    expect(app.consoleErrors).toEqual([]);
    // Its address now shows the not-found state, with a way on. The one read of it that says so is a 404 the
    // browser logs itself; that (and only that) is expected here.
    await app.goto(`/ask-hiku/${HIKU_SECOND_ID}`);
    await expect(page.getByRole('heading', { level: 1, name: 'This chat is not available' })).toBeVisible();
    const logged = app.consoleErrors.splice(0, app.consoleErrors.length);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatch(/status of 404/);
    await shot(page, testInfo, 'ask-hiku-deleted');
    app.expectHealthy();
  });

  test('rename: from the title, Enter saves, the list and the header show the new name', async ({ app, page }, testInfo) => {
    await openChat(app, `/ask-hiku/${HIKU_SECOND_ID}`, 'Why did connect rate drop?');
    await page.getByRole('button', { name: 'Rename chat' }).click();
    const dialog = page.getByRole('dialog', { name: 'Rename this chat' });
    const box = dialog.getByRole('textbox', { name: 'Chat name' });
    await expect(box).toBeFocused();
    await strictAxe(app, testInfo, 'ask-hiku-rename');
    await box.fill('Connect rate, week 36');
    await box.press('Enter');
    await expect(page.getByRole('heading', { level: 1, name: 'Connect rate, week 36' })).toBeVisible();
    // On a phone the list is a slide-over; its row is checked on the wide layout.
    if (testInfo.project.name !== 'mobile') await expect(page.getByRole('link', { name: /Connect rate, week 36/ })).toBeVisible();
    expect(app.db.hiku.renamed).toEqual([{ conversationId: HIKU_SECOND_ID, title: 'Connect rate, week 36' }]);
    app.expectHealthy();
  });

  test('reply feedback: thumbs under the reply, "not helpful" offers a note, a reload keeps it, a refusal goes back with a sentence', async ({ app, page }, testInfo) => {
    await openChat(app, `/ask-hiku/${HIKU_SECOND_ID}`, 'Why did connect rate drop?');
    const helpful = page.getByRole('button', { name: 'Mark this reply as helpful' });
    const notHelpful = page.getByRole('button', { name: 'Mark this reply as not helpful' });
    await expect(helpful).toHaveAttribute('aria-pressed', 'false');
    // The one sentence about where a rating goes is in plain sight, and the group is described by it.
    const disclosure = 'Your rating, with this question and answer, is shared with HIKU admins to improve Hiku.';
    await expect(page.getByText(disclosure).first()).toBeVisible();
    await expect(page.getByRole('group', { name: 'Rate this reply' })).toHaveAccessibleDescription(disclosure);
    await strictAxe(app, testInfo, 'ask-hiku-reply-feedback');
    await shot(page, testInfo, 'ask-hiku-reply-feedback');

    // Not helpful: stored at once; the note box takes focus and is optional.
    await notHelpful.click();
    await expect(notHelpful).toHaveAttribute('aria-pressed', 'true');
    const note = page.getByRole('textbox', { name: 'What was wrong?' });
    await expect(note).toBeFocused();
    expect(app.db.hiku.rated).toEqual([{ conversationId: HIKU_SECOND_ID, messageId: 'hm-2', action: 'set', rating: 'down' }]);
    await strictAxe(app, testInfo, 'ask-hiku-reply-note');
    await note.fill('It named the wrong week.');
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(note).toHaveCount(0);
    expect(app.db.hiku.rated.at(-1)).toEqual({ conversationId: HIKU_SECOND_ID, messageId: 'hm-2', action: 'set', rating: 'down', note: 'It named the wrong week.' });

    // A reload shows the rating again, without the note box.
    await app.goto(`/ask-hiku/${HIKU_SECOND_ID}`);
    await expect(page.getByRole('heading', { level: 1, name: 'Why did connect rate drop?' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Mark this reply as not helpful' })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('textbox', { name: 'What was wrong?' })).toHaveCount(0);

    // The other thumb switches it; pressing it again takes it back.
    await page.getByRole('button', { name: 'Mark this reply as helpful' }).click();
    await expect(page.getByRole('button', { name: 'Mark this reply as helpful' })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('button', { name: 'Mark this reply as not helpful' })).toHaveAttribute('aria-pressed', 'false');
    await page.getByRole('button', { name: 'Mark this reply as helpful' }).click();
    await expect(page.getByRole('button', { name: 'Mark this reply as helpful' })).toHaveAttribute('aria-pressed', 'false');
    expect(app.db.hiku.rated.at(-1)).toEqual({ conversationId: HIKU_SECOND_ID, messageId: 'hm-2', action: 'clear' });

    // A refusal puts the thumb back and says so in plain words.
    app.db.hiku.ratingRefusal = { status: 500, code: 'hiku_error' };
    await page.getByRole('button', { name: 'Mark this reply as helpful' }).click();
    await expect(page.getByText('Your rating was not saved. Try again.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Mark this reply as helpful' })).toHaveAttribute('aria-pressed', 'false');
    // The browser logs the 500 itself.
    app.consoleErrors.splice(0, app.consoleErrors.length, ...app.consoleErrors.filter((e) => !/status of 500/.test(e)));
    app.expectHealthy();
  });

  test('the right panel is for agent set-up only: none in a question chat, there in the set-up chat', async ({ app, page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'the inline panel is the wide layout');
    await openChat(app, `/ask-hiku/${HIKU_SECOND_ID}`, 'Why did connect rate drop?');
    await expect(page.getByRole('navigation', { name: 'Setup progress' })).toHaveCount(0);
    await expect(page.getByText('What Hiku has done')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Setup progress' })).toHaveCount(0);
    await openChat(app);
    await expect(page.getByRole('navigation', { name: 'Setup progress' })).toBeVisible();
    await expect(page.getByText('What Hiku has done')).toBeVisible();
    app.expectHealthy();
  });

  test('flow: send, draft card, confirmation card, confirm, the confirmation turn reports', async ({ app, page }, testInfo) => {
    const expires = new Date(FROZEN_NOW_MS + 10 * 60_000).toISOString();
    const flowCard: HikuPendingCard = {
      id: 'act-flow', tool: 'ashby.enable_mapping', label: 'Go live', state: 'pending', preview_hash: 'sha256:flow', expires_at: expires,
      preview: { title: 'Ready to go live', facts: [{ label: 'Ashby job', value: 'Web Engineer' }] },
    };
    app.db.hiku.afterSend.push(
      { events: [{ type: 'status', status: { kind: 'tool', label: 'Reading the agents' } }] },
      {
        events: [
          { type: 'message', message: hikuText('f1', 4, 'Here is the draft.') },
          {
            type: 'message',
            message: {
              id: 'f2', seq: 5, author: 'hiku', kind: 'card', body: null, turn_id: 'turn-sent', created_at: at,
              card: {
                type: 'agent_draft', role_id: 'r-new', agent_name: 'Kiran · web screens', subtitle: 'Christy · TA screening · Warm call · Web Engineer',
                status: 'draft', question_count: 2, questions: [{ text: 'What did you ship last?' }, { text: 'When could you start?' }],
              },
            },
          },
          { type: 'message', message: { id: 'f3', seq: 6, author: 'hiku', kind: 'card', body: null, turn_id: 'turn-sent', created_at: at, card: flowCard } },
          { type: 'turn_end', turn_id: 'turn-sent', state: 'awaiting_confirmation' },
        ],
      },
    );
    app.db.hiku.afterDecision.push({
      events: [
        { type: 'message', message: hikuText('f4', 7, 'Done: the Web Engineer job is live.', 'turn-confirmation') },
        { type: 'turn_end', turn_id: 'turn-confirmation', state: 'done' },
      ],
    });
    await openChat(app, `/ask-hiku/${HIKU_SECOND_ID}`, 'Why did connect rate drop?');
    await composer(page).fill('Set up a web engineer agent and put it live.');
    await composer(page).press('Enter');
    await expect(page.getByRole('article', { name: 'You said' }).filter({ hasText: 'Set up a web engineer agent' })).toHaveCount(1);
    const card = page.getByRole('region', { name: 'Ready to go live' });
    await expect(card).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('region', { name: 'Kiran · web screens' })).toBeVisible();
    await expect(card.getByRole('heading', { name: 'Ready to go live' })).toBeFocused();
    await expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0);
    await strictAxe(app, testInfo, 'ask-hiku-awaiting-confirmation');
    await shot(page, testInfo, 'ask-hiku-awaiting-confirmation');
    await card.getByRole('button', { name: 'Go live' }).click();
    await expect(card.getByRole('status')).toHaveText('Done.');
    await expect(card.getByRole('heading', { name: 'Ready to go live' })).toBeFocused();
    await expect(page.getByText('Done: the Web Engineer job is live.')).toBeVisible({ timeout: 10_000 });
    expect(app.db.hiku.sent).toHaveLength(1);
    expect(app.db.hiku.decided).toEqual([{ actionId: 'act-flow', decision: 'confirm', body: { preview_hash: 'sha256:flow' } }]);
    await strictAxe(app, testInfo, 'ask-hiku-confirmed');
    await shot(page, testInfo, 'ask-hiku-confirmed');
    app.expectHealthy();
  });

  test('report card: the table, Download CSV under the server file name, then the print view', async ({ app, page }, testInfo) => {
    await openChat(app);
    const card = page.getByRole('region', { name: HIKU_REPORT_CARD.title });
    await card.scrollIntoViewIfNeeded();
    await expect(card.getByText(HIKU_REPORT_CARD.scope)).toBeVisible();
    await expect(card.getByText('These figures use IST days.')).toBeVisible();
    await expect(card.getByText('Data as of 2026-12-14 09:30 (IST)')).toBeVisible();
    await expect(card.getByText('Data as of: not available')).toBeVisible();
    const funnel = card.getByRole('table', { name: 'Screening funnel' });
    await expect(funnel.getByRole('rowheader', { name: 'Reached, of dialled' })).toBeVisible();
    await expect(funnel.getByRole('cell', { name: '61.0% (73 of 120)' })).toBeVisible();
    await expect(card.getByRole('table', { name: 'Pipeline and verdicts' }).getByRole('cell', { name: '1,240' })).toHaveCSS('text-align', 'right');
    await strictAxe(app, testInfo, 'ask-hiku-report-card');
    await cardShot(card, testInfo, 'ask-hiku-report-card');

    const download = page.waitForEvent('download');
    await card.getByRole('button', { name: 'Download CSV' }).click();
    expect((await download).suggestedFilename()).toBe(`hiku-report-${HIKU_REPORT_ID}.csv`);
    await expect(card.getByRole('alert')).toHaveCount(0);

    await card.getByRole('link', { name: 'Print view' }).click();
    await expect(page).toHaveURL(new RegExp(`/ask-hiku/reports/${HIKU_REPORT_ID}/print$`));
    await expect(page.getByRole('heading', { level: 1, name: HIKU_REPORT_CARD.title })).toBeVisible();
    await expect(page.getByText('Prepared by HIKU on 2026-12-14 09:35 (IST) from HIKU data you may see.')).toBeVisible();
    await expect(page.getByRole('heading', { level: 2, name: 'Screening funnel' })).toBeVisible();
    await expect(page.getByText('Figures are counts from HIKU. Rates show the two counts they come from.')).toBeVisible();
    // No app shell: no main navigation, no Ask Hiku header.
    await expect(page.getByRole('navigation', { name: 'Main navigation' })).toHaveCount(0);
    await app.settle();
    await strictAxe(app, testInfo, 'ask-hiku-report-print');
    await shot(page, testInfo, 'ask-hiku-report-print');
    await page.evaluate(() => {
      (window as unknown as { printed: number }).printed = 0;
      window.print = () => {
        (window as unknown as { printed: number }).printed += 1;
      };
    });
    await page.getByRole('button', { name: 'Print' }).click();
    expect(await page.evaluate(() => (window as unknown as { printed: number }).printed)).toBe(1);
    // The printout: the actions are hidden, the blocks stay with their headings.
    await page.emulateMedia({ media: 'print' });
    await expect(page.getByRole('navigation', { name: 'Report actions' })).toBeHidden();
    await expect(page.locator('[data-hiku-report-block]').first()).toHaveCSS('break-inside', 'avoid');
    await shot(page, testInfo, 'ask-hiku-report-print-media');
    await page.emulateMedia({ media: 'screen' });
    expect(app.db.hiku.exports).toEqual([
      { reportId: HIKU_REPORT_ID, format: 'csv' },
      { reportId: HIKU_REPORT_ID, format: 'print' },
    ]);
    await page.getByRole('link', { name: 'Back to Ask Hiku' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Senior Backend Engineer screening' })).toBeVisible();
    app.expectHealthy();
  });

  test('report print view: a report that is not there is said in plain words', async ({ app, page }, testInfo) => {
    await app.goto('/ask-hiku/reports/00000000-0000-4000-8000-000000000000/print');
    await expect(page.getByRole('alert')).toHaveText('This report is not available to you right now.');
    await expect(page.getByRole('button', { name: 'Print' })).toHaveCount(0);
    await strictAxe(app, testInfo, 'ask-hiku-report-print-missing');
    await shot(page, testInfo, 'ask-hiku-report-print-missing');
    // The browser logs the 404 itself.
    app.consoleErrors.splice(0, app.consoleErrors.length, ...app.consoleErrors.filter((e) => !/status of 404/.test(e)));
    app.expectHealthy();
  });

  test('digest card: the server body, one line per item with an icon and its count', async ({ app, page }, testInfo) => {
    await openChat(app);
    const digest = page.locator('[data-hiku-card="digest"]');
    await digest.scrollIntoViewIfNeeded();
    await expect(digest.getByText('Today so far:')).toBeVisible();
    await expect(digest.getByRole('listitem')).toHaveText([
      "Christy's calling is halted.",
      '2 Ashby Live Jobs operations have failed.',
      '3 Christy callbacks are overdue.',
      '1 of my confirmed actions still have an unclear outcome.',
    ]);
    await expect(digest.locator('li svg[aria-hidden="true"]')).toHaveCount(4);
    await expect(digest.getByText('Ask me for details.')).toBeVisible();
    await strictAxe(app, testInfo, 'ask-hiku-digest-card');
    await cardShot(digest, testInfo, 'ask-hiku-digest-card');
    app.expectHealthy();
  });

  test('morning digest: the switch in the chat menu, off by default; on, it asks once and the digest arrives', async ({ app, page }, testInfo) => {
    app.db.hiku.digestPosts = true;
    await openChat(app, `/ask-hiku/${HIKU_SECOND_ID}`, 'Why did connect rate drop?');
    expect(app.db.hiku.digestAsked).toEqual([]);
    await page.getByRole('button', { name: /^More actions for Why did connect rate drop\?/ }).click();
    const item = page.getByRole('menuitemcheckbox', { name: 'Morning digest' });
    await expect(item).toHaveAttribute('aria-checked', 'false');
    await strictAxe(app, testInfo, 'ask-hiku-digest-menu');
    await shot(page, testInfo, 'ask-hiku-digest-menu');
    await item.click();
    await expect(page.locator('[data-hiku-digest-status]')).toHaveText('Morning digest on.');
    await expect(page.locator('[data-hiku-card="digest"]')).toBeVisible();
    expect(app.db.hiku.digestOptIn).toEqual({ [HIKU_SECOND_ID]: true });
    expect(app.db.hiku.digestAsked).toEqual([HIKU_SECOND_ID]);
    await page.getByRole('button', { name: /^More actions for Why did connect rate drop\?/ }).click();
    await expect(page.getByRole('menuitemcheckbox', { name: 'Morning digest' })).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Escape');
    // Opened again the same day: today's digest was posted, so it is not asked for again.
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'Why did connect rate drop?' })).toBeVisible();
    await app.settle();
    expect(app.db.hiku.digestAsked).toEqual([HIKU_SECOND_ID]);
    app.expectHealthy();
  });

  test('morning digest switched off on the server: health says so, there is no switch and nothing is asked', async ({ app, page }) => {
    app.db.hiku.digestEnabled = false;
    app.db.hiku.health.digest_available = false;
    await openChat(app, `/ask-hiku/${HIKU_SECOND_ID}`, 'Why did connect rate drop?');
    await page.getByRole('button', { name: /^More actions for Why did connect rate drop\?/ }).click();
    await expect(page.getByRole('menuitem', { name: 'Delete chat' })).toBeVisible();
    await expect(page.getByRole('menuitemcheckbox')).toHaveCount(0);
    expect(app.calls.filter((c) => c.url.includes('/digest'))).toEqual([]);
    app.expectHealthy();
  });

  test('the go-live card for a resumed job: 13 facts, the long lines first, no sideways scroll', async ({ app, page }, testInfo) => {
    await openChat(app);
    const card = page.getByRole('region', { name: GO_LIVE_TITLE });
    await card.scrollIntoViewIfNeeded();
    await expect(card.locator('dt')).toHaveCount(13);
    // The lines block (a tall card also repeats its first line above the buttons, hidden from screen readers).
    const who = card.locator('[data-hiku-card-lines]').getByText(GO_LIVE.enableWho);
    await expect(who).toBeVisible();
    // Body size: the same as Hiku's own prose on this page (the desktop draws the app smaller).
    const prose = await page.getByText('Two things before I draft:').evaluate((el) => getComputedStyle(el).fontSize);
    await expect(who).toHaveCSS('font-size', prose);
    await expect(card.getByText(GO_LIVE.windowOpen)).toBeVisible();
    await expect(card.getByText('Open now (09:00 to 21:00 IST)')).toBeVisible();
    await expect(card.getByRole('button', { name: 'Go live' })).toBeVisible();
    await strictAxe(app, testInfo, 'ask-hiku-go-live-resumed');
    await cardShot(card, testInfo, 'ask-hiku-go-live-resumed');
    app.expectHealthy();
  });

  test('already done: another admin put the job live first; a neutral "Already done." with the server sentence', async ({ app, page }, testInfo) => {
    app.db.hiku.confirmStatus = 'already_done';
    app.db.hiku.afterDecision.push({
      events: [
        { type: 'message', message: { id: 'ad1', seq: 15, author: 'system', kind: 'notice', body: GO_LIVE.alreadyLive, card: null, turn_id: 'turn-confirmation', created_at: at } },
        { type: 'turn_end', turn_id: 'turn-confirmation', state: 'done' },
      ],
    });
    await openChat(app);
    const card = page.getByRole('region', { name: GO_LIVE_TITLE });
    await card.getByRole('button', { name: 'Go live' }).click();
    await expect(card.getByRole('status')).toHaveText(`Already done. ${GO_LIVE.alreadyLive}`);
    await expect(card).toHaveAttribute('data-hiku-card-state', 'already_done');
    await expect(card.getByRole('button')).toHaveCount(0);
    // The turn's closing notice arrives; the card keeps "Already done." (the server stored it as failed).
    await expect(page.getByRole('article', { name: 'Hiku said' }).filter({ hasText: GO_LIVE.alreadyLive }).last()).toBeVisible();
    await expect(card.getByRole('status')).toHaveText(`Already done. ${GO_LIVE.alreadyLive}`);
    await strictAxe(app, testInfo, 'ask-hiku-already-done');
    await cardShot(card, testInfo, 'ask-hiku-already-done');
    app.expectHealthy();
  });

});

/**
 * Review M1: a pending live card opens at its START. On arrival and after a reload, at 390 x 844 (the
 * phone) and at 200% zoom (a 1280 x 800 window seen as 640 x 400 CSS pixels), the line that says who is
 * called (go-live) or what stops (halt) is in view without any scrolling by the test; and at no scroll
 * position is the confirm button wholly in view while neither that line nor its repeat above the
 * buttons is. The positions are written to the test output.
 */
test.describe('Ask Hiku live cards open where the decisive line is (review M1)', () => {
  test.beforeEach(({ app }) => enableHiku(app.db));

  const SIZES: Array<[string, string, { width: number; height: number } | null]> = [
    ['phone 390 x 844', 'mobile', null],
    ['200% zoom (640 x 400)', 'desktop', { width: 640, height: 400 }],
  ];
  // The third field: a card that STOPS calls shows its buttons under the decisive line, so on arrival the
  // button is in view too (S10 follow-up); a card that starts calls reads first.
  const CARDS: Array<[string, () => HikuPendingCard, string, boolean]> = [
    ['go-live', () => serverGoLiveCard({ id: 'act-arrive-go-live', expiresAt: new Date(FROZEN_NOW_MS + 10 * 60_000).toISOString() }), GO_LIVE.enableWho, false],
    ['halt', () => serverHaltCard({ id: 'act-arrive-halt', expiresAt: new Date(FROZEN_NOW_MS + 10 * 60_000).toISOString() }), DIALLER.pauseEscalate, true],
    ['pause', () => serverPauseCard({ id: 'act-arrive-pause', expiresAt: new Date(FROZEN_NOW_MS + 10 * 60_000).toISOString() }), PAUSE.christy, true],
  ];

  /** Where the decisive line, its repeat and the confirm button are, inside the chat area and the window. */
  async function where(page: Page, cardTitle: string, label: string) {
    return page.evaluate(
      ({ cardTitle, label }) => {
        const scroller = document.querySelector('[data-hiku-scroller]') as HTMLElement;
        const box = scroller.getBoundingClientRect();
        const card = [...document.querySelectorAll<HTMLElement>('[data-hiku-card="confirm"]')].reverse().find((c) => c.querySelector('h3')?.textContent === cardTitle);
        if (!card) throw new Error('no card');
        // `touching`: the box reaches the edge of the chat area (zero height in view). The accepted edge of
        // review item 3: a stop card's lines end exactly where its buttons begin.
        const seen = (el: Element | null) => {
          if (!el) return { top: null as number | null, visible: false, touching: false, whole: false };
          const r = el.getBoundingClientRect();
          const top = Math.max(r.top, box.top, 0);
          const bottom = Math.min(r.bottom, box.bottom, window.innerHeight);
          return { top: Math.round(r.top), visible: bottom - top > 0, touching: bottom - top >= 0, whole: r.top >= Math.max(box.top, 0) && r.bottom <= Math.min(box.bottom, window.innerHeight) };
        };
        const button = [...card.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) ?? null;
        return {
          window: window.innerHeight,
          chatTop: Math.round(box.top),
          chatBottom: Math.round(box.bottom),
          who: seen(card.querySelector('[data-hiku-card-lines] p')),
          // A stop card's decisive lines as one block (the escalation line and "This stops new calls…").
          lead: seen(card.querySelector('[data-hiku-card-lines]')),
          repeat: seen(card.querySelector('[data-hiku-card-repeat]')),
          button: seen(button),
        };
      },
      { cardTitle, label },
    );
  }

  /** Every scroll position of the chat area (and, when the page itself scrolls, of the window). */
  async function sweep(page: Page, cardTitle: string, label: string, stopFirst: boolean): Promise<string[]> {
    const problems: string[] = [];
    const windowMax = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
    for (const winY of windowMax > 0 ? [0, windowMax] : [0]) {
      await page.evaluate((y) => window.scrollTo(0, y), winY);
      const max = await page.evaluate(() => {
        const el = document.querySelector('[data-hiku-scroller]') as HTMLElement;
        return el.scrollHeight - el.clientHeight;
      });
      for (let y = 0; y <= max + 10; y += 10) {
        await page.evaluate((top) => {
          (document.querySelector('[data-hiku-scroller]') as HTMLElement).scrollTop = top;
        }, y);
        const at = await where(page, cardTitle, label);
        // A stop card: any of its decisive lines counts (they sit right above its buttons).
        const lineInView = at.who.visible || at.repeat.visible || (stopFirst && at.lead.touching);
        if (at.button.whole && !lineInView) problems.push(`window ${winY}, chat ${y}: ${JSON.stringify(at)}`);
      }
    }
    return problems;
  }

  for (const [size, project, viewport] of SIZES) {
    for (const [name, make, whoLine, stopFirst] of CARDS) {
      test(`${size}: the ${name} card, on arrival and after a reload`, async ({ app, page }, testInfo) => {
        test.skip(testInfo.project.name !== project, `${size} runs in the ${project} project`);
        if (viewport) await page.setViewportSize(viewport);
        const card = make();
        const title = card.preview.title as string;
        app.db.hiku.afterSend.push({
          events: [
            { type: 'message', message: hikuText('m1-text', 16, 'Check it and confirm.') },
            { type: 'message', message: { id: 'm1-card', seq: 17, author: 'hiku', kind: 'card', body: null, turn_id: 'turn-sent', created_at: at, card } },
            { type: 'turn_end', turn_id: 'turn-sent', state: 'awaiting_confirmation' },
          ],
        });
        await openChat(app);
        await composer(page).fill(name === 'halt' ? 'Halt all calling now.' : name === 'pause' ? 'Pause the Payments job.' : 'Put the Payments job live again.');
        await composer(page).press('Enter');
        // The newest card of that title (the chat already holds a go-live card, now put aside).
        const region = page.getByRole('region', { name: title }).last();
        await expect(region).toBeVisible({ timeout: 10_000 });
        const who = region.locator('[data-hiku-card-lines] p').first();
        await expect(who).toHaveText(whoLine);
        // On arrival: no scrolling by the test.
        await expect(who).toBeInViewport();
        if (stopFirst) await expect(region.getByRole('button', { name: card.label })).toBeInViewport({ ratio: 1 });
        await expect(region.getByRole('heading', { name: title })).toBeFocused();
        await expect(region.getByRole('button', { name: card.label })).toHaveAccessibleDescription(new RegExp(whoLine.slice(0, 40).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        const arrived = await where(page, title, card.label);
        console.log(`[M1] ${size} ${name} arrival ${JSON.stringify(arrived)}`);
        if (testInfo.project.name === 'mobile') await shot(page, testInfo, `ask-hiku-arrives-${name}`);
        expect(arrived.button.whole && !arrived.who.visible && !arrived.repeat.visible).toBe(false);
        // After a reload (the chat read names the card as pending).
        await page.reload();
        await expect(page.getByRole('heading', { level: 1, name: 'Senior Backend Engineer screening' })).toBeVisible();
        const again = page.getByRole('region', { name: title }).last();
        await expect(again.locator('[data-hiku-card-lines] p').first()).toBeInViewport();
        if (stopFirst) await expect(again.getByRole('button', { name: card.label })).toBeInViewport({ ratio: 1 });
        const reloaded = await where(page, title, card.label);
        console.log(`[M1] ${size} ${name} reload ${JSON.stringify(reloaded)}`);
        // Never the button without the line, at any scroll position.
        expect(await sweep(page, title, card.label, stopFirst)).toEqual([]);
        await strictAxe(app, testInfo, `ask-hiku-m1-${name}`);
        app.expectHealthy();
      });
    }
  }

  test('phone: the resume card as it arrives, with its two-minute countdown', async ({ app, page }, testInfo) => {
    test.skip(testInfo.project.name !== 'mobile', 'phone');
    const card = serverResumeCard({ id: 'act-arrive-resume', expiresAt: new Date(FROZEN_NOW_MS + 120_000).toISOString() });
    app.db.hiku.afterSend.push({
      events: [
        { type: 'message', message: hikuText('m1-resume-text', 16, 'Check it and confirm.') },
        { type: 'message', message: { id: 'm1-resume', seq: 17, author: 'hiku', kind: 'card', body: null, turn_id: 'turn-sent', created_at: at, card } },
        { type: 'turn_end', turn_id: 'turn-sent', state: 'awaiting_confirmation' },
      ],
    });
    await openChat(app);
    await composer(page).fill('Resume calling.');
    await composer(page).press('Enter');
    const region = page.getByRole('region', { name: DIALLER.resumeTitle });
    await expect(region).toBeVisible({ timeout: 10_000 });
    await expect(region.locator('[data-hiku-card-lines] p').first()).toBeInViewport();
    await expect(region.getByText('Expires in 2:00')).toBeAttached();
    await shot(page, testInfo, 'ask-hiku-arrives-resume');
    await strictAxe(app, testInfo, 'ask-hiku-resume-card');
    await cardShot(region, testInfo, 'ask-hiku-resume-card');
    app.expectHealthy();
  });

  test('phone header: the chat title has its own row, 30+ characters readable, 44 px targets', async ({ app, page }, testInfo) => {
    test.skip(testInfo.project.name !== 'mobile', 'phone');
    await openChat(app);
    const title = page.getByRole('heading', { level: 1, name: 'Senior Backend Engineer screening' });
    const fit = await title.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth, chars: el.textContent?.length ?? 0 }));
    console.log(`[header] ${JSON.stringify(fit)}`);
    expect(fit.chars).toBeGreaterThanOrEqual(30);
    expect(fit.scroll).toBeLessThanOrEqual(fit.client);
    for (const name of ['Chats', 'Setup progress', /^More actions for/]) {
      const box = await page.getByRole('button', { name }).boundingBox();
      expect(box?.height ?? 0, `${String(name)} is a 44 px target`).toBeGreaterThanOrEqual(44);
    }
    await strictAxe(app, testInfo, 'ask-hiku-header');
    await shot(page, testInfo, 'ask-hiku-header');
    app.expectHealthy();
  });

  test('400% zoom (320 x 200): the chat still has room for messages', async ({ app, page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'desktop zoom');
    await page.setViewportSize({ width: 320, height: 200 });
    await openChat(app, `/ask-hiku/${HIKU_SECOND_ID}`, 'Why did connect rate drop?');
    const height = await page.evaluate(() => (document.querySelector('[data-hiku-scroller]') as HTMLElement).clientHeight);
    console.log(`[400%] chat area ${height}px`);
    expect(height).toBeGreaterThan(150);
    app.expectHealthy();
  });
});
