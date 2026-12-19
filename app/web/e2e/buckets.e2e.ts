/**
 * Candidate buckets in a real browser, on invented people.
 *
 * - The whole path: tick two people, make a bucket, open it, share it by email, see the bell for the
 *   recipient, mark and comment as them, and see the named message back as the owner.
 * - An API without buckets draws nothing of the feature.
 * - A candidate's own page: the "Add to bucket" menu and the "Bucket feedback" chat.
 * - A shared viewer lands on "Shared with you", with no staff link, phone or email.
 * - No sideways scroll at 375, 768, 1024, 1366 and 1440 wide.
 *
 * Screenshots go to BUCKET_SHOTS_DIR (or the artifacts folder).
 */
import path from 'node:path';
import type { Page } from '@playwright/test';
import { ARTIFACTS_DIR } from './fixtures/axe';
import { BUCKET_PEOPLE, enableBuckets } from './fixtures/buckets';
import { STAR_CANDIDATE_ID } from './fixtures/data';
import { expect, test, type AppHarness } from './fixtures/harness';
import { horizontalOverflow } from './fixtures/layout';

const SEEDED_BUCKET = 'b0c4e700-0000-4000-8000-000000000100';
const SHARED_BUCKET = 'b0c4e700-0000-4000-8000-000000000101'; // Panel picks: owned by the colleague, shared to the page's user

async function look(page: Page, name: string) {
  const dir = process.env.BUCKET_SHOTS_DIR ?? path.join(ARTIFACTS_DIR, 'buckets');
  await page.screenshot({ path: path.join(dir, `${name}.png`), animations: 'disabled', caret: 'hide', fullPage: false });
}

async function noSideways(app: AppHarness) {
  expect(await horizontalOverflow(app.page), 'the page must not scroll sideways').toEqual({ overflowPx: 0, offenders: [] });
}

const asSharedViewer = (app: AppHarness) => {
  app.db.me = { ...app.db.me, principal: 'shared_viewer' } as typeof app.db.me;
  app.db.buckets.viewer = 'a';
  app.db.buckets.sharedOnly = true;
};

test.describe('the whole path', () => {
  test.skip(({ isMobile }) => isMobile, 'the phone widths have their own test');

  test('tick two, make a bucket, open it, share it by email, the colleague sees the bell, marks and comments, the owner reads the named message', async ({ app, page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    enableBuckets(app.db);
    await app.goto('/candidates');

    await expect(page.getByRole('button', { name: /^Buckets, / })).toBeVisible();
    await page.getByRole('checkbox', { name: 'Select Meera Iyer' }).check();
    await page.getByRole('checkbox', { name: 'Select Diego Ferreira' }).check();
    const bar = page.getByRole('region', { name: 'Selected candidates' });
    await expect(bar.getByText('2 selected')).toBeVisible();
    await look(page, 'candidates-selection');

    await bar.getByRole('button', { name: 'Add to bucket' }).click();
    await page.getByRole('menuitem', { name: 'New bucket…' }).click();
    const dialog = page.getByRole('dialog', { name: 'New bucket' });
    await dialog.getByLabel('Name').fill('Strong on APIs');
    await dialog.getByRole('button', { name: 'Create bucket' }).click();
    await expect(bar.getByText('Added 2 candidates to Strong on APIs.')).toBeVisible();
    // The selection is spent; the new bucket is in the Buckets menu.
    await expect(bar.getByText('2 selected')).toHaveCount(0);
    await page.getByRole('button', { name: /^Buckets, / }).click();
    await expect(page.getByRole('list', { name: 'Buckets' }).getByRole('link', { name: /Strong on APIs/ })).toBeVisible();
    await page.keyboard.press('Escape');

    await bar.getByRole('link', { name: 'Open Strong on APIs' }).click();
    await expect(page.getByRole('heading', { level: 1, name: /Strong on APIs/ })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Meera Iyer' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Diego Ferreira' })).toBeVisible();

    const share = page.getByRole('region', { name: 'Share this bucket' });
    // Plain words for a wrong address, then the real one.
    await share.getByLabel('Colleague’s company email').fill('someone@other-company.test');
    await share.getByRole('button', { name: 'Share' }).click();
    await expect(share.getByRole('alert')).toContainText(/company email/i);
    // The browser logs that refusal; it is the one this step asks for.
    app.consoleErrors.splice(0, app.consoleErrors.length, ...app.consoleErrors.filter((e) => !/status of 422/.test(e)));
    await share.getByLabel('Colleague’s company email').fill(BUCKET_PEOPLE.b.email);
    await share.getByRole('button', { name: 'Share' }).click();
    await expect(share.getByText(BUCKET_PEOPLE.b.email)).toBeVisible();
    await expect(share.getByText('Not opened yet')).toBeVisible();
    await look(page, 'bucket-share-panel');

    // The colleague, in their own HIKU.
    app.db.buckets.viewer = 'b';
    await app.goto('/candidates');
    const bell = page.getByRole('button', { name: 'Notifications, 1 unread' });
    await expect(bell).toBeVisible();
    await bell.click();
    await expect(page.getByRole('dialog', { name: 'Notifications' }).getByText('Priya Nair shared the bucket Strong on APIs with you')).toBeVisible();
    await look(page, 'bell-open');
    await page.getByRole('link', { name: /shared the bucket Strong on APIs with you/ }).click();
    await expect(page.getByRole('heading', { level: 1, name: /Strong on APIs/ })).toBeVisible();
    await expect(page.getByText('From Priya Nair')).toBeVisible();
    // The colleague has no Share panel and no owner buttons.
    await expect(page.getByRole('region', { name: 'Share this bucket' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Delete bucket' })).toHaveCount(0);

    const chat = page.getByRole('complementary', { name: 'Chat' });
    await chat.getByRole('button', { name: 'Yes', exact: true }).click();
    await chat.getByLabel('Comment (optional)').fill('Clear answers on API design. I would move her on.');
    await chat.getByRole('button', { name: 'Send' }).click();
    const sent = chat.locator('[data-bucket-message]').filter({ hasText: 'Clear answers on API design' });
    await expect(sent).toContainText('Rahul Verma');
    await expect(sent).toContainText('Yes');
    await expect(sent).toContainText('(you)');
    await look(page, 'bucket-chat');

    // Back as the owner: the bell says who commented, on whom, and the chat names them.
    app.db.buckets.viewer = 'a';
    await app.goto('/candidates');
    await page.getByRole('button', { name: 'Notifications, 1 unread' }).click();
    await page.getByRole('link', { name: /Rahul Verma commented on .* in Strong on APIs/ }).click();
    const ownerChat = page.getByRole('complementary', { name: 'Chat' });
    const seen = ownerChat.locator('[data-bucket-message]').filter({ hasText: 'Clear answers on API design' });
    await expect(seen).toContainText('Rahul Verma');
    await expect(seen).not.toContainText('(you)');
    await expect(page.getByRole('button', { name: 'Notifications' })).toBeVisible();
    app.expectHealthy();
  });
});

test.describe('an API without buckets', () => {
  test.skip(({ isMobile }) => isMobile, 'same on the phone; the desktop run covers it');

  test('the Candidates list and a candidate page draw nothing of the feature', async ({ app, page }) => {
    await app.goto('/candidates');
    await expect(page.getByRole('heading', { name: /^All candidates/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Buckets, / })).toHaveCount(0);
    await expect(page.getByRole('checkbox')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Notifications/ })).toHaveCount(0);
    await app.goto(`/candidates/${STAR_CANDIDATE_ID}?tab=profile`);
    await expect(page.getByRole('button', { name: 'Add to bucket' })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Bucket feedback' })).toHaveCount(0);
    app.expectHealthy();
  });
});

test.describe('a candidate page', () => {
  test.skip(({ isMobile }) => isMobile, 'the desktop run covers it');

  test('Add to bucket ticks my buckets, and Bucket feedback holds the chat', async ({ app, page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    enableBuckets(app.db, true);
    await app.goto(`/candidates/${STAR_CANDIDATE_ID}?tab=profile`);
    const feedback = page.getByRole('region', { name: 'Bucket feedback' });
    await expect(feedback.getByRole('button', { name: /Strong on APIs/ })).toHaveAttribute('aria-pressed', 'true');
    await expect(feedback.locator('[data-bucket-message]').first()).toContainText('Rahul Verma');

    const trigger = page.getByRole('button', { name: 'Add to bucket' });
    await trigger.click();
    const tick = page.getByRole('menuitemcheckbox', { name: 'Strong on APIs' });
    await expect(tick).toHaveAttribute('aria-checked', 'true');
    await look(page, 'candidate-menu-open');
    await page.keyboard.press('Escape');
    await expect(tick).toHaveCount(0);
    await expect(trigger).toBeFocused();

    // The sidebar stays at the candidate's own page; a colleague's bucket carries the owner's name.
    await expect(feedback.getByRole('button', { name: /Panel picks/ })).toContainText('from Rahul Verma');
    // One row of tabs and an "Open bucket" link for the one picked; the composer is a line until it is used.
    await expect(feedback.getByRole('link', { name: 'Open bucket Strong on APIs' })).toHaveAttribute('href', /\/buckets\//);
    await expect(feedback.getByRole('button', { name: 'Yes' })).toHaveCount(0);
    await look(page, 'candidate-feedback-closed');
    await feedback.getByRole('textbox', { name: /Add your view/ }).focus();
    await expect(feedback.getByRole('button', { name: 'Yes' })).toHaveAttribute('aria-pressed', 'false');
    await look(page, 'candidate-feedback-open');
    app.expectHealthy();
  });
});

test.describe('a shared viewer', () => {
  test.skip(({ isMobile }) => isMobile, 'the desktop run covers it');

  test('lands on "Shared with you", sees no staff link, phone or email', async ({ app, page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    enableBuckets(app.db, true);
    asSharedViewer(app);
    await app.goto('/');
    await expect(page).toHaveURL(/\/buckets$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Shared with you' })).toBeVisible();
    await expect(page.getByRole('link', { name: /Panel picks/ })).toBeVisible();
    await expect(page.getByRole('navigation')).toHaveCount(0);
    await expect(page.getByRole('link', { name: /Dashboard|Candidates|Agents|Mission Control/ })).toHaveCount(0);
    await look(page, 'shared-with-you');

    await page.getByRole('link', { name: /Panel picks/ }).click();
    await expect(page).toHaveURL(new RegExp(`/buckets/${SHARED_BUCKET}$`));
    await expect(page.getByRole('region', { name: 'Share this bucket' })).toHaveCount(0);
    // Their own address in the shell header is theirs; no other email and no phone is anywhere.
    const body = (await page.locator('body').innerText()).replace(/Signed in as \S+/, '');
    expect(body).not.toMatch(/@example\.com|\+?\d{3}[-\s]?555[-\s]?01\d\d/);
    app.expectHealthy();
  });

  test('with nothing shared it says what it said before', async ({ app, page }) => {
    enableBuckets(app.db);
    asSharedViewer(app);
    await app.goto('/buckets');
    await expect(page.getByText('You only have access to shared candidate links.')).toBeVisible();
    app.expectHealthy();
  });
});

test.describe('widths', () => {
  for (const width of [375, 768, 1024, 1366, 1440]) {
    test(`at ${width} wide the Candidates list with a selection and a bucket page do not scroll sideways`, async ({ app, page }) => {
      await page.setViewportSize({ width, height: 844 });
      enableBuckets(app.db, true);
      await app.goto('/candidates');
      await page.getByRole('checkbox', { name: 'Select Meera Iyer' }).check();
      await expect(page.getByRole('region', { name: 'Selected candidates' })).toBeVisible();
      await noSideways(app);
      await app.goto(`/buckets/${SEEDED_BUCKET}`);
      await expect(page.getByRole('heading', { level: 1, name: /Strong on APIs/ })).toBeVisible();
      await noSideways(app);
      if (width === 375) await look(page, 'bucket-page-375');
      app.expectHealthy();
    });
  }
});

test.describe('the 36 px checkbox column at both desk sizes', () => {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 1366, height: 768 }, { width: 1100, height: 768 }, { width: 1024, height: 768 }]) {
    test(`at ${viewport.width} the Candidates table, with its checkbox column and the longest status label, fits its panel`, async ({ app, page }) => {
      await page.setViewportSize(viewport);
      enableBuckets(app.db, true);
      // The widest words a row's status cell carries, as the Logsheet check uses.
      Object.assign(app.db.candidates[0], { status: 'stage_conflict', phone_state: null, phone_state_reason: null, latest_recommendation: null });
      await app.goto('/candidates');
      await expect(page.getByRole('checkbox', { name: 'Select all on this page' })).toBeVisible();
      await expect(page.getByRole('table').locator('[data-group-sub-text]', { hasText: 'Not called: moved between New Lead and Hello Christy' })).toBeVisible();
      const box = await page.getByRole('table').evaluate((table) => {
        const scroller = table.parentElement!;
        return { table: table.scrollWidth, panel: scroller.clientWidth, scrolled: scroller.scrollWidth };
      });
      expect(box.table, 'the table against its panel').toBeLessThanOrEqual(box.panel);
      expect(box.scrolled).toBeLessThanOrEqual(box.panel);
    });
  }
});

test.describe('a 60-character bucket name', () => {
  test.skip(({ isMobile }) => isMobile, 'the desktop run covers it');

  for (const [label, name] of [
    ['one unbroken word', 'PlatformEngineeringBackendHiringPipelineShortlistFinalRound26'.slice(0, 60)],
    ['many words', 'Senior backend engineers for the payments platform team Q1 6'],
  ] as const) {
    test(`${label} does not break the Buckets menu, the bell, the bucket page or the candidate page at 375`, async ({ app, page }) => {
      expect(name).toHaveLength(60);
      await page.setViewportSize({ width: 375, height: 844 });
      enableBuckets(app.db, true);
      app.db.buckets.viewer = 'b';
      app.db.buckets.buckets.find((b) => b.id === SEEDED_BUCKET)!.name = name;
      const tag = label === 'many words' ? 'words' : 'word';

      await app.goto('/candidates');
      await page.getByRole('button', { name: /^Buckets, / }).click();
      await expect(page.getByRole('list', { name: 'Buckets' }).getByRole('link', { name: new RegExp(name.slice(0, 20)) })).toBeVisible();
      await noSideways(app);
      await look(page, `long-name-${tag}-menu-375`);
      await page.keyboard.press('Escape');

      await page.locator('header').getByRole('button', { name: /Notifications/ }).click();
      await expect(page.getByRole('dialog').or(page.getByRole('region', { name: /Notifications/ })).first()).toBeVisible();
      await noSideways(app);
      await look(page, `long-name-${tag}-bell-375`);
      await page.keyboard.press('Escape');

      await app.goto(`/buckets/${SEEDED_BUCKET}`);
      await expect(page.getByRole('heading', { level: 1 })).toContainText(name.slice(0, 20));
      await noSideways(app);
      await look(page, `long-name-${tag}-bucket-375`);

      await app.goto(`/candidates/${STAR_CANDIDATE_ID}?tab=profile`);
      await expect(page.getByRole('region', { name: 'Bucket feedback' })).toBeVisible();
      await noSideways(app);
      await look(page, `long-name-${tag}-candidate-375`);
      app.expectHealthy();
    });
  }
});

test.describe('the bucket page rows and its Delete button', () => {
  test.skip(({ isMobile }) => isMobile, 'the desktop run covers it');

  test('a row has the Candidates list pill and verdict, Chat and More are one height, and a row the viewer may not open shows name and role only', async ({ app, page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    enableBuckets(app.db, true);
    app.db.buckets.bareIds = [app.db.candidates[1].id];
    await app.goto(`/buckets/${SEEDED_BUCKET}`);
    const rows = page.locator('[data-bucket-row]');
    await expect(rows).toHaveCount(3);
    const full = rows.filter({ hasText: app.db.candidates[0].name ?? '' });
    await expect(full.locator('[data-status-badge]')).toHaveCount(1);
    await expect(full.locator('[data-recommendation]')).toHaveCount(1);
    const chat = await full.getByRole('button', { name: /^Chat about/ }).boundingBox();
    const more = await full.getByRole('button', { name: /^More actions for/ }).boundingBox();
    expect(chat!.height).toBe(more!.height);
    const bare = rows.filter({ hasText: app.db.candidates[1].name ?? '' });
    await expect(bare.locator('[data-status-badge]')).toHaveCount(0);
    await expect(bare.locator('[data-recommendation]')).toHaveCount(0);
    await expect(bare).not.toContainText(/Waiting|—|Pending/);
    await look(page, 'bucket-rows');
    app.expectHealthy();
  });

  test('the colour is a choice of named swatches, saved with the name', async ({ app, page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    enableBuckets(app.db, true);
    await app.goto(`/buckets/${SEEDED_BUCKET}`);
    await page.getByRole('button', { name: 'Rename or recolour' }).click();
    const dialog = page.getByRole('dialog', { name: 'Rename or recolour' });
    await expect(dialog.getByRole('radio', { name: 'Terracotta' })).toBeChecked();
    await dialog.getByText('Navy').click();
    await expect(dialog.getByRole('radio', { name: 'Navy' })).toBeChecked();
    await look(page, 'bucket-form');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toHaveCount(0);
    expect(app.db.buckets.buckets.find((b) => b.id === SEEDED_BUCKET)?.colour).toBe('violet');
    app.expectHealthy();
  });

  test('Delete bucket asks first and says what happens to the people it is shared with', async ({ app, page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    enableBuckets(app.db, true);
    await app.goto(`/buckets/${SEEDED_BUCKET}`);
    await page.getByRole('button', { name: 'Delete bucket' }).click();
    const dialog = page.getByRole('dialog', { name: 'Delete Strong on APIs?' });
    await expect(dialog).toContainText('Everyone it is shared with loses access');
    await dialog.getByRole('button', { name: 'Keep it' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(SEEDED_BUCKET));
    expect(app.db.buckets.buckets.some((b) => b.id === SEEDED_BUCKET)).toBe(true);
    app.expectHealthy();
  });

  test('the Yes / No / Maybe choice is a pressed-state group a screen reader can read', async ({ app, page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    enableBuckets(app.db, true);
    await app.goto(`/buckets/${SEEDED_BUCKET}`);
    const group = page.getByRole('group', { name: /Your mark for/ });
    const maybe = group.getByRole('button', { name: 'Maybe' });
    await expect(maybe).toHaveAttribute('aria-pressed', 'false');
    await maybe.click();
    await expect(maybe).toHaveAttribute('aria-pressed', 'true');
    await expect(group.getByRole('button', { name: 'Yes' })).toHaveAttribute('aria-pressed', 'false');
    app.expectHealthy();
  });
});

test.describe('the notifications row in the side panel', () => {
  test.skip(({ isMobile }) => isMobile, 'the desktop run covers it');

  test('1440 x 700: a row above the user details, none by the logo, and the list opens up and to the right, fully on screen', async ({ app, page }) => {
    await page.setViewportSize({ width: 1440, height: 700 });
    enableBuckets(app.db, true);
    app.db.buckets.viewer = 'b';
    await app.goto('/candidates');
    const side = page.locator('#app-sidebar');
    const row = side.getByRole('button', { name: /^Notifications, \d+ unread$/ });
    await expect(row).toBeVisible();
    await expect(row).toContainText('Notifications');
    await expect(row.locator('[data-bell-count]')).toHaveText(/^\d$/);
    // The old bell by the logo is gone; the row sits right above the user block.
    await expect(side.getByRole('button', { name: /^Notifications/ })).toHaveCount(1);
    const rowBox = (await row.boundingBox())!;
    const signOut = (await side.getByRole('button', { name: 'Sign out' }).boundingBox())!;
    expect(rowBox.y + rowBox.height).toBeLessThan(signOut.y);
    const nav = (await side.getByRole('link', { name: 'Candidates' }).boundingBox())!;
    expect(rowBox.height).toBeCloseTo(nav.height, 0);

    await row.click();
    const panel = page.getByRole('dialog', { name: 'Notifications' });
    await expect(panel).toBeVisible();
    const box = (await panel.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(rowBox.x + rowBox.width - 1);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(700);
    expect(box.x + box.width).toBeLessThanOrEqual(1440);
    // Above the page content: a click on its first line is not swallowed by the table behind it.
    const probe = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('[role="dialog"]') !== null, [box.x + 40, box.y + 40]);
    expect(probe).toBe(true);
    await look(page, 'bell-open-1440x700');
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await expect(row).toBeFocused();
    app.expectHealthy();
  });
});

test.describe('opening a chat', () => {
  test.skip(({ isMobile }) => isMobile, 'fixed windows in the desktop project');

  test('a notification pressed on the bucket page itself opens its candidate', async ({ app, page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    enableBuckets(app.db, true);
    const [, second] = app.db.candidates;
    app.db.buckets.messages.push({ id: 'm-new', bucketId: SEEDED_BUCKET, candidateId: second.id, author: 'b', mark: 'no', body: 'Not this time.', at: new Date(0).toISOString() });
    await app.goto(`/buckets/${SEEDED_BUCKET}`);
    const chat = page.getByRole('complementary', { name: 'Chat' });
    // The newest added is open first; the notification is about another person.
    await expect(chat).toContainText('Unnamed candidate');
    await page.locator('#app-sidebar').getByRole('button', { name: /^Notifications/ }).click();
    await page.getByRole('dialog', { name: 'Notifications' }).getByRole('link', { name: new RegExp(`commented on ${second.name}`) }).click();
    await expect(chat).toContainText('Not this time.');
    await expect(chat).toContainText(second.name!);
    app.expectHealthy();
  });

  test('at 375 the Chat button brings the chat into view', async ({ app, page }) => {
    await page.setViewportSize({ width: 375, height: 600 });
    enableBuckets(app.db, true);
    await app.goto(`/buckets/${SEEDED_BUCKET}`);
    const chat = page.getByRole('complementary', { name: 'Chat' });
    await expect(chat).not.toBeInViewport();
    await page.getByRole('button', { name: 'Chat about Meera Iyer' }).click();
    await expect(chat.getByRole('heading', { name: 'Meera Iyer' })).toBeInViewport();
    await expect(chat).toBeFocused();
    app.expectHealthy();
  });

  test('the selection bar stays in view down a long list', async ({ app, page }) => {
    await page.setViewportSize({ width: 1440, height: 500 });
    enableBuckets(app.db, true);
    await app.goto('/candidates');
    await page.getByRole('checkbox', { name: 'Select Meera Iyer' }).check();
    await page.mouse.move(700, 300);
    await page.mouse.wheel(0, 2000);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(200);
    await expect(page.getByRole('region', { name: 'Selected candidates' }).getByText('1 selected')).toBeInViewport();
    await look(page, 'selection-bar-scrolled');
    await page.getByRole('region', { name: 'Selected candidates' }).getByRole('button', { name: 'Add to bucket' }).click();
    await expect(page.getByRole('menuitem', { name: 'Strong on APIs' })).toBeInViewport();
    app.expectHealthy();
  });
});

test.describe('the notifications row on a phone', () => {
  test.skip(({ isMobile }) => isMobile, 'a fixed 375 px window in the desktop project');

  test('the drawer has the same row, and the small bell stays in the top bar', async ({ app, page }) => {
    await page.setViewportSize({ width: 375, height: 844 });
    enableBuckets(app.db, true);
    app.db.buckets.viewer = 'b';
    await app.goto('/candidates');
    const name = /^Notifications, \d+ unread$/;
    await expect(page.locator('header').getByRole('button', { name })).toBeVisible();
    await page.getByRole('button', { name: 'Open navigation menu' }).click();
    const row = page.locator('#app-sidebar').getByRole('button', { name });
    await expect(row).toBeVisible();
    await row.click();
    const panel = page.getByRole('dialog', { name: 'Notifications' });
    await expect(panel).toBeVisible();
    const box = (await panel.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(375);
    expect(box.y).toBeGreaterThanOrEqual(0);
    await look(page, 'bell-row-drawer-375');
    await noSideways(app);
    app.expectHealthy();
  });
});

/** The toolbar's one line: every control the same height, the same centre line, inside the row. */
async function toolbarLine(page: Page) {
  const row = page.locator('[data-filter-row]');
  const parts = {
    search: page.getByRole('searchbox', { name: 'Search candidates' }),
    job: page.getByRole('button', { name: /^Filter by Ashby job/ }),
    added: page.getByRole('button', { name: /^Date added/ }),
    scored: page.getByRole('button', { name: /^Scorecard date/ }),
    buckets: page.getByRole('button', { name: /^Buckets, / }),
    filters: page.getByRole('button', { name: /^Filters/ }),
  };
  const boxes: Record<string, { x: number; y: number; width: number; height: number }> = {};
  for (const [key, locator] of Object.entries(parts)) boxes[key] = (await locator.boundingBox())!;
  return { row: (await row.boundingBox())!, boxes };
}

test.describe('the Candidates toolbar, two rows (picture A)', () => {
  test.skip(({ isMobile }) => isMobile, 'fixed windows in the desktop project');

  for (const width of [1440, 1280]) {
    test(`at ${width}: one straight line, the same height, 8 px apart, inside the row; the menu and a custom range keep it so`, async ({ app, page }) => {
      await page.setViewportSize({ width, height: 900 });
      enableBuckets(app.db, true);
      // A long real job name: it must end in an ellipsis, not wrap.
      app.db.ashby.mappings[0].label = 'Senior Staff Backend Engineer, Payments Platform (Remote, India and Southeast Asia)';
      await app.goto('/candidates');
      await expect(page.getByRole('group', { name: /^Lead type/ })).toBeVisible();
      await expect(page.getByText('Lead type:')).toHaveCount(0);
      const { row, boxes } = await toolbarLine(page);
      const all = Object.values(boxes);
      const centre = (b: { y: number; height: number }) => b.y + b.height / 2;
      for (const b of all) {
        expect(Math.abs(centre(b) - centre(all[0])), 'one line').toBeLessThan(1);
        expect(b.height, 'the same height').toBeCloseTo(all[0].height, 0);
        expect(b.x).toBeGreaterThanOrEqual(row.x - 0.5);
        expect(b.x + b.width).toBeLessThanOrEqual(row.x + row.width + 0.5);
      }
      const order = ['search', 'job', 'added', 'scored', 'buckets', 'filters'].map((k) => boxes[k]);
      for (let i = 1; i < order.length; i++) {
        const gap = order[i].x - (order[i - 1].x + order[i - 1].width);
        expect(gap, `gap before control ${i}`).toBeGreaterThan(0);
        expect(gap).toBeLessThan(14);
      }
      // The search takes the free space; the Filters button ends the line.
      expect(boxes.search.width).toBeGreaterThan(boxes.job.width);
      expect(boxes.filters.x + boxes.filters.width).toBeGreaterThan(row.x + row.width - 4);
      // Labels sit inside their controls and the names stay.
      await expect(page.getByRole('button', { name: 'Date added Any time' })).toContainText('Added:');
      await expect(page.getByRole('button', { name: 'Scorecard date Any time' })).toContainText('Scored:');
      await noSideways(app);
      await look(page, `toolbar-${width}`);

      // The Buckets menu opens under its button, in the page.
      await page.getByRole('button', { name: /^Buckets, / }).click();
      const panel = page.locator('[data-buckets-panel]');
      await expect(panel).toBeVisible();
      const pb = (await panel.boundingBox())!;
      expect(pb.x).toBeGreaterThanOrEqual(0);
      expect(pb.x + pb.width).toBeLessThanOrEqual(width);
      await expect(panel.getByRole('button', { name: '+ New bucket' })).toBeVisible();
      if (width === 1440) await look(page, 'toolbar-buckets-menu-open');
      await page.keyboard.press('Escape');

      // The long job name, chosen: it ends in an ellipsis inside its control, one line.
      await page.getByRole('button', { name: /^Filter by Ashby job/ }).click();
      await page.getByRole('option', { name: /^Senior Staff Backend Engineer/ }).click();
      await expect(page).toHaveURL(/job=/);
      const picked = await toolbarLine(page);
      expect(Math.abs(picked.boxes.job.height - boxes.job.height)).toBeLessThan(1);
      expect(Math.abs(picked.boxes.job.width - boxes.job.width)).toBeLessThan(2);

      // A custom date range: the fields come under the line; the line is unchanged and no button is covered.
      await page.getByRole('button', { name: /^Date added/ }).click();
      await page.getByRole('option', { name: 'Custom range' }).click();
      const range = page.locator('[data-date-range="Date added"]');
      await expect(range).toBeVisible();
      await range.getByLabel('From').fill('2026-01-01');
      await range.getByLabel('To').fill('2026-12-31');
      await expect(page).toHaveURL(/added=2026-01-01\.\.2026-12-31/);
      const again = await toolbarLine(page);
      for (const k of Object.keys(boxes)) {
        expect(Math.abs(again.boxes[k].y - boxes[k].y), k).toBeLessThan(1);
        expect(Math.abs(again.boxes[k].width - boxes[k].width), k).toBeLessThan(2);
      }
      const rb = (await range.boundingBox())!;
      expect(rb.y).toBeGreaterThanOrEqual(row.y + row.height - 1);
      await expect(page.getByRole('button', { name: /^Filters/ })).toBeVisible();
      await expect(page.getByRole('button', { name: /^Date added/ })).toContainText('Custom range');
      await noSideways(app);
      await look(page, `toolbar-custom-range-${width}`);
      app.expectHealthy();
    });
  }

  for (const width of [375, 640, 768, 1023, 1024, 1200]) {
    for (const jobs of [true, false]) {
      test(`at ${width}, ${jobs ? 'with' : 'without'} the job filter, the open Buckets menu is inside the window`, async ({ app, page }) => {
        await page.setViewportSize({ width, height: 844 });
        enableBuckets(app.db, true);
        if (!jobs) app.db.ashby.mappings = [];
        await app.goto('/candidates');
        await page.getByRole('button', { name: /^Buckets, / }).click();
        const pb = (await page.locator('[data-buckets-panel]').boundingBox())!;
        expect(pb.x).toBeGreaterThanOrEqual(0);
        expect(pb.x + pb.width).toBeLessThanOrEqual(width);
        await noSideways(app);
      });
    }
  }

  test('at 375: search on its own full row, the others two to a row, nothing sideways', async ({ app, page }) => {
    await page.setViewportSize({ width: 375, height: 844 });
    enableBuckets(app.db, true);
    app.db.ashby.mappings[0].label = 'Senior Staff Backend Engineer, Payments Platform (Remote, India and Southeast Asia)';
    await app.goto('/candidates');
    const { row, boxes } = await toolbarLine(page);
    expect(boxes.search.width).toBeGreaterThan(row.width - 2);
    expect(boxes.job.y).toBeGreaterThan(boxes.search.y + boxes.search.height);
    // Two to a row: job + added, scored + buckets, then filters.
    expect(Math.abs(boxes.job.y - boxes.added.y)).toBeLessThan(1);
    expect(Math.abs(boxes.scored.y - boxes.buckets.y)).toBeLessThan(1);
    expect(boxes.scored.y).toBeGreaterThan(boxes.job.y + boxes.job.height);
    expect(boxes.filters.y).toBeGreaterThan(boxes.scored.y + boxes.scored.height);
    for (const b of Object.values(boxes)) expect(b.x + b.width).toBeLessThanOrEqual(row.x + row.width + 0.5);
    await noSideways(app);
    await look(page, 'toolbar-375');
    await page.getByRole('button', { name: /^Buckets, / }).click();
    const pb = (await page.locator('[data-buckets-panel]').boundingBox())!;
    expect(pb.x).toBeGreaterThanOrEqual(0);
    expect(pb.x + pb.width).toBeLessThanOrEqual(375);
    await look(page, 'toolbar-buckets-menu-375');
    await noSideways(app);
    app.expectHealthy();
  });
});
