/**
 * Every kind of signed-in person walks the real product (see README.md for what is real and what is not).
 * What each should get is in expectations.ts; nothing is decided here.
 */
import type { Locator, Page } from '@playwright/test';
import { AGENTS, CALLS, CANDIDATE_TABS, EVERYBODY, EVERY_AGENT, PAGES, R1_REVIEW, REFUSED_TO_EVERYONE, ROLES, SIDEBAR, THEIRS } from './expectations';
import type { ControlRow, PageRow, Role } from './expectations';
import { expect, test } from './fixtures';
import type { Person } from './fixtures';
import { BRAIN_REPLY } from './stack/brain.mjs';
import { CANDIDATES } from './stack/seed.mjs';
import { PORTS, origin } from './stack/where.mjs';

const h1 = (page: Page, name: string | RegExp) => page.getByRole('heading', { level: 1, name, exact: true });
const find = (within: Page | Locator, { role, name }: ControlRow['find']) =>
  (role ? within.getByRole(role, { name, exact: true }) : within.getByText(name, { exact: true })).first();

/** Whoever has a page in full is refused nothing on it; a viewer's pages ask for more than they get. */
function checkNothingRefused(person: Person, where: string): void {
  if (person.role !== 'admin' && person.role !== 'interviewer') return;
  expect.soft(person.refused().filter((line) => !REFUSED_TO_EVERYONE.some((known) => known.test(line))), `${person.role}, ${where}: refused`).toEqual([]);
}

/** Each row on its own, so one wrong control does not hide the next. The page must have settled. */
async function checkControls(person: Person, rows: ControlRow[], where: string): Promise<void> {
  for (const { what, find: how, seen } of rows) {
    const control = find(person.page.locator('main'), how);
    const message = `${person.role}, ${where}: ${what}`;
    if (seen[person.role]) await expect.soft(control, message).toBeVisible({ timeout: 5_000 });
    else await expect.soft(control, message).toHaveCount(0);
  }
}

async function checkPage(person: Person, { address, heading, api, gets }: PageRow): Promise<void> {
  const { page, role } = person;
  await person.goto(address);
  switch (gets[role]) {
    case 'opens':
      await expect(h1(page, heading)).toBeVisible();
      await expect(page).toHaveURL((url) => url.pathname === address);
      await expect(page.getByText('Not available to your role')).toHaveCount(0);
      checkNothingRefused(person, address);
      break;
    case 'not for your role':
      await expect(h1(page, heading)).toBeVisible();
      await expect(page.getByText('Not available to your role')).toBeVisible();
      expect(person.calls.filter((call) => call.path.startsWith(api!))).toEqual([]);
      break;
    case 'access denied':
      await expect(h1(page, 'Access denied')).toBeVisible();
      await expect(page).toHaveURL((url) => url.pathname === '/unauthorized');
      break;
    case 'to the dashboard':
      await expect(h1(page, 'Dashboard')).toBeVisible();
      await expect(page).toHaveURL((url) => url.pathname === '/dashboard');
      break;
    case 'shared links only':
      await expect(h1(page, 'Shared candidate links only')).toBeVisible();
      await expect(page).toHaveURL((url) => url.pathname === '/shared-only');
      break;
    case 'could not load':
      await expect(page.getByText('This screening couldn\'t load.', { exact: false })).toBeVisible();
      break;
  }
}

/** Only for the roles that have the page at all; the others are covered by the page table. */
const opens = (name: string, role: Role) => PAGES.find((row) => row.name === name)!.gets[role] === 'opens';

for (const role of ROLES) {
  test.describe(role, () => {
    test('the sidebar', async ({ signIn }) => {
      const person = await signIn(role);
      await person.goto('/dashboard');
      await expect(person.page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link')).toHaveText(SIDEBAR[role]);
    });

    for (const row of PAGES) {
      test(`${row.address.replace(/[0-9a-f-]{36}/, ':id')}: ${row.gets[role]}`, async ({ signIn }) => {
        const person = await signIn(role);
        try { await checkPage(person, row); } finally { await person.shot(row.name); }
      });
    }

    if (opens('candidates', role)) {
      test('everybody’s candidates are counted and listed', async ({ signIn }) => {
        const person = await signIn(role);
        await person.goto('/dashboard');
        await expect.soft(person.page.getByRole('link', { name: /^Candidates: \d+$/ })).toHaveAccessibleName(`Candidates: ${EVERYBODY.length}`);
        await person.goto('/candidates');
        const list = person.page.getByRole('table', { name: 'Candidates in your pipeline' });
        const names = list.getByRole('link').filter({ hasNotText: 'Review' });
        await expect.poll(async () => (await names.allTextContents()).map((name) => name.trim()).sort()).toEqual(EVERYBODY);
      });

      test('everybody’s R1 interviews are listed', async ({ signIn }) => {
        const person = await signIn(role);
        await person.goto('/interviews?view=all');
        const names = person.page.getByRole('table', { name: 'R1 interviews' }).getByRole('link');
        await expect.poll(async () => (await names.allTextContents()).map((name) => name.trim()).sort()).toEqual(EVERYBODY);
      });

      test('everybody’s agents are listed, with their controls', async ({ signIn }) => {
        const person = await signIn(role);
        await person.goto('/roles');
        const agents = person.page.getByRole('list', { name: 'All agents' }).getByRole('heading', { level: 3 });
        await expect.soft.poll(async () => (await agents.allTextContents()).map((name) => name.trim()).sort()).toEqual(EVERY_AGENT);
        await checkControls(person, AGENTS, 'Agents');
      });
    }

    test('a candidate opens, whoever they belong to', async ({ signIn }) => {
      const person = await signIn(role);
      for (const candidate of Object.values(CANDIDATES)) {
        await person.goto(`/candidates/${candidate.id}`);
        await expect.soft(h1(person.page, candidate.name)).toBeVisible();
      }
    });

    for (const { tab, name, has, rows } of CANDIDATE_TABS) {
      test(`somebody else’s candidate, ${name}`, async ({ signIn }) => {
        const person = await signIn(role);
        await person.goto(`/candidates/${THEIRS.candidate}?tab=${tab}`);
        await person.shot(`candidate-${tab}`);
        await expect(h1(person.page, CANDIDATES.other.name)).toBeVisible();
        await expect(person.page.getByRole('tab', { name, exact: true })).toHaveCount(has[role] ? 1 : 0);
        // Without the tab, nothing that lives on it may show up elsewhere.
        await checkControls(person, rows, name);
        checkNothingRefused(person, name);
      });
    }

    test('the call audio of somebody else’s candidate', async ({ signIn }) => {
      const person = await signIn(role);
      // Where the role finds it: a viewer has no player on the first tab, only the list of calls.
      await person.goto(`/candidates/${THEIRS.candidate}?tab=${role === 'viewer' ? 'profile' : 'phone'}`);
      await person.page.getByRole('button', { name: role === 'viewer' ? 'Play recording' : 'Play', exact: true }).first().click();
      const got = (start: string) => person.calls.filter((call) => call.path.startsWith(start)).map((call) => call.status);
      await expect.poll(() => got('/api/recordings/')).toEqual([200]);
      // The list of calls opens a player that loads nothing until it is played.
      if (role === 'viewer') await person.page.getByRole('group', { name: 'Attempt 1 recording' }).locator('audio').evaluate((audio: HTMLAudioElement) => { void audio.play().catch(() => {}); });
      // The link the API signed really fetches the file.
      await expect.poll(() => got('/storage/v1/object/sign/').some((status) => status === 200 || status === 206)).toBe(true);
    });

    test('the R1 review of somebody else’s candidate', async ({ signIn }) => {
      const person = await signIn(role);
      await person.goto(`/interviews/${THEIRS.round}`);
      await person.shot('r1-review');
      await expect(h1(person.page, 'Sales Program Advisor role-play, Omar Other')).toBeVisible();
      await expect(person.page.getByRole('region', { name: 'AI recommendation' })).toContainText('Borderline');
      checkNothingRefused(person, 'R1 review');
      await person.goto(`/interviews/${THEIRS.round}?tab=recording`);
      await person.shot('r1-review-recording');
      await checkControls(person, R1_REVIEW, 'R1 review');
      checkNothingRefused(person, 'R1 review, recording');
    });

    for (const [about, rows] of Object.entries(CALLS)) {
      test(`straight to the API: ${about}`, async ({ signIn }) => {
        const person = await signIn(role);
        await person.goto('/dashboard');
        for (const { why, method, address, body, status } of rows) {
          const got = (await person.ask(method, address, body)).status;
          // Kept in the report, so that it says what the API answered and not only that it was right.
          test.info().annotations.push({ type: 'answer', description: JSON.stringify({ why, method, address, expected: status[role], got }) });
          expect.soft(got, `${role}, ${why}: ${method} ${address}`).toBe(status[role]);
        }
      });
    }
  });
}

/* What the two full roles do on their pages, beyond being let in. */
for (const role of ['admin', 'interviewer'] as const) {
  test.describe(`${role} at work on what belongs to somebody else`, () => {
    test('Hiku’s review is there to read', async ({ signIn }) => {
      const person = await signIn(role);
      await person.goto(`/candidates/${THEIRS.candidate}?tab=phone`);
      await person.page.getByRole('button', { name: 'Show review' }).click();
      await expect(person.page.getByText('Hiku summary of Omar Other.')).toBeVisible();
    });

    test('the agent editor opens with everything in it', async ({ signIn }) => {
      const person = await signIn(role);
      await person.goto('/roles');
      const card = person.page.getByRole('listitem').filter({ has: person.page.getByRole('heading', { name: 'Agent other', exact: true }) });
      await card.getByRole('button', { name: 'Edit', exact: true }).click();
      await expect(person.page.getByRole('heading', { name: 'Edit agent' })).toBeVisible();
      await expect(person.page.getByLabel('Job role', { exact: true })).toHaveValue('Advisor other');
      await expect(person.page.getByRole('button', { name: 'Save changes' })).toBeVisible();
      // The scorecard and its list of metrics.
      await expect(person.page.getByRole('button', { name: 'Save scorecard' })).toBeVisible();
      await expect(person.page.getByRole('button', { name: /^Add a metric/ })).toBeVisible();
      await person.settled();
      await person.shot('agent-editor');
      expect(person.refused()).toEqual([]);
    });

    test('the calendar shows everybody’s calls and offers to book and move them', async ({ signIn }) => {
      const person = await signIn(role);
      await person.goto('/phone-calendar');
      const { page } = person;
      // The live one: a call that was moved stays on the calendar as "superseded".
      const call = (name: string) => page.getByRole('button', { name: new RegExp(`^${name}, .*appointment scheduled`) });
      // The calls are booked for tomorrow, which is next week on a Sunday.
      if ((await call('Mira Own').count()) === 0) { await page.getByRole('button', { name: 'Next week' }).click(); await person.settled(); }
      await expect(call('Mira Own')).toBeVisible();
      await expect(call('Omar Other')).toBeVisible();
      await call('Omar Other').click();
      await expect(page.getByRole('button', { name: 'Reschedule…' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Cancel appointment' })).toBeVisible();
      await person.shot('phone-calendar-appointment');
      await person.goto('/phone-calendar');
      await page.getByRole('button', { name: 'Book a screening' }).click();
      const form = page.getByRole('region', { name: 'Book a phone screening' });
      await form.getByRole('combobox', { name: 'Candidate' }).fill('Omar');
      await expect(form.getByRole('option', { name: /Omar Other/ })).toBeVisible();
      await expect(form.getByRole('radio').first()).toBeVisible();
      await person.shot('phone-calendar-booking');
      expect(person.refused()).toEqual([]);
    });

    test('Ask Hiku answers from everybody’s candidates', async ({ signIn }) => {
      const person = await signIn(role);
      await person.goto('/ask-hiku');
      await person.page.getByRole('textbox', { name: 'Message to Hiku' }).fill('Who are my candidates?');
      await person.page.getByRole('button', { name: 'Send', exact: true }).click();
      const answer = person.page.locator('main').getByText(BRAIN_REPLY).last();
      await expect(answer).toBeVisible({ timeout: 60_000 });
      await person.shot('ask-hiku-answer');
      await expect(answer).toContainText(`${BRAIN_REPLY} ${EVERYBODY.join(', ')}.`);
    });

    test('changes are taken: a note, a review mark, the agent, the booked call', async ({ signIn }) => {
      const person = await signIn(role);
      await person.goto(`/candidates/${THEIRS.candidate}?tab=profile`);
      const note = `Note by the ${role} at ${Date.now()}.`;
      await person.page.getByRole('textbox', { name: 'Add a note' }).fill(note);
      await person.page.getByRole('button', { name: 'Add', exact: true }).click();
      await expect.soft(person.page.getByRole('list').getByText(note)).toBeVisible();

      expect.soft((await person.ask('PUT', `/api/review-marks/r1/${THEIRS.round}`, {})).status, 'marking the R1 reviewed').toBe(200);
      expect.soft((await person.ask('DELETE', `/api/review-marks/r1/${THEIRS.round}`)).status, 'and taking the mark back').toBe(200);
      expect.soft((await person.ask('PUT', `/api/roles/${THEIRS.role}`, { agent_name: 'Agent other' })).status, 'saving the agent').toBe(200);

      const day = 24 * 3_600_000;
      const window = `from=${new Date(Date.now() - day).toISOString()}&to=${new Date(Date.now() + 5 * day).toISOString()}`;
      const booked = async () => {
        const { body } = await person.ask('GET', `/api/phone/calendar?${window}`);
        const { appointments } = body as { appointments: Array<{ id: string; candidate: { id: string }; starts_at: string; ends_at: string; version: number; status: string }> };
        return appointments.find((one) => one.candidate.id === THEIRS.candidate && one.status === 'scheduled');
      };
      const before = await booked();
      expect(before, 'somebody else’s booked call is on the calendar').toBeDefined();
      const later = (iso: string) => new Date(Date.parse(iso) + 30 * 60_000).toISOString();
      const moved = await person.ask('PATCH', `/api/phone/appointments/${before!.id}`, { starts_at: later(before!.starts_at), ends_at: later(before!.ends_at), version: before!.version });
      expect.soft(moved.status, `moving the call: ${JSON.stringify(moved.body)}`).toBe(200);
      expect.soft(Date.parse((await booked())!.starts_at)).toBe(Date.parse(later(before!.starts_at)));
    });
  });
}

test('Ask Hiku offers an interviewer every tool an admin gets', async ({ signIn }) => {
  const offered = async (role: 'admin' | 'interviewer') => {
    const person = await signIn(role);
    await person.goto('/ask-hiku');
    await person.page.getByRole('textbox', { name: 'Message to Hiku' }).fill('What can you do?');
    await person.page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(person.page.locator('main').getByText(BRAIN_REPLY).last()).toBeVisible({ timeout: 60_000 });
    const offers = (await (await fetch(`${origin(PORTS.brain)}/offers`)).json()) as Array<{ role: string; tools: string[] }>;
    return offers.filter((offer) => offer.role === role).at(-1)!.tools.sort();
  };
  const admin = await offered('admin');
  expect(admin.length).toBeGreaterThan(50);
  expect(await offered('interviewer')).toEqual(admin);
});
