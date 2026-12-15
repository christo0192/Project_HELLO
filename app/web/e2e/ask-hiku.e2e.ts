/**
 * Ask Hiku (M047 S5, design 8.3-8.4): the chat page offline, every state, axe STRICT on each.
 *
 *   - Off by default: the harness user has no `hiku` on /api/me, so there is no nav item and `/ask-hiku`
 *     behaves as before the chat existed (the catch-all: signed in, the dashboard; signed out, the 404
 *     page), and no Hiku endpoint is asked.
 *   - On (`enableHiku`): both catalogued routes, every card, the running-turn status lines, the limit,
 *     halted and sign-in states, an error reply, an empty list, the phone slide-overs, archiving a chat,
 *     and one flow: send, draft card, confirmation card, confirm, the confirmation turn's message.
 *
 * `HIKU_SHOTS_DIR=<dir>` also writes one screenshot per state and project (viewport only).
 */
import path from 'node:path';
import { test as base, type Page, type TestInfo } from '@playwright/test';
import { auditA11y } from './fixtures/axe';
import { openRoute } from './fixtures/flows';
import { expect, installHarness, reportHarness, test, type AppHarness } from './fixtures/harness';
import { horizontalOverflow } from './fixtures/layout';
import { ROUTES } from './fixtures/routes';
import { HIKU_CONVERSATION_ID, HIKU_SECOND_ID, enableHiku } from './fixtures/hiku';
import type { HikuMessage, HikuPendingCard } from '../src/lib/hiku/types';
import { FROZEN_NOW_MS } from './fixtures/env';

const SHOTS = process.env.HIKU_SHOTS_DIR;

async function shot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  if (!SHOTS) return;
  await page.screenshot({ path: path.join(SHOTS, `${name}-${testInfo.project.name}.png`), animations: 'disabled', caret: 'hide' });
}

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
    const card = page.getByRole('region', { name: 'Ready to go live' }).first();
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
    expect(app.db.hiku.decided).toEqual([{ actionId: expect.any(String), decision: 'confirm', body: { preview_hash: 'sha256:preview-go-live' } }]);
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
    for (const region of ['Asha · backend screens', 'Test call · 6 min 12 s', 'Weekly summary', 'Yesterday, 15 Sep', 'Ready to go live']) {
      await expect(page.getByRole('region', { name: region })).toBeVisible();
    }
    await expect(page.getByText('Expires in 9:12')).toBeVisible();
    await expect(page.getByRole('checkbox')).toHaveCount(0);
    await expect(page.getByText('Sending a message puts this card aside')).toBeVisible();
    await expect(page.getByText('Thinking…')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0);
    await expect(page.getByText('Hiku drafts freely. Anything that goes live waits for your confirmation.')).toBeVisible();
    await expect(page.locator('[data-candidate-chip]')).toHaveText('Meera Iyer');
    expect(app.calls.filter((c) => c.url.includes('/events'))).toEqual([]);
    if (testInfo.project.name === 'desktop') {
      await expect(page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Ask Hiku' })).toHaveAttribute('aria-current', 'page');
      await expect(page.getByRole('navigation', { name: 'Setup progress' }).locator('[aria-current="step"]')).toContainText('Go live in Ashby');
    }
    app.expectHealthy();
  });

  const RUNNING: Array<[string, { kind: 'thinking' } | { kind: 'tool'; label: string } | { kind: 'queued'; position: number; text: string }, string]> = [
    ['thinking', { kind: 'thinking' }, 'Thinking…'],
    ['tool-running', { kind: 'tool', label: 'Reading the agents' }, 'Reading the agents'],
    ['queued', { kind: 'queued', position: 2, text: "You're 2nd in line" }, "You're 2nd in line"],
  ];
  for (const [name, status, text] of RUNNING) {
    test(`a running turn: ${name}`, async ({ app, page }, testInfo) => {
      const chat = app.db.hiku.details[HIKU_SECOND_ID];
      chat.turn = { id: 'turn-run', state: 'running', status };
      app.db.hiku.events.push(...Array.from({ length: 4 }, () => ({ events: [{ type: 'status' as const, status }] })));
      await openChat(app, `/ask-hiku/${HIKU_SECOND_ID}`, 'Why did connect rate drop?');
      await expect(page.getByRole('status').filter({ hasText: text })).toBeVisible();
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
    await expect(page.getByRole('heading', { level: 1, name: 'What do you want to set up?' })).toBeVisible();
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

  test('archive: the header menu, a plain confirm step, and the chat leaves the list', async ({ app, page }, testInfo) => {
    await openChat(app, `/ask-hiku/${HIKU_SECOND_ID}`, 'Why did connect rate drop?');
    await page.getByRole('button', { name: /^More actions for Why did connect rate drop\?/ }).click();
    await page.getByRole('menuitem', { name: 'Archive chat' }).click();
    const dialog = page.getByRole('dialog', { name: 'Archive this chat?' });
    await expect(dialog.getByText('It leaves your chat list. Nothing Hiku set up is changed.')).toBeVisible();
    await strictAxe(app, testInfo, 'ask-hiku-archive-confirm');
    await shot(page, testInfo, 'ask-hiku-archive-confirm');
    await dialog.getByRole('button', { name: 'Archive chat' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'What do you want to set up?' })).toBeVisible();
    expect(app.db.hiku.archived).toEqual([HIKU_SECOND_ID]);
    await expect(page.getByRole('link', { name: /Why did connect rate drop\?/ })).toHaveCount(0);
    await shot(page, testInfo, 'ask-hiku-archived');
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
});
