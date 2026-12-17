/**
 * Ask Hiku, calibration slice 1: the clickable choices card and one reply per question, offline (the fake API
 * of fixtures/hiku.ts answers `choices_answer` as the real route does: plain words, a tie card, 409 once the
 * card is answered or settled).
 *
 *   - One single-select and one multi-select question: picked with the mouse and by keyboard; "Something
 *     else" takes focus and its text is sent; Send answer stays disabled until every question is answered.
 *   - The answer appears once as the user's message, the card locks, and a reload shows the same locked card.
 *   - A typed message settles an open card; a refused answer (409) leaves the card open with the reason.
 *   - The working row shows the interim line; the turn ends with one Hiku message.
 *   - Strict axe, no sideways scroll at phone width, the light and the dark OS setting (the staff pages have
 *     one light theme: the dark setting must not break them), and screenshots of the open and the answered
 *     card attached to the test report.
 */
import { type Page, type TestInfo } from '@playwright/test';
import { auditA11y } from './fixtures/axe';
import { expect, test, type AppHarness } from './fixtures/harness';
import { horizontalOverflow } from './fixtures/layout';
import { enableHiku, HIKU_SECOND_ID } from './fixtures/hiku';
import { FROZEN_NOW_MS } from './fixtures/env';
import type { HikuMessage } from '../src/lib/hiku/types';

const CHAT = `/ask-hiku/${HIKU_SECOND_ID}`;
const TITLE = 'Why did connect rate drop?';
const at = new Date(FROZEN_NOW_MS).toISOString();
const composer = (page: Page) => page.getByRole('textbox', { name: 'Message to Hiku' });
const card = (page: Page) => page.getByRole('region', { name: 'Pick what fits' });

const CHOICES = {
  type: 'choices',
  v: 1,
  questions: [
    {
      header: 'Which job',
      question: 'Which live job do you mean?',
      multi_select: false,
      options: [
        { label: 'Customer Success Associate', description: 'Christy is calling' },
        { label: 'Program Advisor - US (AI Programs)', description: 'Christy and Lexy' },
      ],
    },
    {
      header: 'Who',
      question: 'Which people should I look at?',
      multi_select: true,
      options: [
        { label: 'In process', description: 'Not scored yet' },
        { label: 'Selects', description: 'Christy said Select' },
        { label: 'No response', description: 'Never picked up' },
      ],
    },
  ],
};

const choicesMessage = (seq: number, turn = 'turn-sent'): HikuMessage => ({
  id: `hm-choices-${seq}`, seq, author: 'hiku', kind: 'text', body: 'Two jobs are live; which one?', card: CHOICES as unknown as HikuMessage['card'], turn_id: turn, created_at: at,
});
const hikuText = (id: string, seq: number, body: string, turn = 'turn-sent'): HikuMessage => ({
  id, seq, author: 'hiku', kind: 'text', body, card: null, turn_id: turn, created_at: at,
});

async function openChat(app: AppHarness) {
  await app.goto(CHAT);
  await expect(app.page.getByRole('heading', { level: 1, name: TITLE })).toBeVisible();
  await app.settle();
}

/** A chat whose newest message is an open choices card. */
function seedOpenCard(app: AppHarness) {
  const chat = app.db.hiku.details[HIKU_SECOND_ID];
  chat.messages.push({ ...hikuText('hm-q', 3, 'how is the job doing?'), author: 'user' }, choicesMessage(4));
  chat.last_seq = 4;
}

async function strictAxe(app: AppHarness, testInfo: TestInfo, name: string) {
  await auditA11y(app.page, testInfo, name, { strict: true });
  if (testInfo.project.name === 'mobile') {
    expect(await horizontalOverflow(app.page), 'no sideways scroll at 390 px').toEqual({ overflowPx: 0, offenders: [] });
  }
}

/** The card as an image in the test report, for a look from CI. */
async function attachCard(page: Page, testInfo: TestInfo, name: string) {
  const region = card(page);
  await region.scrollIntoViewIfNeeded();
  await testInfo.attach(`${name}-${testInfo.project.name}.png`, { body: await region.screenshot({ animations: 'disabled', caret: 'hide' }), contentType: 'image/png' });
}

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`Ask Hiku choices (${scheme} OS setting)`, () => {
    test.beforeEach(async ({ app, page }) => {
      enableHiku(app.db);
      await page.emulateMedia({ colorScheme: scheme });
    });

    test('mouse and keyboard, "Something else", Send only when complete; the answer once; locked, also after a reload', async ({ app, page }, testInfo) => {
      seedOpenCard(app);
      app.db.hiku.afterSend.push({
        events: [
          { type: 'message', message: hikuText('hm-a', 6, 'Customer Success Associate: 12 in process, 6 Selects.') },
          { type: 'turn_end', turn_id: 'turn-sent', state: 'done' },
        ],
      });
      await openChat(app);
      const c = card(page);
      await expect(c).toBeVisible();
      const send = c.getByRole('button', { name: 'Send answer' });
      await expect(send).toBeDisabled();
      await strictAxe(app, testInfo, `hiku-choices-open-${scheme}`);
      await attachCard(page, testInfo, `hiku-choices-open-${scheme}`);

      // Question 1 by keyboard: focus the first option, the arrow moves the pick within the group.
      const first = c.getByRole('radio', { name: /Customer Success Associate/ });
      await first.focus();
      await page.keyboard.press('Space');
      await expect(first).toBeChecked();
      await page.keyboard.press('ArrowDown');
      const second = c.getByRole('radio', { name: /Program Advisor - US/ });
      await expect(second).toBeChecked();
      await expect(first).not.toBeChecked();
      // Back to the first with the mouse.
      await first.click();
      await expect(first).toBeChecked();
      await expect(send).toBeDisabled();

      // Question 2: one option with the mouse, "Something else" by keyboard; its field takes focus.
      await c.getByRole('checkbox', { name: /Selects/ }).click();
      const other = c.getByRole('group', { name: /Who/ }).getByRole('checkbox', { name: 'Something else' });
      await other.focus();
      await page.keyboard.press('Space');
      const field = c.getByRole('textbox', { name: 'Who: Something else' });
      await expect(field).toBeFocused();
      await page.keyboard.type('the ones from referrals');
      await expect(send).toBeEnabled();
      await send.click();

      // The answer once, as the user's message, in the API's plain words.
      const mine = page.getByRole('article', { name: 'You said' }).filter({ hasText: 'Which job: Customer Success Associate' });
      await expect(mine).toHaveCount(1);
      await expect(mine).toContainText('Who: Selects, something else: the ones from referrals');
      expect(app.db.hiku.answered).toEqual([{ conversationId: HIKU_SECOND_ID, message_id: 'hm-choices-4', answers: [{ picked: [0] }, { picked: [1], other: 'the ones from referrals' }] }]);
      // Locked: no controls, the status says so; the reply arrives as one Hiku message.
      await expect(c.getByRole('radio')).toHaveCount(0);
      await expect(c.getByRole('button', { name: 'Send answer' })).toHaveCount(0);
      await expect(c.getByRole('status')).toHaveText('Answered');
      await expect(page.getByRole('article', { name: 'Hiku said' }).filter({ hasText: '12 in process' })).toHaveCount(1);
      await strictAxe(app, testInfo, `hiku-choices-answered-${scheme}`);
      await attachCard(page, testInfo, `hiku-choices-answered-${scheme}`);

      // A reload shows the same locked card with the answer.
      await page.reload();
      await expect(page.getByRole('heading', { level: 1, name: TITLE })).toBeVisible();
      await expect(card(page).getByRole('status')).toHaveText('Answered');
      await expect(card(page).getByRole('radio')).toHaveCount(0);
      await expect(card(page)).toContainText('Customer Success Associate');
      await expect(page.getByRole('article', { name: 'You said' }).filter({ hasText: 'Which job: Customer Success Associate' })).toHaveCount(1);
      app.expectHealthy();
    });

    test('a typed message settles an open card; a refused answer keeps it open with the reason', async ({ app, page }, testInfo) => {
      seedOpenCard(app);
      app.db.hiku.choicesRefusal = { status: 409, code: 'choices_settled', message: 'Those choices were already answered. Type your answer instead.' };
      await openChat(app);
      const c = card(page);
      await c.getByRole('radio', { name: /Customer Success Associate/ }).click();
      await c.getByRole('checkbox', { name: /In process/ }).click();
      await c.getByRole('button', { name: 'Send answer' }).click();
      await expect(c.getByRole('alert')).toHaveText('Those choices were already answered. Type your answer instead.');
      // Still open: the picks and the button are there; no message was added.
      await expect(c.getByRole('radio', { name: /Customer Success Associate/ })).toBeChecked();
      await expect(c.getByRole('button', { name: 'Send answer' })).toBeEnabled();
      await expect(page.getByRole('article', { name: 'You said' }).filter({ hasText: 'Which job:' })).toHaveCount(0);
      await strictAxe(app, testInfo, `hiku-choices-refused-${scheme}`);
      app.consoleErrors.splice(0, app.consoleErrors.length, ...app.consoleErrors.filter((e) => !/status of 409/.test(e)));

      // Typing instead settles the card.
      await composer(page).fill('The customer success one, please.');
      await composer(page).press('Enter');
      await expect(page.getByRole('article', { name: 'You said' }).filter({ hasText: 'The customer success one' })).toHaveCount(1);
      await expect(c.getByRole('status')).toHaveText('You replied in the chat instead.');
      await expect(c.getByRole('radio')).toHaveCount(0);
      app.expectHealthy();
    });

    test('the working row shows the interim line; the turn ends with one Hiku message', async ({ app, page }, testInfo) => {
      const chat = app.db.hiku.details[HIKU_SECOND_ID];
      const status = { kind: 'tool' as const, label: 'Reading where everyone in the job is', note: 'Checking the job.' };
      chat.turn = { id: 'turn-run', state: 'running', status };
      // Two polls of the interim line (each at least 2 s apart), then the turn's one reply.
      app.db.hiku.events.push(
        ...Array.from({ length: 2 }, () => ({ events: [{ type: 'status' as const, status }] })),
        {
          events: [
            { type: 'message', message: hikuText('hm-final', 3, 'Customer Success Associate is moving: 12 in process.', 'turn-run') },
            { type: 'turn_end', turn_id: 'turn-run', state: 'done' },
          ],
        },
      );
      await openChat(app);
      const row = page.locator('[data-hiku-working]');
      await expect(row).toBeVisible();
      await expect(row.locator('[data-hiku-working-text]')).toHaveText('Checking the job.');
      await strictAxe(app, testInfo, `hiku-interim-line-${scheme}`);

      // The turn ends: one Hiku message, and no message for the interim line.
      await expect(page.getByRole('article', { name: 'Hiku said' }).filter({ hasText: 'Customer Success Associate is moving' })).toHaveCount(1, { timeout: 15_000 });
      await expect(row).toHaveCount(0);
      await expect(page.getByText('Checking the job.')).toHaveCount(0);
      app.expectHealthy();
    });
  });
}
