/**
 * Ashby Live Jobs › Calling rules (0208) in a real browser with fixture data: the two switches
 * (Cold calling for New Lead, Warm calling for Hello Christy) with their state as text, the
 * confirmations quoting real counts, each job's Cold bot / Warm bot pickers with the always-visible
 * line under them, and the one-candidate test dialog with "Check again". Keyboard only where it
 * matters, axe strict, no sideways scroll on a phone.
 *
 * Screenshots for review go to C:/tmp/req1216/shots-route when ROUTE_SHOTS=1 (1293, 1060, 390 px).
 */
import type { Page } from '@playwright/test';
import { auditA11y } from './fixtures/axe';
import { expect, test, type AppHarness } from './fixtures/harness';
import { horizontalOverflow } from './fixtures/layout';

const ROUTING = '/api/integrations/ashby/mission-control/routing';
const SHOTS = process.env.ROUTE_SHOTS === '1' ? 'C:/tmp/req1216/shots-route' : null;

function calls(app: AppHarness, method: string, pathname: string) {
  return app.calls.filter((c) => c.method === method && new URL(c.url).pathname === pathname);
}

async function open(app: AppHarness) {
  await app.goto('/ashby-mission-control');
  await expect(app.page.getByRole('heading', { name: 'Calling rules' })).toBeVisible();
}

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  for (const width of [1293, 1060, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.screenshot({ path: `${SHOTS}/${name}-${width}.png`, fullPage: true });
  }
}

test.describe('Ashby Live Jobs › Calling rules', () => {
  test('both switches read as text; job rows say who calls New Lead and Hello Christy', async ({ app, page }, testInfo) => {
    await open(app);
    const cold = page.getByTestId('calling-rule-cold');
    const warm = page.getByTestId('calling-rule-warm');
    await expect(cold.getByRole('heading', { name: 'Cold calling (New Lead)' })).toBeVisible();
    await expect(cold.getByText('Off', { exact: true })).toBeVisible();
    await expect(cold.getByText('Off. Nobody in New Lead is called.')).toBeVisible();
    await expect(warm.getByText("Off. Hello Christy is still called by today's agent until you turn this on.")).toBeVisible();

    const pickers = page.getByTestId('lane-agents');
    await expect(pickers).toHaveCount(3);
    const live = pickers.first();
    await expect(live.getByRole('button', { name: /^Cold bot \(New Lead\) Cold advisor \(US\)/ })).toBeVisible();
    await expect(live.getByText('New Lead: Cold advisor (US). Cold calling is off.')).toBeVisible();
    await expect(live.getByText(/No warm bot attached: nobody in Hello Christy will be called after that/)).toBeVisible();
    await expect(pickers.nth(1).getByText('Paused: nobody on this job is called').first()).toBeVisible();
    await expect(pickers.nth(2).getByText('Out of sync: nobody on this job is called').first()).toBeVisible();

    if (testInfo.project.name === 'mobile') {
      expect(await horizontalOverflow(page), 'no sideways scroll').toEqual({ overflowPx: 0, offenders: [] });
    }
    await auditA11y(page, testInfo, 'calling-rules', { strict: true });
    if (testInfo.project.name === 'desktop') await shot(page, '01-calling-rules');
    app.expectHealthy();
  });

  test('turning cold calling on: a confirmation with the real counts, then the CAS write', async ({ app, page }, testInfo) => {
    await open(app);
    const cold = page.getByTestId('calling-rule-cold');
    await cold.getByRole('button', { name: 'Turn on cold calling' }).click();
    await expect(page.getByText(/Turn on cold calling\? It starts on 1 live job: .+\. 0 live jobs will not call \(no cold bot\)\. Only people added to New Lead from now on are called/)).toBeVisible();
    if (testInfo.project.name === 'desktop') await shot(page, '02-confirm-cold-on');
    expect(calls(app, 'POST', `${ROUTING}/switch`)).toHaveLength(0);
    await page.getByRole('button', { name: 'Turn on', exact: true }).click();
    await expect(page.getByText('Cold calling (New Lead) is now on.')).toBeVisible();
    await expect(cold.getByText('On', { exact: true })).toBeVisible();
    expect(calls(app, 'POST', `${ROUTING}/switch`)).toHaveLength(1);

    await page.getByTestId('calling-rule-warm').getByRole('button', { name: 'Turn on warm calling' }).click();
    await expect(page.getByText(/The 0 people already queued in Hello Christy are handed to the warm bot\. 14 people queued on jobs with no warm bot will not be called\./)).toBeVisible();
    await expect(page.getByText(/This cannot go back to today's rules/)).toBeVisible();
    if (testInfo.project.name === 'desktop') await shot(page, '03-confirm-warm-first-on');
    // Escape cancels, nothing written.
    await page.keyboard.press('Escape');
    expect(calls(app, 'POST', `${ROUTING}/switch`)).toHaveLength(1);
    app.expectHealthy();
  });

  test('pickers offer only agents of their type; saving goes through a confirmation', async ({ app, page }, testInfo) => {
    await open(app);
    const live = page.getByTestId('lane-agents').first();
    // The design Combobox, by keyboard: open, read the list, pick.
    const warmPicker = live.getByRole('button', { name: /^Warm bot \(Hello Christy\)/ });
    await warmPicker.focus();
    await page.keyboard.press('Enter');
    const list = page.getByRole('listbox', { name: 'Warm bots' });
    await expect(list.getByRole('option')).toHaveText(['None', 'Warm advisor (US)']);
    await list.getByRole('option', { name: 'Warm advisor (US)' }).click();
    await expect(warmPicker).toHaveAccessibleName(/Warm advisor \(US\)$/);
    await live.getByRole('button', { name: 'Save bots' }).click();
    await expect(live.getByText(/Warm bot: Warm advisor \(US\)\./)).toBeVisible();
    if (testInfo.project.name === 'desktop') await shot(page, '04-save-bots');
    await live.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(live.getByText(/Hello Christy: today's agent calls until warm calling is on\. Then: Warm advisor \(US\)\./)).toBeVisible();
    app.expectHealthy();
  });

  test('test dialog: paste a link, see the name once, Check again, End test', async ({ app, page }, testInfo) => {
    await open(app);
    const live = page.getByTestId('lane-agents').first();
    await live.getByRole('button', { name: 'Test cold bot' }).click();
    const dialog = page.getByRole('dialog', { name: 'Test the cold bot' });
    await expect(dialog.getByText(/09:00 and 21:00 IST/)).toBeVisible();
    await expect(dialog.getByText(/about 15 minutes/)).toBeVisible();
    await dialog.getByLabel('Ashby candidate link').fill('https://app.ashbyhq.com/candidates/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
    if (testInfo.project.name === 'desktop') await shot(page, '05-test-dialog');
    await dialog.getByRole('button', { name: 'Start test' }).click();
    await expect(dialog.getByText('Test candidate: Test Candidate')).toBeVisible();
    await expect(dialog.getByText('Not in New Lead on this job yet. Add them to New Lead, then press Check again.')).toBeVisible();
    if (testInfo.project.name === 'desktop') await shot(page, '06-test-not-in-stage');
    await dialog.getByRole('button', { name: 'Check again' }).click();
    await expect(dialog.getByText('Found in New Lead. The call will be queued within a minute and is made within calling hours.')).toBeVisible();
    await auditA11y(page, testInfo, 'calling-rules-test-dialog', { strict: true });
    await dialog.getByRole('button', { name: 'Close' }).first().click();
    await expect(live.getByText(/Cold bot test running for one candidate until/)).toBeVisible();
    if (testInfo.project.name === 'desktop') await shot(page, '07-test-running');
    await live.getByRole('button', { name: 'End test' }).click();
    await expect(live.getByText(/test running/)).toHaveCount(0);
    app.expectHealthy();
  });
});
