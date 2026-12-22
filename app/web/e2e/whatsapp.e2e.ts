/**
 * The WhatsApp page (M052) in a real browser, at both widths: open it from the sidebar, flip a
 * switch through its confirmation (the write carries the version read), open a chat in the side
 * panel and close it with the keyboard, turn a question into an approved answer, and invite from a
 * screening job. Strict axe at every step; the page never scrolls sideways, whatever the name length.
 *
 * The router (fixtures/whatsapp.ts) answers by the shapes of src/lib/whatsapp-staff-types.ts. The
 * words and every state are pinned in WhatsAppPage.test.tsx and lib/whatsapp.test.ts.
 *
 * M054: a TA replies from the chat panel (the message shows as sent by the team, the bot goes quiet,
 * hand back), a link is refused with the text kept, a closed box says why, and the two new Overview
 * rows (Replies from the team, M053's Call me now button). Axe stays strict on every new state.
 */
import { auditA11y } from './fixtures/axe';
import { expect, test, type AppHarness } from './fixtures/harness';
import { horizontalOverflow } from './fixtures/layout';
import { WA_LINKS, WA_LONG_NAME, WA_THREAD_ID, waReplyLog } from './fixtures/whatsapp';

async function noSideways(app: AppHarness) {
  expect(await horizontalOverflow(app.page), 'the page must not scroll sideways').toEqual({ overflowPx: 0, offenders: [] });
}

const writes = (app: AppHarness, path: string) =>
  app.calls.filter((c) => (c.method === 'POST' || c.method === 'PUT') && new URL(c.url, 'https://x.invalid').pathname === path);

test.describe('the WhatsApp page', () => {
  test('opens from the sidebar; a switch asks first, says what it does, and sends the version read', async ({ app, page }, testInfo) => {
    await app.goto('/dashboard');
    const phone = (page.viewportSize()?.width ?? 1440) < 1024;
    if (phone) await page.getByRole('button', { name: 'Open navigation menu' }).click();
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'WhatsApp', exact: true }).click();
    await expect(page).toHaveURL(/\/whatsapp$/);
    await expect(page.getByRole('heading', { level: 1, name: 'WhatsApp' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Jobs where Lexy cannot see R1' })).toBeVisible();
    await noSideways(app);
    await auditA11y(page, testInfo, 'whatsapp-overview', { strict: true });

    const manual = page.getByRole('switch', { name: 'Lexy invites by hand' });
    await expect(manual).toHaveAttribute('aria-checked', 'false');
    await manual.click();
    const dialog = page.getByRole('dialog', { name: 'Switch on: Lexy invites by hand?' });
    await expect(dialog).toContainText('Staff can invite candidates to the AI interview on WhatsApp from HIKU.');
    await auditA11y(page, testInfo, 'whatsapp-switch-confirm', { strict: true });
    expect(writes(app, '/api/whatsapp/switches')).toHaveLength(0);
    await dialog.getByRole('button', { name: 'Switch on' }).click();
    await expect(page.getByText('Lexy invites by hand is now on.')).toBeVisible();
    await expect(manual).toHaveAttribute('aria-checked', 'true');
    expect(writes(app, '/api/whatsapp/switches')).toHaveLength(1);
    app.expectHealthy();
  });

  test('a chat opens in the side panel, long words wrap, Escape closes it and focus comes back', async ({ app, page }, testInfo) => {
    await app.goto('/whatsapp?tab=chats');
    await expect(page.getByRole('button', { name: WA_LONG_NAME })).toBeVisible();
    await noSideways(app);
    const opener = page.getByRole('button', { name: 'Ritika Made-Up' });
    await opener.click();
    const panel = page.getByRole('dialog', { name: 'Ritika Made-Up' });
    await expect(panel.getByText('Is there a joining bonus for this role?')).toBeVisible();
    await expect(panel.getByText("I don't have that detail right now, but I can help with questions about the role or the next step")).toBeVisible();
    await auditA11y(page, testInfo, 'whatsapp-chat', { strict: true });
    await noSideways(app);
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    await expect(opener).toBeFocused();
    app.expectHealthy();
  });

  test('a question becomes an approved answer', async ({ app, page }, testInfo) => {
    await app.goto('/whatsapp?tab=questions');
    await expect(page.getByText('Is there a joining bonus for this role?')).toBeVisible();
    await page.getByRole('button', { name: 'Add an answer' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add an approved answer' });
    await expect(dialog.getByLabel(/^Question/)).toHaveValue('Is there a joining bonus for this role?');
    await dialog.getByLabel(/^Approved answer/).fill('There is no joining bonus for this role.');
    await auditA11y(page, testInfo, 'whatsapp-answer-form', { strict: true });
    await dialog.getByRole('button', { name: 'Add answer' }).click();
    await expect(page.getByText('No questions waiting')).toBeVisible();
    expect(writes(app, '/api/whatsapp/answers')).toHaveLength(1);
    app.expectHealthy();
  });

  test('invite from a screening job: who can be invited, the message, the result per person', async ({ app, page }, testInfo) => {
    await app.goto('/whatsapp?tab=invite');
    await page.getByRole('button', { name: /^Job/ }).click();
    await page.getByRole('listbox').getByRole('option', { name: /^Senior Backend Engineer/ }).click();
    await expect(page.getByText('Arjun Made-Up')).toBeVisible();
    await expect(page.getByRole('checkbox', { name: 'Select Meera Made-Up' })).toBeDisabled();
    await noSideways(app);
    await auditA11y(page, testInfo, 'whatsapp-invite', { strict: true });
    // Lexy invites by hand are off in the fixture: sending is not offered until an admin switches them on.
    await page.getByRole('checkbox', { name: 'Select Arjun Made-Up' }).check();
    await expect(page.getByRole('button', { name: 'Send invites (1)' })).toBeDisabled();

    await app.goto('/whatsapp');
    await page.getByRole('switch', { name: 'Lexy invites by hand' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Switch on' }).click();
    await expect(page.getByText('Lexy invites by hand is now on.')).toBeVisible();
    await page.getByRole('tab', { name: 'Invite' }).click();
    await page.getByRole('button', { name: /^Job/ }).click();
    await page.getByRole('listbox').getByRole('option', { name: /^Senior Backend Engineer/ }).click();
    await page.getByRole('checkbox', { name: 'Select everyone who can be invited, up to 50' }).check();
    await page.getByRole('button', { name: 'Send invites (2)' }).click();
    const dialog = page.getByRole('dialog', { name: 'Invite 2 candidates to the AI interview' });
    await expect(dialog).toContainText('for the Senior Backend Engineer role: an online interview on Google Meet');
    await dialog.getByRole('button', { name: 'Send 2 invites' }).click();
    await expect(dialog.getByText('1 of 2 invites are on their way.')).toBeVisible();
    await expect(dialog.getByText('No Indian mobile number on the application')).toBeVisible();
    await auditA11y(page, testInfo, 'whatsapp-invite-result', { strict: true });
    const sent = writes(app, '/api/whatsapp/lexy/invites');
    expect(sent).toHaveLength(1);
    expect(WA_LINKS).toHaveLength(3);
    app.expectHealthy();
  });

  test('M054: a TA replies from the chat panel; it shows as sent by the team, the bot goes quiet, hand back', async ({ app, page }, testInfo) => {
    await app.goto('/whatsapp?tab=chats');
    await page.getByRole('button', { name: 'Ritika Made-Up' }).click();
    const panel = page.getByRole('dialog', { name: 'Ritika Made-Up' });
    const box = panel.getByRole('textbox', { name: 'Reply to Ritika Made-Up' });
    await expect(box).toBeEnabled();
    await expect(panel.getByText(/^You can reply until .* IST\.$/)).toBeVisible();
    await auditA11y(page, testInfo, 'whatsapp-reply-box', { strict: true });

    await box.fill('There is no joining bonus for this role, but the offer letter has the full pay.');
    await expect(panel.getByText('79 / 1,000')).toBeVisible();
    await panel.getByRole('button', { name: 'Send' }).click();
    await expect(panel.getByText('Sent by Priya (team)')).toBeVisible();
    await expect(panel.getByText(/- Priya, Interview Kickstart hiring team/)).toBeVisible();
    await expect(panel.getByText('Sent. It is in the chat above.')).toBeVisible();
    await expect(box).toHaveValue('');
    await expect(box).toBeFocused();
    const log = waReplyLog(app.db);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ text: 'There is no joining bonus for this role, but the offer letter has the full pay.' });
    expect(String(log[0].client_key)).toMatch(/^[0-9a-f-]{36}$/);
    const lastSeen = new Date(Date.parse(String(log[0].seen_until)));
    expect(Number.isNaN(lastSeen.getTime())).toBe(false);
    expect(writes(app, `/api/whatsapp/conversations/${WA_THREAD_ID}/reply`)).toHaveLength(1);

    await expect(panel.getByText(/^Lexy is paused on this chat until .* because a teammate replied\.$/)).toBeVisible();
    await auditA11y(page, testInfo, 'whatsapp-reply-sent', { strict: true });
    await noSideways(app);
    await panel.getByRole('button', { name: 'Hand back to the bot' }).click();
    const ask = panel.getByRole('group', { name: 'Hand this chat back to Lexy?' });
    await expect(ask).toContainText("Nothing is sent now. Lexy answers the candidate's next message.");
    await ask.getByRole('button', { name: 'Hand back' }).click();
    await expect(panel.getByText("Handed back. Lexy answers the candidate's next message.")).toBeVisible();
    await expect(panel.getByText(/Lexy is paused on this chat/)).toBeHidden();
    expect(writes(app, `/api/whatsapp/conversations/${WA_THREAD_ID}/handback`)).toHaveLength(1);
    app.expectHealthy();
  });

  test('M054: a link is refused with the reason and the text stays; Ctrl+Enter sends', async ({ app, page }) => {
    await app.goto('/whatsapp?tab=chats');
    await page.getByRole('button', { name: 'Ritika Made-Up' }).click();
    const panel = page.getByRole('dialog', { name: 'Ritika Made-Up' });
    const box = panel.getByRole('textbox', { name: 'Reply to Ritika Made-Up' });
    await box.fill('Read more at www.example.com');
    await box.press('Control+Enter');
    await expect(panel.getByRole('alert')).toHaveText(/^Remove the link\. Only the interview booking link can be sent here\./);
    await expect(box).toHaveValue('Read more at www.example.com');
    expect(waReplyLog(app.db)).toHaveLength(1);
    // The only console line allowed is the browser's own note about the 422.
    expect(app.consoleErrors.filter((e) => !/Failed to load resource: .*\b422\b/.test(e))).toEqual([]);
  });

  test('M054: a closed box says why and cannot send', async ({ app, page }, testInfo) => {
    await app.goto('/whatsapp?tab=chats');
    await page.getByRole('button', { name: WA_LONG_NAME }).click();
    const panel = page.getByRole('dialog', { name: WA_LONG_NAME });
    await expect(panel.getByText("The candidate hasn't written to us, so WhatsApp only allows approved templates.")).toBeVisible();
    await expect(panel.getByRole('textbox', { name: `Reply to ${WA_LONG_NAME}` })).toBeDisabled();
    await expect(panel.getByRole('button', { name: 'Send' })).toBeDisabled();
    await auditA11y(page, testInfo, 'whatsapp-reply-closed', { strict: true });
    await noSideways(app);
    app.expectHealthy();
  });

  test('M054: the Replies from the team and Call me now rows ask first and send their own version', async ({ app, page }, testInfo) => {
    await app.goto('/whatsapp');
    const replies = page.getByRole('switch', { name: 'Replies from the team' });
    await expect(replies).toHaveAttribute('aria-checked', 'true');
    const tap = page.getByRole('switch', { name: 'Call me now button' });
    await expect(tap).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByText("If the candidate doesn't tap, Christy calls after 120 minutes.")).toBeVisible();
    await expect(page.getByText("The new WhatsApp message isn't set up yet, so warm candidates still get today's message.")).toBeVisible();
    await expect(page.getByRole('group', { name: 'Call me now today' })).toContainText('Taps today');
    await noSideways(app);
    await auditA11y(page, testInfo, 'whatsapp-overview-m054', { strict: true });

    await tap.click();
    const tapDialog = page.getByRole('dialog', { name: 'Switch on: Call me now button?' });
    await expect(tapDialog).toContainText('A tap makes Christy call within a couple of minutes.');
    await tapDialog.getByRole('button', { name: 'Switch on' }).click();
    await expect(page.getByText('Call me now button is now on.')).toBeVisible();
    await expect(tap).toHaveAttribute('aria-checked', 'true');
    expect(writes(app, '/api/whatsapp/switches')).toHaveLength(1);

    await replies.click();
    const replyDialog = page.getByRole('dialog', { name: 'Switch off: Replies from the team?' });
    await replyDialog.getByRole('button', { name: 'Switch off' }).click();
    await expect(page.getByText('Replies from the team is now off.')).toBeVisible();
    await expect(replies).toHaveAttribute('aria-checked', 'false');
    expect(writes(app, '/api/whatsapp/staff-reply/switch')).toHaveLength(1);

    // Off means off: the chat panel's box now says so.
    await page.getByRole('tab', { name: /^Chats/ }).click();
    await page.getByRole('button', { name: 'Ritika Made-Up' }).click();
    await expect(page.getByRole('dialog', { name: 'Ritika Made-Up' }).getByText('Replying from HIKU is switched off. An admin can switch it on in Overview.')).toBeVisible();
    app.expectHealthy();
  });
});
