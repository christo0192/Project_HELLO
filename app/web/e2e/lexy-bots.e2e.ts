/**
 * Structured Lexy interview bots in a real browser, the way a recruiter works through them: the Agents
 * page's Christy / Lexy switch, the list (with Show archived), "New interview bot", every block of the
 * editor (introduction and warm-up, must-have checks, main interview sections and topics of each kind and
 * depth, a requirement box, a question written by Hiku, the closing), the estimated length (no maximum),
 * Settings, the Scorecard with Calibrate, Go live, a draft that cannot go live and what it
 * says, attaching to a job (and the switch question for a job on another bot), a live bot's Jobs and
 * Changes tabs, the send dialog offering the job's bot, the R1 interviews list and the R1 settings note.
 *
 * Every state a recruiter relies on is asserted, and then photographed (full page, both projects) into
 * `LEXY_SHOTS_DIR` (default `.artifacts/screenshots/lexy-bots/`) as `NN-<state>-<project>.png`, numbered
 * in journey order. Strict axe on every screen; no page scrolls sideways. Not tagged `@shots`: it runs in
 * `npm run e2e`.
 *
 * The fake API is fixtures/lexy-bots.ts, armed per page; its writes keep state for the length of a test.
 */
import path from 'node:path';
import type { Page, TestInfo } from '@playwright/test';
import { ARTIFACTS_DIR, auditA11y } from './fixtures/axe';
import { MOCK_API_ORIGIN } from './fixtures/env';
import { CORS_HEADERS, expect, test, type AppHarness } from './fixtures/harness';
import { horizontalOverflow } from './fixtures/layout';
import {
  LB_BOT_INVALID,
  LB_BOT_LIVE,
  LB_BOT_READY,
  LB_JOB_TITLES,
  LB_NAME_ARCHIVED,
  LB_NAME_INVALID,
  LB_NAME_LIVE,
  LB_NAME_READY,
  armLexyBots,
  lexyBotState,
  lexyWrites,
} from './fixtures/lexy-bots';

const SHOTS_DIR = process.env.LEXY_SHOTS_DIR
  ? path.resolve(process.env.LEXY_SHOTS_DIR)
  : path.join(ARTIFACTS_DIR, 'screenshots', 'lexy-bots');

/** A full-page picture of the state the test has just asserted: `NN-<state>-<project>.png`. */
async function shot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  await page.screenshot({ path: path.join(SHOTS_DIR, `${name}-${testInfo.project.name}.png`), fullPage: true, animations: 'disabled', caret: 'hide' });
}

async function noSideways(app: AppHarness) {
  expect(await horizontalOverflow(app.page), 'the page must not scroll sideways').toEqual({ overflowPx: 0, offenders: [] });
}

/** Assert, audit, photograph: the three things every screen of the journey gets. */
async function screen(app: AppHarness, testInfo: TestInfo, name: string) {
  await noSideways(app);
  await auditA11y(app.page, testInfo, `lexy-bots-${name}`, { strict: true });
  await shot(app.page, testInfo, name);
}

const writesTo = (app: AppHarness, method: string, pattern: RegExp) => lexyWrites(app.db).filter((w) => w.method === method && pattern.test(w.path));

const NEW_NAME = 'Inside sales associate screen';
const NEW_INTRO = "I'll be talking with you today about the Inside Sales Associate role. I'll ask about your sales experience and how you work, and you'll have time for your own questions at the end.";
const S1_GOAL = 'Find out whether the candidate has really sold, and how they handle a buyer who is not sure.';
const REQ_CONSULTATIVE = 'Has sold to individual buyers by phone, asks about their needs before pitching, and can say how the pitch changed because of the answers.';
const REQ_OBJECTION = 'Answers a price worry with the value to the buyer before offering any discount.';
const REQ_TARGET = 'Has owned a monthly target and can say how they tracked it during the month.';
const REQ_SATURDAY = 'Can work on Saturdays, with one weekday off each week.';
const CLOSING_NOTE = 'Thank you for speaking with me today. The hiring team will write to you within three working days.';

test.describe('structured Lexy interview bots', () => {
  test('the Agents page switches to Lexy; the list shows each bot with its status, length and jobs', async ({ app, page }, testInfo) => {
    armLexyBots(app.db);
    await app.goto('/roles');
    const lanes = page.getByRole('navigation', { name: 'Agents', exact: true });
    await expect(lanes.getByRole('link', { name: 'Christy · TA screening' })).toHaveAttribute('aria-current', 'page');
    await expect(lanes.getByRole('link', { name: 'Lexy · AI screening' })).toBeVisible();
    await screen(app, testInfo, '01-agents-lane-switch');

    await lanes.getByRole('link', { name: 'Lexy · AI screening' }).click();
    await expect(page).toHaveURL(/\/roles\/lexy$/);
    await app.settle();
    await expect(page.getByRole('heading', { level: 1, name: 'AI screening bots' })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Agents', exact: true }).getByRole('link', { name: 'Lexy · AI screening' })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByText('3 interview bots, 1 live, and the built-in mock call')).toBeVisible();

    const list = page.getByRole('list', { name: "Lexy's interviews" });
    const row = (name: string) => list.getByRole('listitem').filter({ hasText: name });
    await expect(list.getByRole('listitem')).toHaveCount(4);
    await expect(row('Mock call role-play')).toContainText('Used on every job that has no interview bot');
    await expect(row('Mock call role-play').getByText('Built in', { exact: true })).toBeVisible();
    await expect(row(LB_NAME_LIVE).getByText('Live', { exact: true })).toBeVisible();
    await expect(row(LB_NAME_LIVE)).toContainText('About 25 min');
    await expect(row(LB_NAME_LIVE)).not.toContainText(' of ');
    await expect(row(LB_NAME_LIVE)).toContainText('Used on 1 job');
    await expect(row(LB_NAME_READY).getByText('Draft', { exact: true })).toBeVisible();
    await expect(row(LB_NAME_READY)).toContainText('About 11 min');
    await expect(row(LB_NAME_READY)).toContainText('Used on 0 jobs');
    await expect(row(LB_NAME_INVALID)).toContainText('About 7 min');
    await expect(row(LB_NAME_ARCHIVED)).toHaveCount(0);
    await screen(app, testInfo, '02-bot-list');

    await page.getByRole('switch', { name: 'Show archived' }).click();
    await expect(page).toHaveURL(/archived=1/);
    await expect(row(LB_NAME_ARCHIVED).getByText('Archived', { exact: true })).toBeVisible();
    await expect(page.getByText('4 interview bots, 1 live, and the built-in mock call')).toBeVisible();
    await screen(app, testInfo, '03-bot-list-archived');
    app.expectHealthy();
  });

  test('a new structured bot: every block of the editor, the estimate, Settings, the Scorecard, then Go live', async ({ app, page }, testInfo) => {
    test.setTimeout(180_000);
    armLexyBots(app.db);
    await app.goto('/roles/lexy');

    // ── New interview bot ─────────────────────────────────────────────
    await page.getByRole('button', { name: 'New interview bot' }).click();
    const dialog = page.getByRole('dialog', { name: 'New interview bot' });
    await expect(dialog.getByRole('radio', { name: /^Mock call role-play/ })).toBeDisabled();
    await expect(dialog.getByText('Already set up. There is one, and it cannot be edited.')).toBeVisible();
    await expect(dialog.getByText('Choose the kind of interview to start.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Create' })).toHaveCount(0);
    await screen(app, testInfo, '04-new-bot-kind');

    await dialog.getByRole('radio', { name: /^Structured interview/ }).click();
    await expect(dialog.getByRole('radio', { name: /^Structured interview/ })).toHaveAttribute('aria-checked', 'true');
    await dialog.getByLabel('Bot name').fill(NEW_NAME);
    await screen(app, testInfo, '05-new-bot-name');
    await dialog.getByRole('button', { name: 'Create' }).click();
    await expect(page).toHaveURL(/\/roles\/lexy\/1b000000-0000-4000-8000-\d{12}$/);
    await app.settle();
    const botId = new URL(page.url()).pathname.split('/').pop() ?? '';
    // Before pressing a control after typing, wait for the autosave to land. Until it does, a field typed
    // valid can still show the previous save's error once it loses focus, and that line vanishing when the
    // save lands moves the page under the pointer (UX finding: at 390 px the press then missed the button).
    const saved = () => expect(page.locator('[data-lexy-save="saved"]')).toBeVisible({ timeout: 15_000 });
    expect(writesTo(app, 'POST', /^\/api\/r1-bots$/).map((w) => w.body)).toEqual([{ name: NEW_NAME, bot_type: 'structured' }]);

    // ── The starter script ────────────────────────────────────────────
    await expect(page.getByRole('heading', { level: 1 })).toContainText(NEW_NAME);
    await expect(page.getByRole('heading', { level: 1 }).getByText('Draft', { exact: true })).toBeVisible();
    await expect(page.getByText('Draft. Candidates never get a draft. Go live when the questions are ready.')).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Questions' })).toHaveAttribute('aria-selected', 'true');
    // Starter: hello 60 + small talk 60 + one section 10 + closing line 30 + a Light Competency 90 + "Your questions" 90.
    await expect(page.getByText('Estimated length: about 6 minutes', { exact: true })).toBeVisible();
    await expect(page.getByText('All changes saved')).toBeVisible();
    await screen(app, testInfo, '06-editor-starter');

    // ── Introduction and a warm-up question ───────────────────────────
    const intro = page.getByRole('region', { name: 'Introduction' });
    await intro.getByLabel('What Lexy says to introduce the role and the interview').fill(NEW_INTRO);
    await expect(intro.getByText(`${NEW_INTRO.length} of 600 characters, at least 20`)).toBeVisible();
    await saved();
    await intro.getByRole('button', { name: 'Add warm-up question' }).click();
    const warmUp = intro.getByRole('list', { name: 'Warm-up questions' }).getByRole('listitem');
    await expect(warmUp).toHaveCount(1);
    await expect(warmUp.getByLabel('Topic name')).toBeFocused();
    await warmUp.getByLabel('Topic name').fill('What drew you to sales');
    await warmUp.getByLabel('Question', { exact: true }).fill('What drew you to a career in sales?');

    // ── Must-have checks: a Yes/no criteria with a pass rule, an Open-ended without one ──
    const checks = page.getByRole('region', { name: 'Must-have checks' });
    await expect(checks.getByText('No must-have checks. Lexy goes from the introduction to the main interview.')).toBeVisible();
    await saved();
    await checks.getByRole('button', { name: 'Add check' }).click();
    await expect(checks.getByRole('list', { name: 'Kinds of check' }).getByRole('button')).toHaveText([/^Yes\/no criteria/, /^Open-ended/]);
    await checks.getByRole('list', { name: 'Kinds of check' }).getByRole('button', { name: /^Yes\/no criteria/ }).click();
    const notice = checks.getByRole('listitem', { name: /^Check 1 of/ });
    await notice.getByLabel('Topic name').fill('Notice period');
    await notice.getByLabel('Question', { exact: true }).fill('If we made you an offer, how soon could you join?');
    await notice.getByLabel('Counts as a pass when (optional)').fill('Can join within 30 days');
    const noticeDepth = notice.getByRole('group', { name: 'Follow-up depth for Notice period' });
    await expect(noticeDepth.getByRole('button')).toHaveText(['Light', 'Probing']);
    await saved();
    await noticeDepth.getByRole('button', { name: 'Probing' }).click();
    await expect(noticeDepth.getByRole('button', { name: 'Probing' })).toHaveAttribute('aria-pressed', 'true');
    await saved();
    await checks.getByRole('button', { name: 'Add check' }).click();
    await checks.getByRole('list', { name: 'Kinds of check' }).getByRole('button', { name: /^Open-ended/ }).click();
    const shift = checks.getByRole('listitem', { name: /^Check 2 of 2/ });
    await shift.getByLabel('Topic name').fill('Shift timings');
    await shift.getByLabel('Question', { exact: true }).fill('This role works from 11 am to 8 pm, Monday to Saturday. Does that work for you?');
    await expect(shift.getByText('If you leave this empty, this check can never fail. Lexy only makes sure she gets an answer.')).toBeVisible();
    await screen(app, testInfo, '07-editor-intro-and-checks');

    // ── Main interview, section 1: a Competency (Probing) and an Open-ended written by Hiku (Deep) ──
    const main = page.getByRole('region', { name: 'Main interview' });
    const s1 = main.getByRole('listitem', { name: /^Section 1 of/ });
    await s1.getByLabel('Section name').fill('Selling experience');
    await s1.getByLabel('What you want to learn in this section (optional)').fill(S1_GOAL);
    const consultative = s1.getByRole('listitem', { name: /^Topic 1 of/ });
    await consultative.getByLabel('Topic name').fill('Consultative selling');
    await consultative.getByLabel('What you are looking for', { exact: true }).fill(REQ_CONSULTATIVE);
    await consultative.getByLabel('Question', { exact: true }).fill('Walk me through a sale you are proud of, from the first call to the close.');
    await saved();
    await consultative.getByRole('group', { name: 'Follow-up depth for Consultative selling' }).getByRole('button', { name: 'Probing' }).click();
    await expect(consultative.getByText('Probing follow-ups')).toBeVisible();

    await saved();
    await s1.getByRole('button', { name: 'Add topic' }).click();
    const kinds = s1.getByRole('list', { name: 'Kinds of topic' });
    await expect(kinds.getByRole('button')).toHaveText([/^Competency/, /^Yes\/no criteria/, /^Open-ended/]);
    await screen(app, testInfo, '08-add-topic-kinds');
    await kinds.getByRole('button', { name: /^Open-ended/ }).click();
    const objection = s1.getByRole('listitem', { name: /^Topic 2 of 2/ });
    await expect(objection.getByLabel('Topic name')).toBeFocused();
    await objection.getByLabel('Topic name').fill('Handling a price objection');
    await objection.getByLabel('What you are looking for (optional)').fill(REQ_OBJECTION);
    await saved();
    await objection.getByRole('switch', { name: "Write it from what I'm looking for" }).click();
    await objection.getByRole('button', { name: 'Write question' }).click();
    await expect(objection.getByLabel('Question', { exact: true })).toHaveValue(
      'Tell me about a time when handling a price objection really mattered in your work. What did you do, and what happened?',
    );
    await expect(objection.getByText('Written by Hiku from the topic, the section goal, the role and the job description. You can edit it.')).toBeVisible();
    await expect(objection.getByRole('button', { name: 'Write again' })).toBeVisible();
    await saved();
    await objection.getByRole('group', { name: 'Follow-up depth for Handling a price objection' }).getByRole('button', { name: 'Deep' }).click();
    await objection.getByRole('switch', { name: "Fit it to each candidate's resume" }).click();
    await expect(objection.getByRole('switch', { name: "Fit it to each candidate's resume" })).toHaveAttribute('aria-checked', 'true');
    const generated = writesTo(app, 'POST', /\/generate\/question$/);
    expect(generated).toHaveLength(1);
    expect(generated[0]?.body).toMatchObject({ section_goal: S1_GOAL, topic: { title: 'Handling a price objection', kind: 'open_ended', requirements: REQ_OBJECTION } });
    await screen(app, testInfo, '09-editor-question-by-hiku');

    // ── Main interview, section 2: a Competency (Light) and a Yes/no criteria ──
    await saved();
    await main.getByRole('button', { name: 'Add section' }).click();
    const s2 = main.getByRole('listitem', { name: /^Section 2 of 2/ });
    await expect(s2.getByLabel('Section name')).toBeFocused();
    await s2.getByLabel('Section name').fill('Working style');
    const target = s2.getByRole('listitem', { name: /^Topic 1 of/ });
    await target.getByLabel('Topic name').fill('Target ownership');
    await target.getByLabel('What you are looking for', { exact: true }).fill(REQ_TARGET);
    await target.getByLabel('Question', { exact: true }).fill('Tell me about a month when you were behind your target. What did you do?');
    await saved();
    await s2.getByRole('button', { name: 'Add topic' }).click();
    await s2.getByRole('list', { name: 'Kinds of topic' }).getByRole('button', { name: /^Yes\/no criteria/ }).click();
    const saturday = s2.getByRole('listitem', { name: /^Topic 2 of 2/ });
    await saturday.getByLabel('Topic name').fill('Can work Saturdays');
    await saturday.getByLabel('What you are looking for', { exact: true }).fill(REQ_SATURDAY);
    await saturday.getByLabel('Question', { exact: true }).fill('This role works on Saturdays, with a weekday off instead. Would that work for you?');
    await expect(saturday.getByText('Rated as met or not met. What a not-met answer does is set on the Scorecard tab.')).toBeVisible();

    // ── Closing ───────────────────────────────────────────────────────
    const closing = page.getByRole('region', { name: 'Closing' });
    // The starter's closing question is complete, so it opens folded: one row with its name, time and question.
    const yourQuestions = closing.getByRole('list', { name: 'Closing questions' }).getByRole('listitem', { name: /Your questions$/ });
    await expect(yourQuestions.getByRole('button', { name: /^Open: closing question 1, Your questions$/ })).toHaveAttribute('aria-expanded', 'false');
    await expect(yourQuestions).toContainText('About 2 min');
    await expect(yourQuestions).toContainText('What would you like to ask me about the role or the team?');
    await expect(yourQuestions.getByLabel('Topic name')).toBeHidden();
    await expect(closing.getByRole('switch', { name: "Answer the candidate's questions" })).toHaveAttribute('aria-checked', 'true');
    await closing.getByLabel('What Lexy says at the end (optional)').fill(CLOSING_NOTE);

    // The estimate: 170 s fixed (two sections) + warm-up 90 + checks 60 and 90 + section 1 240 and 300 +
    // section 2 90 and 30 + closing 90 = 1160 s, shown rounded up.
    await expect(page.getByText('Estimated length: about 20 minutes', { exact: true })).toBeVisible();
    await expect(s1).toContainText('2 topics, about 9 min');
    await expect(main).toContainText('About 12 min');
    // Saved: the fake API holds every block as typed.
    await expect.poll(() => lexyBotState(app.db, botId)?.script.wrapup.closing_note, { timeout: 15_000 }).toBe(CLOSING_NOTE);
    await expect(page.getByText('All changes saved')).toBeVisible();
    const savedScript = lexyBotState(app.db, botId)!.script;
    expect(savedScript.intro).toMatchObject({ intro_text: NEW_INTRO, small_talk: true, topics: [{ kind: 'open_ended', title: 'What drew you to sales' }] });
    expect(savedScript.qualifications.topics.map((t) => [t.kind, t.title, t.depth, t.pass_rule])).toEqual([
      ['criteria', 'Notice period', 'probing', 'Can join within 30 days'],
      ['open_ended', 'Shift timings', 'minimal', ''],
    ]);
    expect(savedScript.core.sections.map((s) => [s.title, s.topics.map((t) => [t.kind, t.title, t.depth, t.question.mode, t.personalise])])).toEqual([
      ['Selling experience', [['competency', 'Consultative selling', 'probing', 'typed', false], ['open_ended', 'Handling a price objection', 'deep_dive', 'generated', true]]],
      ['Working style', [['competency', 'Target ownership', 'minimal', 'typed', false], ['criteria', 'Can work Saturdays', 'minimal', 'typed', false]]],
    ]);
    await screen(app, testInfo, '10-editor-filled-with-estimate');

    // ── Settings: no maximum length; the estimate is shown once, on Questions ──
    await saved();
    await page.getByRole('tab', { name: 'Settings' }).click();
    await app.settle();
    await expect(page.getByLabel(/Maximum length/)).toHaveCount(0);
    await expect(page.getByText(/Estimated length/)).toHaveCount(0);
    await expect(page.getByText(/Lexy paces the interview/)).toHaveCount(0);
    await screen(app, testInfo, '11-settings-no-maximum');
    await page.getByLabel('Role name Lexy says').fill('Inside Sales Associate');
    await page.getByLabel('Job description (optional)').fill('The Inside Sales Associate calls people who asked about our programmes and helps them choose one.');
    await page.getByLabel('Facts Lexy may share (optional)').fill('The role is based in our Pune office.\nThe shift is 11 am to 8 pm, Monday to Saturday.');
    await expect.poll(() => lexyBotState(app.db, botId)?.settings.candidate_facts, { timeout: 15_000 }).toContain('Pune office');
    expect(lexyBotState(app.db, botId)!.settings).toMatchObject({ name: NEW_NAME, role_name: 'Inside Sales Associate', max_minutes: 30 });
    // Every save the page sent held the retired max_minutes at 30.
    expect(writesTo(app, 'PUT', /\/draft$/).every((w) => (w.body?.settings as { max_minutes?: unknown } | undefined)?.max_minutes === 30)).toBe(true);
    await screen(app, testInfo, '12-settings-filled');

    // Back on Questions: the question Hiku wrote says the role details changed since.
    await page.getByRole('tab', { name: 'Questions' }).click();
    await app.settle();
    const objectionAgain = page.getByRole('region', { name: 'Main interview' }).getByRole('listitem', { name: /^Topic 2 of 2: Handling a price objection$/ });
    await expect(objectionAgain.getByText('Written before the role details changed. Write again?')).toBeVisible({ timeout: 15_000 });
    await screen(app, testInfo, '12b-questions-role-details-changed');

    // ── Scorecard: the rateable topics, equal weights ─────────────────
    await page.getByRole('tab', { name: 'Scorecard' }).click();
    await app.settle();
    await expect(page.getByRole('heading', { name: 'Rated topics' })).toBeVisible();
    await expect(page.getByRole('list', { name: 'Rated topics' }).getByRole('listitem')).toHaveCount(3);
    await expect(page.getByRole('heading', { name: 'Yes/no criteria' })).toBeVisible();
    await screen(app, testInfo, '13-scorecard-new-bot');

    // ── Go live: a short confirmation first ───────────────────────────
    await page.getByRole('button', { name: 'Go live' }).click();
    const confirmLive = page.getByRole('dialog', { name: `Go live with ${NEW_NAME}?` });
    await expect(confirmLive.getByText('4 topics, estimated length about 20 minutes')).toBeVisible();
    await expect(confirmLive.getByText('Not on any job yet')).toBeVisible();
    await expect(confirmLive.getByText('Must-have checks, Shift timings: This check has no pass rule, so it can never fail. Lexy only makes sure she gets an answer.')).toBeVisible();
    expect(writesTo(app, 'POST', /\/publish$/)).toEqual([]);
    await screen(app, testInfo, '13b-go-live-confirm');
    await confirmLive.getByRole('button', { name: 'Go live' }).click();
    // Said once, in the success notice.
    await expect(page.getByText(`${NEW_NAME} is live, as version 1.`)).toHaveCount(1);
    await expect(page.getByText(`${NEW_NAME} is live, as version 1.`)).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 }).getByText('Live', { exact: true })).toBeVisible();
    expect(writesTo(app, 'POST', /\/publish$/).map((w) => w.body?.go_live)).toEqual([true]);
    expect(lexyBotState(app.db, botId)?.status).toBe('live');
    await screen(app, testInfo, '14-new-bot-live');
    app.expectHealthy();
  });

  test('a draft that cannot go live lists what to fix, each line opens its field, and fixing one counts down', async ({ app, page }, testInfo) => {
    test.setTimeout(120_000);
    armLexyBots(app.db);
    await app.goto(`/roles/lexy/${LB_BOT_INVALID}`);
    await expect(page.getByRole('heading', { level: 1 })).toContainText(LB_NAME_INVALID);
    await expect(page.getByText('Estimated length: about 7 minutes', { exact: true })).toBeVisible();
    // Nothing is called an error before a publish attempt (or before a field loses focus).
    await expect(page.getByText('Write the introduction: 20 to 600 characters.')).toHaveCount(0);

    await page.getByRole('button', { name: 'Go live' }).click();
    const heading = page.getByRole('heading', { name: '7 things to fix before publishing' });
    await expect(heading).toBeFocused();
    await expect(page.getByRole('heading', { name: '1 thing to check (it does not block publishing)' })).toBeVisible();
    // In page order: Introduction, Must-have checks, Main interview by section and topic, then Settings.
    await expect(page.locator('[data-lexy-issues]').getByRole('link')).toHaveText([
      'Introduction: Write the introduction: 20 to 600 characters.',
      'Must-have checks, Notice period: Write the question, up to 400 characters.',
      'Main interview, Sales skills, Topic 1: Give this topic a name.',
      'Main interview, Sales skills, Topic 1: Say what you are looking for: 10 to 1,500 characters.',
      'Main interview, Section 2: Give this section a name.',
      'Main interview, Section 2: Add at least one topic to this section.',
      'Settings, Role name Lexy says: Add the role name Lexy says (Settings).',
      'Must-have checks, Notice period: This check has no pass rule, so it can never fail. Lexy only makes sure she gets an answer.',
    ]);
    // The page refused before asking the API: nothing was published, the bot is still a draft.
    expect(writesTo(app, 'POST', /\/publish$/)).toEqual([]);
    expect(lexyBotState(app.db, LB_BOT_INVALID)?.status).toBe('draft');
    await expect(page.getByText('Write the introduction: 20 to 600 characters.', { exact: true })).toBeVisible();
    await screen(app, testInfo, '15-invalid-draft-what-to-fix');

    await page.getByRole('link', { name: 'Introduction: Write the introduction: 20 to 600 characters.' }).click();
    const introField = page.getByLabel('What Lexy says to introduce the role and the interview');
    await expect(introField).toBeFocused();
    await expect(introField).toHaveAttribute('aria-invalid', 'true');
    await screen(app, testInfo, '16-invalid-draft-field-error');

    // Fixing the introduction: once the save lands the list is one shorter.
    await introField.fill("I'll be talking with you today about the Inside Sales role and your experience so far.");
    await expect(page.getByRole('heading', { name: '6 things to fix before publishing' })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Write the introduction: 20 to 600 characters.', { exact: true })).toHaveCount(0);

    // A Settings line switches tab and focuses its field.
    await page.getByRole('link', { name: /^Settings, Role name Lexy says:/ }).click();
    await expect(page.getByRole('tab', { name: 'Settings' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByLabel('Role name Lexy says')).toBeFocused();
    await expect(page.getByText('Add the role name Lexy says (Settings).', { exact: true })).toBeVisible();
    await screen(app, testInfo, '17-invalid-draft-settings-line');
    app.expectHealthy();
  });

  test('a ready draft goes live and is attached to a job; a job on another bot asks before switching', async ({ app, page }, testInfo) => {
    test.setTimeout(120_000);
    armLexyBots(app.db);
    await app.goto(`/roles/lexy/${LB_BOT_READY}`);
    await expect(page.getByRole('heading', { level: 1 })).toContainText(LB_NAME_READY);
    await expect(page.getByText('Estimated length: about 11 minutes', { exact: true })).toBeVisible();
    await expect(page.getByText('Draft. Candidates never get a draft. Go live when the questions are ready.')).toBeVisible();
    await screen(app, testInfo, '18-ready-draft');
    // Today's API shape: this draft is held at the old maximum of 20 minutes, and that API publishes the
    // draft it holds. Opening the page saves nothing; Go live saves it once with 30 before publishing.
    expect(lexyBotState(app.db, LB_BOT_READY)?.settings.max_minutes).toBe(20);
    expect(writesTo(app, 'PUT', /\/draft$/)).toEqual([]);

    await page.getByRole('button', { name: 'Go live' }).click();
    const confirmReady = page.getByRole('dialog', { name: `Go live with ${LB_NAME_READY}?` });
    await expect(confirmReady.getByText('Not on any job yet')).toBeVisible();
    const draftAndPublish = () => lexyWrites(app.db)
      .filter((w) => /\/draft$|\/publish$/.test(w.path))
      .map((w) => [w.method, (w.body?.settings as { max_minutes?: unknown } | undefined)?.max_minutes ?? null]);
    expect(draftAndPublish()).toEqual([['PUT', 30]]);
    await confirmReady.getByRole('button', { name: 'Go live' }).click();
    await expect.poll(draftAndPublish).toEqual([['PUT', 30], ['POST', null]]);
    await expect(page.getByText(`${LB_NAME_READY} is live, as version 1.`)).toHaveCount(1);
    await expect(page.getByText(/^Live\. Candidates get version 1, published at /)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Go live' })).toHaveCount(0);
    await screen(app, testInfo, '19-ready-bot-live');

    await page.getByRole('tab', { name: 'Jobs' }).click();
    await app.settle();
    await expect(page.getByRole('heading', { name: 'Jobs that use this bot' })).toBeVisible();
    await expect(page.getByText('No jobs use this bot yet.')).toBeVisible();
    await page.getByRole('button', { name: 'Add a job' }).click();
    const attach = page.getByRole('dialog', { name: `Add a job to ${LB_NAME_READY}` });
    await expect(attach).toBeVisible();
    await app.settle();
    await attach.getByRole('button', { name: /^Job/ }).click();
    const jobs = page.getByRole('listbox', { name: 'Jobs with a live mapping' });
    await expect(jobs.getByRole('option')).toHaveCount(4);
    await expect(jobs.getByRole('option', { name: new RegExp(`^${LB_JOB_TITLES.enterprise}`) })).toContainText(`interview now: ${LB_NAME_LIVE}`);
    await expect(jobs.getByRole('option', { name: new RegExp(`^${LB_JOB_TITLES.midMarket}`) })).toContainText('interview now: Mock call role-play');
    await screen(app, testInfo, '20-attach-job-picker');

    await jobs.getByRole('option', { name: new RegExp(`^${LB_JOB_TITLES.enterprise}`) }).click();
    await attach.getByRole('button', { name: 'Add job' }).click();
    await expect(attach.getByText(`This job uses '${LB_NAME_LIVE}'. Switch it to '${LB_NAME_READY}'? Interviews for this job that have not started yet will use '${LB_NAME_READY}'.`)).toBeVisible();
    await expect(attach.getByRole('button', { name: 'Switch it' })).toBeVisible();
    expect(writesTo(app, 'POST', /\/jobs$/)).toEqual([]);
    await screen(app, testInfo, '21-attach-job-switch-question');

    // Not that one: a job on the mock call instead.
    await attach.getByRole('button', { name: /^Job/ }).click();
    await jobs.getByRole('option', { name: new RegExp(`^${LB_JOB_TITLES.midMarket}`) }).click();
    await attach.getByRole('button', { name: 'Add job' }).click();
    // Attached in one step. The API says 2 interviews were booked before the attach, but this bot's
    // estimate (about 11 minutes) is far under their 45-minute Meet call limit, so nothing more is said.
    await expect(attach).toBeHidden();
    await expect(page.getByText(`${LB_JOB_TITLES.midMarket} now uses ${LB_NAME_READY}. 2 booked interviews will use it too.`)).toBeVisible();
    await expect(page.getByText(/Meet call limit/)).toHaveCount(0);
    const attached = page.getByRole('list', { name: 'Jobs that use this bot' }).getByRole('listitem');
    await expect(attached).toHaveCount(1);
    await expect(attached).toContainText(LB_JOB_TITLES.midMarket);
    await expect(attached).toContainText('AI screening job');
    await expect(attached.getByText('Live', { exact: true })).toBeVisible();
    const midMarketId = app.db.ashby.jobs[9]?.id;
    expect(writesTo(app, 'POST', /\/jobs$/).map((w) => w.body)).toEqual([{ external_job_id: midMarketId }]);
    await screen(app, testInfo, '22-job-attached');
    app.expectHealthy();
  });

  test('a live bot: its full script, Scorecard with Calibrate, Jobs with Remove, Archive refused while attached, Changes', async ({ app, page }, testInfo) => {
    test.setTimeout(120_000);
    armLexyBots(app.db);
    await app.goto(`/roles/lexy/${LB_BOT_LIVE}`);
    await expect(page.getByRole('heading', { level: 1 })).toContainText(LB_NAME_LIVE);
    await expect(page.getByRole('heading', { level: 1 }).getByText('Live', { exact: true })).toBeVisible();
    await expect(page.getByText(/^Live\. Candidates get version 2, published at /)).toBeVisible();
    await expect(page.getByText('Estimated length: about 25 minutes', { exact: true })).toBeVisible();
    const main = page.getByRole('region', { name: 'Main interview' });
    const consultative = main.getByRole('listitem', { name: /^Topic 1 of 3: Consultative selling$/ });
    // Opened, the bot is a compact outline: every topic is one folded row.
    await expect(consultative).toContainText('Competency');
    await expect(consultative).toContainText('Deep follow-ups');
    await expect(consultative).toContainText('About 7 min');
    await expect(consultative.getByRole('button', { name: /^Open: topic 1, Consultative selling$/ })).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByRole('textbox', { name: 'Topic name' })).toHaveCount(0);
    await screen(app, testInfo, '23-live-bot-questions');
    await page.getByRole('button', { name: 'Open all' }).click();
    await expect(page.getByRole('button', { name: 'Fold all' })).toBeFocused();
    await expect(consultative.getByRole('switch', { name: "Fit it to each candidate's resume" })).toHaveAttribute('aria-checked', 'true');
    await expect(consultative.getByRole('radiogroup', { name: 'How answers are rated' }).getByRole('radio')).toHaveText(['Strong no', 'No', 'Mixed', 'Yes', 'Strong yes']);
    const objections = main.getByRole('listitem', { name: /^Topic 2 of 3: Handling objections$/ });
    await expect(objections.getByRole('switch', { name: "Write it from what I'm looking for" })).toHaveAttribute('aria-checked', 'true');
    await expect(objections.getByRole('button', { name: 'Write again' })).toBeVisible();
    await expect(objections.getByText('Question out of date')).toHaveCount(0);
    await expect(main.getByRole('listitem', { name: /^Topic 3 of 3: Has carried a monthly target$/ })).toContainText('Yes/no criteria');
    await expect(main.getByRole('listitem', { name: /^Topic 1 of 3: A day of calls$/ })).toContainText('Open-ended');
    await screen(app, testInfo, '23b-live-bot-questions-open');

    // ── Scorecard and Calibrate ───────────────────────────────────────
    await page.getByRole('tab', { name: 'Scorecard' }).click();
    await app.settle();
    await expect(page.getByRole('list', { name: 'Rated topics' }).getByRole('listitem')).toHaveCount(4);
    await expect(page.getByRole('list', { name: 'Yes/no criteria' })).toContainText('Has carried a monthly target');
    await page.getByRole('button', { name: 'Calibrate' }).click();
    await app.settle();
    const past = page.getByRole('table', { name: 'Past interviews of this bot' });
    await expect(past.getByRole('row')).toHaveCount(6);
    await page.getByRole('button', { name: 'Preview with these settings' }).click();
    await expect(page.getByText('1 Select, 2 Borderline, 1 Reject, 1 without a result')).toBeVisible();
    await expect(page.getByText('1 Select, 1 Borderline, 2 Reject, 1 without a result')).toBeVisible();
    await expect(page.getByRole('list', { name: 'Results that would change' })).toContainText('Karan Malhotra');
    await screen(app, testInfo, '24-live-bot-scorecard-calibrate');

    // ── Jobs: Remove says what booked interviews get ──────────────────
    await page.getByRole('tab', { name: 'Jobs' }).click();
    await app.settle();
    const row = page.getByRole('list', { name: 'Jobs that use this bot' }).getByRole('listitem');
    await expect(row).toHaveCount(1);
    await expect(row).toContainText(LB_JOB_TITLES.enterprise);
    await row.getByRole('button', { name: `Remove ${LB_JOB_TITLES.enterprise}` }).click();
    const remove = page.getByRole('dialog', { name: `Remove ${LB_JOB_TITLES.enterprise} from ${LB_NAME_LIVE}?` });
    await expect(remove.getByText('2 interviews for this job are booked on this bot and not started yet. This choice decides what they get. 1 more was sent with this bot directly and keeps it either way.')).toBeVisible();
    await expect(remove.getByRole('radio', { name: `Keep interviews already booked on '${LB_NAME_LIVE}' (recommended)` })).toBeChecked();
    await screen(app, testInfo, '25-live-bot-remove-job');
    await remove.getByRole('button', { name: 'Cancel' }).click();
    await expect(remove).toBeHidden();
    expect(writesTo(app, 'DELETE', /\/jobs\//)).toEqual([]);

    // ── Archive while attached: not offered, with the reason (it would fail after the press) ──
    await page.getByRole('button', { name: `More actions for ${LB_NAME_LIVE}` }).click();
    const archiveItem = page.getByRole('menuitem', { name: /^Archive/ });
    await expect(archiveItem).toHaveAttribute('aria-disabled', 'true');
    await expect(page.getByRole('menuitem', { name: /^Take offline/ })).toHaveAttribute('aria-disabled', 'true');
    await expect(page.getByRole('menu').getByText('Remove it from its jobs first').first()).toBeVisible();
    await screen(app, testInfo, '26-live-bot-archive-not-offered');
    await archiveItem.click({ force: true });
    await expect(page.getByRole('dialog', { name: 'Archive this bot?' })).toHaveCount(0);
    expect(writesTo(app, 'POST', /\/archive$/)).toEqual([]);
    expect(lexyBotState(app.db, LB_BOT_LIVE)?.status).toBe('live');
    await page.keyboard.press('Escape');

    // ── Changes ───────────────────────────────────────────────────────
    await page.getByRole('tab', { name: 'Changes' }).click();
    await app.settle();
    await expect(page.getByRole('list', { name: 'Versions' }).getByRole('listitem')).toHaveCount(2);
    await expect(page.getByRole('list', { name: 'Versions' }).getByRole('listitem').first()).toContainText('Version 2');
    await expect(page.getByRole('list', { name: 'Status and job changes' })).toContainText(`Attached to ${LB_JOB_TITLES.enterprise}.`);
    await expect(page.getByRole('button', { name: 'Copy into draft: version 1' })).toBeVisible();
    await screen(app, testInfo, '27-live-bot-changes');
    app.expectHealthy();
  });

  test("Send R1 offers the candidate's job bot, suggested and chosen first", async ({ app, page }, testInfo) => {
    const candidate = app.db.candidates.find((c) => c.name === 'Meera Iyer');
    expect(candidate).toBeDefined();
    armLexyBots(app.db, { sendCandidateId: candidate!.id });
    // R1 can take a send here (the harness answers `disabled`); answered as app.e2e.ts answers its overrides.
    await page.route(`${MOCK_API_ORIGIN}/api/interview-rounds/availability`, (route) =>
      route.request().method() === 'GET'
        ? route.fulfill({ status: 200, headers: CORS_HEADERS(route), contentType: 'application/json', body: JSON.stringify({ state: 'ready', hold_minutes: 55 }) })
        : route.fallback(),
    );
    await app.goto(`/candidates/${candidate!.id}?tab=r1`);
    await page.getByRole('button', { name: 'Send R1' }).click();
    const well = page.getByRole('group', { name: 'Send R1 to Meera Iyer' });
    await expect(well.getByText('Loading the interviews you can send…')).toHaveCount(0);
    const picker = well.getByRole('button', { name: /^Interview/ });
    await expect(picker).toContainText(`${LB_NAME_LIVE} (suggested)`);
    await expect(well.getByText('Structured interview, about 25 min. Lexy asks its questions and rates each topic. Suggested: it is set for this candidate’s job.')).toBeVisible();
    await expect(well).toContainText(`This creates a one-time link to the “${LB_NAME_LIVE}” interview with Lexy.`);
    await expect(well.getByRole('button', { name: 'Create link' })).toBeDisabled();
    await well.getByRole('checkbox', { name: 'I confirm this candidate is located in India.' }).check();
    await expect(well.getByRole('button', { name: 'Create link' })).toBeEnabled();
    await screen(app, testInfo, '28-send-r1-bot-suggested');

    await picker.click();
    const options = page.getByRole('listbox', { name: 'Interviews' }).getByRole('option');
    await expect(options).toHaveCount(2);
    await expect(options.nth(0)).toContainText('Mock call role-play');
    await expect(options.nth(1)).toContainText(`${LB_NAME_LIVE} (suggested)`);
    await screen(app, testInfo, '29-send-r1-interview-picker');
    await page.keyboard.press('Escape');
    // Nothing was sent.
    expect(app.calls.filter((c) => c.method === 'POST' && /\/interview-rounds$/.test(new URL(c.url).pathname))).toEqual([]);
    app.expectHealthy();
  });

  test('the R1 interviews list names the bot and shows its verdict word, never the number', async ({ app, page }, testInfo) => {
    armLexyBots(app.db);
    await app.goto('/interviews');
    await expect(page.getByRole('heading', { level: 1, name: 'R1 interviews' })).toBeVisible();
    const scored = page.getByRole('row').filter({ hasText: 'Priya Nair' });
    await expect(scored).toContainText(LB_NAME_LIVE);
    await expect(scored).not.toContainText('62');
    const cut = page.getByRole('row').filter({ hasText: 'Sameer Khanna' });
    await expect(cut).toContainText('Cut short: not enough of the interview to rate.');
    await screen(app, testInfo, '30-r1-interviews-list');
    app.expectHealthy();
  });

  test('R1 settings says its scores are for the mock call only', async ({ app, page }, testInfo) => {
    armLexyBots(app.db);
    await app.goto('/admin/r1');
    await expect(page.getByText('These scores apply to the mock call only. Each interview bot uses the Select and Borderline settings on its own Scorecard tab.')).toBeVisible();
    await screen(app, testInfo, '31-r1-settings-note');
    app.expectHealthy();
  });
});
