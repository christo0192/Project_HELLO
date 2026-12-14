/**
 * Ask Hiku (M047 S5, design 8.3-8.4): the chat page offline, every state, axe STRICT on each.
 *
 *   - Off by default: the harness user has no `hiku` on /api/me, so there is no nav item, `/ask-hiku` is
 *     the not-found page, and no Hiku endpoint is asked.
 *   - On (`enableHiku`): both catalogued routes, every card, the running-turn status lines, the limit,
 *     halted and sign-in states, an error reply, an empty list, the phone slide-overs, and one flow:
 *     send, draft card, confirmation card, confirm, done.
 *
 * `HIKU_SHOTS_DIR=<dir>` also writes one screenshot per state and project (viewport only).
 */
import path from 'node:path';
import type { Page, TestInfo } from '@playwright/test';
import { auditA11y } from './fixtures/axe';
import { openRoute } from './fixtures/flows';
import { expect, test, type AppHarness } from './fixtures/harness';
import { horizontalOverflow } from './fixtures/layout';
import { ROUTES } from './fixtures/routes';
import { HIKU_CONVERSATION_ID, HIKU_SECOND_ID, enableHiku } from './fixtures/hiku';
import type { HikuMessage } from '../src/lib/hiku/types';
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

test.describe('Ask Hiku is off unless /api/me says so', () => {
  test('no nav item, /ask-hiku is not found, and nothing of Hiku is asked', async ({ app, page }) => {
    await app.goto('/dashboard');
    const nav = page.getByRole('navigation', { name: 'Main navigation' });
    if (await page.getByRole('button', { name: 'Open navigation menu' }).isVisible()) {
      await page.getByRole('button', { name: 'Open navigation menu' }).click();
    }
    await expect(nav.getByRole('link', { name: 'Dashboard' })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Ask Hiku' })).toHaveCount(0);
    await app.goto('/ask-hiku');
    await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();
    expect(app.calls.filter((c) => c.url.includes('/api/hiku'))).toEqual([]);
    app.expectHealthy();
  });
});

test.describe('Ask Hiku states (axe strict)', () => {
  test.beforeEach(({ app }) => enableHiku(app.db));

  for (const name of ['ask-hiku-home', 'ask-hiku-chat']) {
    test(`route ${name}`, async ({ app }, testInfo) => {
      await openRoute(app, route(name));
      await strictAxe(app, testInfo, name);
      await shot(app.page, testInfo, name);
      app.expectHealthy();
    });
  }

  test('the chat holds every card, the nav item is current, and an idle chat does not poll', async ({ app, page }, testInfo) => {
    await openChat(app);
    for (const region of ['Asha · backend screens', 'Test call · 6 min 12 s', 'Weekly summary', 'Yesterday, 15 Sep', 'Ready to go live']) {
      await expect(page.getByRole('region', { name: region })).toBeVisible();
    }
    await expect(page.getByText('Expires in 9:12')).toBeVisible();
    await expect(page.getByRole('checkbox', { name: /From tomorrow, when you open this chat/ })).not.toBeChecked();
    await expect(page.getByText('Sending a message puts this card aside')).toBeVisible();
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
      await expect(composer(page)).toBeDisabled();
      await strictAxe(app, testInfo, `ask-hiku-${name}`);
      await shot(page, testInfo, `ask-hiku-${name}`);
      app.expectHealthy();
    });
  }

  test('an error reply shows the server sentence with Try again', async ({ app, page }, testInfo) => {
    const chat = app.db.hiku.details[HIKU_SECOND_ID];
    const error: HikuMessage = {
      id: 'hm-err', seq: 3, author: 'hiku', kind: 'error', body: 'Something went wrong on my side. Nothing was changed.', card: null, turn_id: 'turn-x',
      created_at: new Date(FROZEN_NOW_MS).toISOString(),
    };
    chat.messages.push(error);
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

  test('flow: send, draft card, confirmation card, confirm, done', async ({ app, page }, testInfo) => {
    const at = new Date(FROZEN_NOW_MS).toISOString();
    const expires = new Date(FROZEN_NOW_MS + 10 * 60_000).toISOString();
    app.db.hiku.afterSend.push(
      { events: [{ type: 'status', status: { kind: 'tool', label: 'Reading the agents' } }] },
      {
        events: [
          { type: 'message', message: { id: 'f1', seq: 4, author: 'hiku', kind: 'text', body: 'Here is the draft.', card: null, turn_id: 'turn-sent', created_at: at } },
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
          {
            type: 'message',
            message: {
              id: 'f3', seq: 6, author: 'hiku', kind: 'card', body: null, turn_id: 'turn-sent', created_at: at,
              card: {
                type: 'confirm', pending_action_id: 'act-flow', tool_call_id: 'tc-flow', tool: 'ashby.enable_mapping', label: 'Go live',
                preview: { kind: 'go_live', facts: [{ label: 'Ashby job', value: 'Web Engineer' }] }, preview_hash: 'sha256:flow', expires_at: expires,
              },
            },
          },
          { type: 'turn_end', turn_id: 'turn-sent', state: 'awaiting_confirmation' },
        ],
      },
    );
    await openChat(app, `/ask-hiku/${HIKU_SECOND_ID}`, 'Why did connect rate drop?');
    await composer(page).fill('Set up a web engineer agent and put it live.');
    await composer(page).press('Enter');
    await expect(page.getByRole('article', { name: 'You said' }).filter({ hasText: 'Set up a web engineer agent' })).toBeVisible();
    const card = page.getByRole('region', { name: 'Ready to go live' });
    await expect(card).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('region', { name: 'Kiran · web screens' })).toBeVisible();
    await expect(card.getByRole('heading', { name: 'Ready to go live' })).toBeFocused();
    await strictAxe(app, testInfo, 'ask-hiku-awaiting-confirmation');
    await shot(page, testInfo, 'ask-hiku-awaiting-confirmation');
    await card.getByRole('button', { name: 'Go live' }).click();
    await expect(card.getByText('Done.')).toBeVisible();
    expect(app.db.hiku.sent).toHaveLength(1);
    expect(app.db.hiku.decided).toEqual([{ actionId: 'act-flow', decision: 'confirm', body: { preview_hash: 'sha256:flow', digest_opt_in: false } }]);
    await shot(page, testInfo, 'ask-hiku-confirmed');
    app.expectHealthy();
  });
});
