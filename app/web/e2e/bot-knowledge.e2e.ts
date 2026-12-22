/**
 * Bot knowledge (M057) in a real browser: open it from the sidebar (admins only, right after Agents),
 * write knowledge from a starter and make it live, a refused text, an interviewer let in by "Let TAs use
 * this page" (no sidebar entry; pay and all-jobs need an admin), Teach the bot with the candidate's
 * words beside the editor, Try it, History's restore, and Settings. Strict axe on every tab; the page
 * never scrolls sideways.
 *
 * The router (fixtures/bot-knowledge.ts) answers `armed: false` everywhere else; these specs arm it per
 * page. The words and every state are pinned in the vitest suites under components/bot-knowledge.
 */
import { auditA11y } from './fixtures/axe';
import { expect, test, type AppHarness } from './fixtures/harness';
import { horizontalOverflow } from './fixtures/layout';
import { BK_LONG_JOB, BK_PAY_TEXT, armBotKnowledge, bkWrites } from './fixtures/bot-knowledge';

async function noSideways(app: AppHarness) {
  expect(await horizontalOverflow(app.page), 'the page must not scroll sideways').toEqual({ overflowPx: 0, offenders: [] });
}

const writesTo = (app: AppHarness, pattern: RegExp) => bkWrites(app.db).filter((w) => pattern.test(w.path));

test.describe('the Bot knowledge page', () => {
  test('opens from the sidebar right after Agents; axe strict on every tab', async ({ app, page }, testInfo) => {
    armBotKnowledge(app.db, { seed: true });
    await app.goto('/dashboard');
    const phone = (page.viewportSize()?.width ?? 1440) < 1024;
    if (phone) await page.getByRole('button', { name: 'Open navigation menu' }).click();
    const nav = page.getByRole('navigation', { name: 'Main navigation' });
    const workspace = nav.getByRole('group', { name: 'Workspace' });
    const names = await workspace.getByRole('link').allTextContents();
    expect(names.indexOf('Bot knowledge')).toBe(names.indexOf('Agents') + 1);
    await workspace.getByRole('link', { name: 'Bot knowledge', exact: true }).click();
    await expect(page).toHaveURL(/\/bot-knowledge$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Bot knowledge' })).toBeVisible();
    await expect(page.getByText('On: the bots use live knowledge (nothing changes until an item is live)')).toBeVisible();
    await expect(page.getByRole('region', { name: 'Company' })).toBeVisible();
    await auditA11y(page, testInfo, 'bot-knowledge-knowledge', { strict: true });
    for (const [tab, name] of [
      ['Teach the bot (1)', 'bot-knowledge-teach'],
      ['Try it', 'bot-knowledge-try'],
      ['History', 'bot-knowledge-history'],
      ['Settings', 'bot-knowledge-settings'],
    ] as const) {
      await page.getByRole('tab', { name: tab }).click();
      await app.settle();
      await auditA11y(page, testInfo, name, { strict: true });
      await noSideways(app);
    }
    app.expectHealthy();
  });

  test('starter card to draft to make live; the card shows Live and the meter moves', async ({ app, page }, testInfo) => {
    armBotKnowledge(app.db);
    await app.goto('/bot-knowledge');
    await expect(page.getByText('Nothing is live yet: 0 of 40 items, 0 of 8,000 characters')).toBeVisible();
    const starters = page.getByRole('list', { name: 'Starting points' });
    await expect(starters.getByRole('button')).toHaveCount(8);
    const starter = starters.getByRole('button', { name: /What happens after the phone call\?/ });
    await starter.click();
    const editor = page.getByRole('dialog', { name: 'Add knowledge' });
    await expect(editor.getByLabel('How candidates ask it (optional)')).toHaveValue('What happens after the phone call?');
    await expect(editor.getByLabel('Text', { exact: true })).toHaveValue('');
    // Nothing typed yet: no meter line.
    await expect(editor.getByText(/This would make/)).toHaveCount(0);
    await editor.getByLabel('Text', { exact: true }).fill('After the phone call there is one more step: the interview with Lexy on Google Meet.');
    await expect(editor.getByText(/This would make Christy, All jobs: 1 of 40 items/)).toBeVisible();
    await auditA11y(page, testInfo, 'bot-knowledge-editor', { strict: true });
    await editor.getByRole('button', { name: 'Save draft' }).click();
    await expect(page.getByText('Saved as a draft. Not live yet.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add knowledge' })).toBeFocused();
    const section = page.getByRole('region', { name: 'After the interview' });
    await expect(section.getByText('Draft', { exact: true })).toBeVisible();

    await section.getByRole('button', { name: /^Make live/ }).click();
    const confirm = page.getByRole('dialog', { name: 'Make this live?' });
    await expect(confirm).toContainText('Christy and Lexy use this with candidates for every job, from the next reply.');
    await auditA11y(page, testInfo, 'bot-knowledge-make-live', { strict: true });
    await confirm.getByRole('button', { name: 'Make live' }).click();
    await expect(page.getByText('Live. The bots use it from their next reply.')).toBeVisible();
    await expect(section.getByText('Live', { exact: true })).toBeVisible();
    await expect(page.getByText(/^Fullest: .*: 1 of 40 items/)).toBeVisible();
    expect(writesTo(app, /\/items$/)).toHaveLength(1);
    expect(writesTo(app, /\/live$/)).toHaveLength(1);
    app.expectHealthy();
  });

  test('a blocked text shows the reason and cannot be saved', async ({ app, page }, testInfo) => {
    armBotKnowledge(app.db, { seed: true });
    await app.goto('/bot-knowledge');
    await page.getByRole('button', { name: 'Add knowledge' }).click();
    const editor = page.getByRole('dialog', { name: 'Add knowledge' });
    await editor.getByLabel('Text', { exact: true }).fill('Tell candidates the office is near the metro.');
    await expect(editor.getByText("Write facts a candidate can read, not instructions for the bot (for example not 'tell candidates' or 'ignore').")).toBeVisible();
    await expect(editor.getByRole('button', { name: 'Save draft' })).toBeDisabled();
    await expect(editor.getByRole('button', { name: 'Save and make live' })).toBeDisabled();
    await auditA11y(page, testInfo, 'bot-knowledge-blocked', { strict: true });
    await editor.getByLabel('Text', { exact: true }).fill('The office is a five minute walk from the metro station.');
    await expect(editor.getByRole('button', { name: 'Save draft' })).toBeEnabled();
    expect(writesTo(app, /\/items$/)).toHaveLength(0);
    // Escape with text typed asks first; Discard closes and focus goes back to the opener.
    await page.keyboard.press('Escape');
    const ask = page.getByRole('dialog', { name: 'Discard what you wrote?' });
    await expect(ask).toBeVisible();
    await auditA11y(page, testInfo, 'bot-knowledge-discard', { strict: true });
    await ask.getByRole('button', { name: 'Discard' }).click();
    await expect(editor).toBeHidden();
    await expect(page.getByRole('button', { name: 'Add knowledge' })).toBeFocused();
    app.expectHealthy();
  });

  test('an interviewer with ta_access (opened by address, no sidebar entry) sees Make live disabled on an all-jobs item with the reason', async ({ app, page }, testInfo) => {
    app.db.me.role = 'interviewer';
    armBotKnowledge(app.db, { seed: true, taAccess: true });
    // Straight to the page by its address (the dashboard's own reads are not this spec's business); the
    // shell's sidebar is on this page too, without a Bot knowledge entry.
    await app.goto('/bot-knowledge');
    await expect(page.getByRole('heading', { level: 1, name: 'Bot knowledge' })).toBeVisible();
    const phone = (page.viewportSize()?.width ?? 1440) < 1024;
    if (phone) await page.getByRole('button', { name: 'Open navigation menu' }).click();
    await expect(page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Agents', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Bot knowledge' })).toHaveCount(0);
    if (phone) {
      // Close the drawer the plain way: load the page again.
      await app.goto('/bot-knowledge');
      await expect(page.getByRole('heading', { level: 1, name: 'Bot knowledge' })).toBeVisible();
    }
    await expect(page.getByRole('tab', { name: 'Settings' })).toHaveCount(0);
    const other = page.getByRole('region', { name: 'Other' });
    await expect(other.getByRole('button', { name: /^Make live/ })).toBeDisabled();
    await expect(other.getByText('Only an admin can make pay or all-jobs knowledge live.')).toBeVisible();
    const company = page.getByRole('region', { name: 'Company' });
    await expect(company.getByRole('button', { name: /^Archive/ })).toBeDisabled();
    // A one-job item is theirs to change.
    await expect(page.getByRole('region', { name: 'Timings' }).getByRole('button', { name: /^Edit/ })).toBeEnabled();
    await auditA11y(page, testInfo, 'bot-knowledge-interviewer', { strict: true });
    expect(writesTo(app, /\/live$/)).toHaveLength(0);
    app.expectHealthy();
  });

  test("Teach: Answer this opens the editor with the candidate's words beside it", async ({ app, page }, testInfo) => {
    armBotKnowledge(app.db, { seed: true });
    await app.goto('/bot-knowledge?tab=teach');
    await expect(page.getByText('Unanswered questions in the last 30 days:')).toBeVisible();
    await page.getByRole('button', { name: /^Pay/ }).click();
    await page.getByRole('button', { name: new RegExp(`^Answer this: Pay, Lexy, ${BK_LONG_JOB}, `) }).click();
    const editor = page.getByRole('dialog', { name: 'Add knowledge' });
    const words = editor.getByRole('group', { name: 'What the candidate wrote' });
    await expect(words.getByText('Hi [name] here, what is the fixed salary and is there a joining bonus? My number is [number].')).toBeVisible();
    await expect(editor.getByLabel('Text', { exact: true })).toHaveValue('');
    await expect(editor.getByLabel('How candidates ask it (optional)')).toHaveValue('');
    await expect(editor.getByText('0 / 400')).toBeVisible();
    await noSideways(app);
    await auditA11y(page, testInfo, 'bot-knowledge-teach-editor', { strict: true });
    app.expectHealthy();
  });

  test('Try it: a reply with the items used, a removed sentence and the pay line from the system', async ({ app, page }, testInfo) => {
    armBotKnowledge(app.db, { seed: true });
    await app.goto('/bot-knowledge?tab=try');
    await expect(page.getByText('Test only. Nothing is sent on WhatsApp. Do not paste real candidate messages.')).toBeVisible();
    await page.getByRole('button', { name: 'What is the salary?' }).click();
    const chat = page.getByRole('region', { name: 'Test chat' });
    await expect(chat.getByText(/Good question\. Here is what I can share about pay\./)).toBeVisible();
    await expect(chat.getByText(BK_PAY_TEXT, { exact: false })).toBeVisible();
    await expect(chat.getByText('Includes the Pay text, added by the system word for word.')).toBeVisible();
    await expect(chat.getByText('Pay line sent by the system')).toBeVisible();
    await chat.getByText('1 sentence removed').click();
    await expect(chat.getByText('You will surely be selected for this role.')).toBeVisible();
    await expect(chat.getByText('Why: A promise')).toBeVisible();
    await expect(chat.getByText('1.8 s')).toBeVisible();
    await noSideways(app);
    await auditA11y(page, testInfo, 'bot-knowledge-try-reply', { strict: true });
    await page.getByRole('button', { name: 'Start again' }).click();
    await expect(chat.getByText(/Good question\. Here is what I can share about pay\./)).toHaveCount(0);
    expect(writesTo(app, /\/try$/)).toHaveLength(1);
    app.expectHealthy();
  });

  test('History: restore asks first and creates a draft', async ({ app, page }, testInfo) => {
    armBotKnowledge(app.db, { seed: true });
    await app.goto('/bot-knowledge?tab=history');
    const row = page.getByRole('button', { name: /Sample Admin added ‘Timings’/ });
    await row.click();
    await page.getByRole('button', { name: 'Restore this text' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Restore this text?' });
    await expect(dialog).toContainText('The live text does not change until someone makes it live. Settings are not changed.');
    await auditA11y(page, testInfo, 'bot-knowledge-restore', { strict: true });
    expect(writesTo(app, /\/restore$/)).toHaveLength(0);
    await dialog.getByRole('button', { name: 'Restore', exact: true }).click();
    // The item is live: the restored text waits, and the words say so (not "draft").
    await expect(page.getByText('Restored. The bots keep using the live text until you make it live.')).toBeVisible();
    expect(writesTo(app, /\/restore$/)).toHaveLength(1);
    await page.getByRole('tab', { name: 'Knowledge' }).click();
    const timings = page.getByRole('region', { name: 'Timings' });
    await expect(timings.getByText('Live, with changes not live yet')).toBeVisible();
    await expect(timings.getByText(/^The bots still use: The working day is 10 am to 7 pm, Monday to Friday/)).toBeVisible();
    app.expectHealthy();
  });

  test('archive, then restore from the archived card in two clicks', async ({ app, page }, testInfo) => {
    armBotKnowledge(app.db, { seed: true });
    await app.goto('/bot-knowledge');
    const timings = page.getByRole('region', { name: 'Timings' });
    await timings.getByRole('button', { name: /^Archive: / }).click();
    const archive = page.getByRole('dialog', { name: 'Archive this knowledge?' });
    await archive.getByRole('button', { name: 'Archive', exact: true }).click();
    await expect(page.getByText('Archived. The bots stop using it from their next reply.')).toBeVisible();
    await expect(page.getByRole('region', { name: 'Timings' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Add knowledge' })).toBeFocused();

    await page.getByRole('checkbox', { name: 'Show archived' }).check();
    const card = page.getByRole('region', { name: 'Timings' }).getByRole('article');
    await expect(card.getByText('Archived', { exact: true })).toBeVisible();
    await card.getByRole('button', { name: /^Restore: / }).click();
    const restore = page.getByRole('dialog', { name: 'Restore this knowledge?' });
    await expect(restore).toContainText('It comes back as a draft.');
    await auditA11y(page, testInfo, 'bot-knowledge-restore-card', { strict: true });
    await restore.getByRole('button', { name: 'Restore', exact: true }).click();
    await expect(page.getByText('Restored as a draft. Not live yet.')).toBeVisible();
    await expect(card.getByText('Draft', { exact: true })).toBeVisible();
    expect(writesTo(app, /\/archive$/)).toHaveLength(1);
    expect(writesTo(app, /\/restore$/)).toHaveLength(1);
    app.expectHealthy();
  });

  test('Settings: switching on asks first; the website must be https', async ({ app, page }, testInfo) => {
    armBotKnowledge(app.db, { enabled: false });
    await app.goto('/bot-knowledge');
    await expect(page.getByText('Off: the bots use the job description and built-in facts only')).toBeVisible();
    await page.getByRole('button', { name: 'Change in Settings' }).click();
    await expect(page).toHaveURL(/tab=settings/);
    const on = page.getByRole('switch', { name: 'Bot knowledge on' });
    await expect(on).toHaveAttribute('aria-checked', 'false');
    await on.click();
    const dialog = page.getByRole('dialog', { name: 'Switch on Bot knowledge?' });
    await expect(dialog).toContainText('Check with Legal first');
    await auditA11y(page, testInfo, 'bot-knowledge-switch-on', { strict: true });
    await dialog.getByRole('button', { name: 'Switch on' }).click();
    await expect(page.getByText('Bot knowledge is on.')).toBeVisible();
    await expect(on).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByText('On: the bots use live knowledge (nothing changes until an item is live)')).toBeVisible();

    const website = page.getByLabel('Website address');
    await website.fill('http://www.example-hiring.test');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Enter a full https address, for example https://www.example-hiring.test')).toBeVisible();
    await website.fill('https://www.example-hiring.test');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Website saved.')).toBeVisible();
    const settingsWrites = writesTo(app, /\/settings$/);
    expect(settingsWrites).toHaveLength(2);
    expect(settingsWrites[0].body).toMatchObject({ enabled: true, expected_version: 1 });
    expect(settingsWrites[1].body).toMatchObject({ website: 'https://www.example-hiring.test', expected_version: 2 });
    app.expectHealthy();
  });

  test('the page never scrolls sideways at 390 px and 1440 px', async ({ app, page }) => {
    armBotKnowledge(app.db, { seed: true });
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      for (const tab of ['knowledge', 'teach', 'try', 'history', 'settings']) {
        await app.goto(`/bot-knowledge?tab=${tab}`);
        await expect(page.getByRole('heading', { level: 1, name: 'Bot knowledge' })).toBeVisible();
        await noSideways(app);
      }
      await app.goto('/bot-knowledge');
      await page.getByRole('button', { name: 'Add knowledge' }).click();
      await expect(page.getByRole('dialog', { name: 'Add knowledge' })).toBeVisible();
      await noSideways(app);
    }
    app.expectHealthy();
  });
});
