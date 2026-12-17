/**
 * The WhatsApp page (M052) in a real browser, at both widths: open it from the sidebar, flip a
 * switch through its confirmation (the write carries the version read), open a chat in the side
 * panel and close it with the keyboard, turn a question into an approved answer, and invite from a
 * screening job. Strict axe at every step; the page never scrolls sideways, whatever the name length.
 *
 * The router (fixtures/whatsapp.ts) answers by the shapes of src/lib/whatsapp-staff-types.ts. The
 * words and every state are pinned in WhatsAppPage.test.tsx and lib/whatsapp.test.ts.
 */
import { auditA11y } from './fixtures/axe';
import { expect, test, type AppHarness } from './fixtures/harness';
import { horizontalOverflow } from './fixtures/layout';
import { WA_LINKS, WA_LONG_NAME } from './fixtures/whatsapp';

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
});
