/**
 * The R1 review page in a real browser: real layout, real <video>, real axe.
 *
 * The app under test is the real app; only its backends are fake. The mint answers with a `data:` URI,
 * so this proves the wiring (when a link is minted, what is drawn, where a click lands), not decoding.
 * Nothing here measures time: the harness's clock is frozen.
 *
 * The screenshots are the look at each tab at 1440x900.
 */
import path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { ARTIFACTS_DIR, auditA11y } from './fixtures/axe';
import { ADMIN_USER_ID, R1_CANDIDATE_ID, R1_REC_LENGTH_SEC, R1_ROUND_ID, R1_REVIEW_CUT_TURN, R1_REVIEW_SEEK_SEC, R1_SESSION_ATTEMPT_1, R1_SESSION_ATTEMPT_2, r1ReviewTooShort, r1ReviewWithWarnings } from './fixtures/data';
import { expect, test, type AppHarness } from './fixtures/harness';
import { horizontalOverflow } from './fixtures/layout';

const ADDRESS = `/interviews/${R1_ROUND_ID}`;

const mints = (app: AppHarness) => app.calls.filter((c) => /\/api\/interview-rounds\/[^/]+\/recording\?session_id=/.test(c.url));
const reads = (app: AppHarness) => app.calls.filter((c) => /\/api\/interview-rounds\/[^/]+\/review$/.test(c.url));
const position = (media: Locator) => media.evaluate((el: HTMLMediaElement) => el.currentTime);
const lit = (page: Page) => page.locator('[data-turn-row][aria-current="true"]');

/**
 * A quote plays its turn (owner, 2026-12-08), and the fixture's file is shorter than the turn: it would
 * end at once and light another row. So the mint is held, and the press is what is under test. Returns
 * the mints asked for.
 */
async function holdTheMint(page: Page): Promise<string[]> {
  const asked: string[] = [];
  await page.route(/\/api\/interview-rounds\/[^/]+\/recording\?session_id=/, (route) => {
    asked.push(route.request().url());
  });
  return asked;
}

async function look(page: Page, name: string, project: string) {
  await page.screenshot({ path: path.join(ARTIFACTS_DIR, 'r1-review', project, `${name}.png`), animations: 'disabled', caret: 'hide' });
}

async function noSideways(app: AppHarness) {
  expect(await horizontalOverflow(app.page), 'the page must not scroll sideways').toEqual({ overflowPx: 0, offenders: [] });
}

test.describe('a look at each tab', () => {
  for (const tab of ['overview', 'briefing', 'resume', 'recording'] as const) {
    test(`${tab} reads, fits and passes axe`, async ({ app, page }, testInfo) => {
      await app.goto(`${ADDRESS}?tab=${tab}`);
      await expect(page.getByRole('heading', { level: 1 })).toContainText('Sales Program Advisor role-play, Naveen Kapoor');
      await expect(page.getByRole('tablist', { name: 'R1 review sections' }).getByRole('tab', { selected: true })).toHaveText(new RegExp(tab, 'i'));
      await noSideways(app);
      await look(page, tab, testInfo.project.name);
      await auditA11y(page, testInfo, `r1-review-${tab}`, { strict: true });
      expect(mints(app)).toHaveLength(0);
      app.expectHealthy();
    });
  }

  test('Recording keeps the video, the controls and the strip on the first screen', async ({ app, page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'the first-screen rule is for the 1440x900 layout');
    await app.goto(`${ADDRESS}?tab=recording`);
    const bottom = await page.locator('[data-call-strip]').evaluate((el) => el.getBoundingClientRect().bottom);
    expect(bottom).toBeLessThanOrEqual(900);
    const video = await page.locator('[data-r1-recording-state]').boundingBox();
    const transcript = await page.getByRole('region', { name: 'Transcript', exact: true }).boundingBox();
    expect(video!.x + video!.width).toBeLessThan(transcript!.x);
  });

  test('draws talk from stored ends, and leaves a cut AI line a tick', async ({ app, page }) => {
    const { attempts } = app.db.r1.review;
    await app.goto(`${ADDRESS}?tab=recording`);
    await expect(page.locator('[data-talk-bar]')).toHaveCount(attempts[0].turns.length - 1);
    await expect(page.locator('[data-turn-tick]')).toHaveCount(1);
    expect(attempts[0].turns[R1_REVIEW_CUT_TURN].interrupted).toBe(true);
    await expect(page.locator(`[data-turn-row="${R1_REVIEW_CUT_TURN}"]`)).toContainText('Cut off');
  });

  test('an older interview has no stored ends, so every turn is a tick', async ({ app, page }) => {
    const { review } = app.db.r1;
    const turns = review.attempts[0].turns.map((turn) => ({ ...turn, turn_ended_at_ms: null, ai_voice: null }));
    app.db.r1.review = { ...review, attempts: [{ ...review.attempts[0], turns }] };
    await app.goto(`${ADDRESS}?tab=recording`);
    await expect(page.locator('[data-talk-bar]')).toHaveCount(0);
    await expect(page.locator('[data-turn-tick]')).toHaveCount(turns.length);
  });

  test('three attempts wrap inside the header, so a phone never scrolls sideways', async ({ app, page }) => {
    const { review } = app.db.r1;
    const [scored] = review.attempts;
    const start = (session: string, attempt: number, counted: boolean) => ({ ...scored, session_id: session, attempt_number: attempt, counted, turns: [] });
    app.db.r1.review = { ...review, attempts: [start('11111111-1111-4111-8111-111111111111', 1, false), { ...scored, counted: true }, start('22222222-2222-4222-8222-222222222222', 2, true)] };
    await page.setViewportSize({ width: 390, height: 844 });
    await app.goto(ADDRESS);
    await expect(page.getByRole('group', { name: 'Attempt' }).getByRole('button')).toHaveCount(3);
    await noSideways(app);
  });

  test('stacks the transcript under the strip below 1180 px', async ({ app, page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'set by width');
    await page.setViewportSize({ width: 1100, height: 800 });
    await app.goto(`${ADDRESS}?tab=recording`);
    const strip = await page.locator('[data-call-strip]').boundingBox();
    const transcript = await page.getByRole('region', { name: 'Transcript', exact: true }).boundingBox();
    expect(transcript!.y).toBeGreaterThanOrEqual(strip!.y + strip!.height);
    await noSideways(app);
  });
});

test.describe('forced colours', () => {
  test('the marks on the strip survive: they are fills, which forcing would drop', async ({ app, page }) => {
    await page.emulateMedia({ forcedColors: 'active' });
    await app.goto(`${ADDRESS}?tab=recording`);
    const canvas = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    for (const selector of ['[data-playhead]', '[data-turn-tick]']) {
      const fill = await page.locator(selector).first().evaluate((el) => getComputedStyle(el).backgroundColor);
      expect(fill, selector).not.toBe(canvas);
      expect(fill, selector).not.toBe('rgba(0, 0, 0, 0)');
    }
  });

  test('the verdict ruler survives: its zones, its two cut-offs and the score mark are fills, which forcing would drop', async ({ app, page }) => {
    await page.emulateMedia({ forcedColors: 'active' });
    await app.goto(ADDRESS);
    const canvas = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const drawn = async (selector: string, count: number) => {
      const marks = page.locator(selector);
      await expect(marks).toHaveCount(count);
      for (const mark of await marks.all()) {
        const fill = await mark.evaluate((el) => getComputedStyle(el).backgroundColor);
        expect(fill, selector).not.toBe(canvas);
        expect(fill, selector).not.toBe('rgba(0, 0, 0, 0)');
      }
    };
    await drawn('[data-ruler-zone]', 3);
    await drawn('[data-cut]', 2);
    // The strip on the Recording tab carries `data-mark` too, so this is the ruler's own.
    await drawn('div:has(> [data-cut]) > [data-mark]', 1);
    // A circle is an svg, which keeps its author colour unless it is handed the word's.
    const verdict = page.locator('p', { has: page.locator('[data-verdict-mark]') });
    const circle = verdict.locator('circle');
    expect(await circle.evaluate((el) => getComputedStyle(el).stroke)).toBe(await verdict.evaluate((el) => getComputedStyle(el).color));
  });
});

test.describe('the verdict always shows (owner 2026-11-26 / 2026-12-02)', () => {
  test('a verdict with warnings reads as a verdict, with its checks beside it, and passes axe', async ({ app, page }, testInfo) => {
    app.db.r1.review = r1ReviewWithWarnings(app.db.r1.review);
    await app.goto(ADDRESS);
    await expect(page.getByText('Not scored', { exact: false })).toHaveCount(0);
    const verdict = page.locator('p', { has: page.locator('[data-verdict-mark]') });
    await expect(verdict).toContainText('Reject');
    await expect(page.getByText(/^This verdict has warnings: some checks did not pass/)).toBeVisible();
    await expect(page.getByText('The AI voice was slow to respond.')).toBeVisible();
    await expect(page.getByText('The scoring runs disagreed.')).toBeVisible();
    await noSideways(app);
    await auditA11y(page, testInfo, 'r1-review-verdict-with-warnings', { strict: true });
    await look(page, 'overview-verdict-with-warnings', testInfo.project.name);
  });

  test('a role-play too short to score says so, with the turn count, and shows no verdict', async ({ app, page }, testInfo) => {
    app.db.r1.review = r1ReviewTooShort(app.db.r1.review);
    await app.goto(ADDRESS);
    await expect(page.getByText('Not scored: there was not enough role-play to score. The candidate gave 3 role-play answers; at least 8 are needed.')).toBeVisible();
    await expect(page.locator('[data-verdict-mark]')).toHaveCount(0);
    await noSideways(app);
    await auditA11y(page, testInfo, 'r1-review-not-enough-roleplay', { strict: true });
    await look(page, 'overview-not-enough-roleplay', testInfo.project.name);
  });
});

test.describe('getting there', () => {
  test('opens from the R1 tab', async ({ app, page }) => {
    await app.goto(`/candidates/${R1_CANDIDATE_ID}?tab=r1`);
    await page.getByRole('link', { name: 'Open R1 review' }).click();
    await expect(page).toHaveURL(new RegExp(`/interviews/${R1_ROUND_ID}$`));
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Sales Program Advisor role-play');
    // How many: the dev server runs StrictMode, which reads twice. The unit test pins exactly one.
    expect(reads(app).length).toBeGreaterThan(0);
    expect(app.unmocked).toEqual([]);
  });

  test('an address that opens nothing says so, in one plain state', async ({ app, page }) => {
    await app.goto('/interviews/99999999-9999-4999-8999-999999999999');
    await expect(page.getByText('This interview is not available.')).toBeVisible();
    await expect(page.getByRole('tablist')).toHaveCount(0);
  });
});

test.describe('playing', () => {
  test('mints on the first play, with no native controls', async ({ app, page }) => {
    await app.goto(`${ADDRESS}?tab=recording`);
    await expect(page.locator('video, audio')).toHaveCount(0);
    expect(mints(app)).toHaveLength(0);

    await page.getByRole('button', { name: 'Play', exact: true }).click();
    const video = page.locator('video');
    await expect(video).toHaveCount(1);
    await expect(video).toHaveAttribute('controlslist', 'nodownload');
    await expect(video).not.toHaveAttribute('controls', /.*/);
    await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible();
    expect(mints(app)).toHaveLength(1);
    await expect(page.locator('body')).not.toContainText('data:audio');
    expect(app.external).toEqual([]);
  });

  test('the timecode seeks and lights its row, and the words stay selectable', async ({ app, page }) => {
    await app.goto(`${ADDRESS}?tab=recording`);
    const row = page.locator('[data-turn-row="3"]');
    await row.getByRole('button', { name: /^Play from 1:10/ }).click();
    await expect(row).toHaveAttribute('aria-current', 'true');
    const video = page.locator('video');
    await expect.poll(() => position(video)).toBeGreaterThanOrEqual(R1_REVIEW_SEEK_SEC - 0.5);
    await expect(lit(page)).toHaveCount(1);

    const words = row.getByText('I look after inbound enquiries');
    expect(await words.evaluate((el) => getComputedStyle(el).userSelect)).not.toBe('none');
    expect(await words.evaluate((el) => el.closest('button'))).toBeNull();
  });

  test('the keys work inside the player, and speed reaches the media', async ({ app, page }) => {
    await app.goto(`${ADDRESS}?tab=recording`);
    await page.getByRole('button', { name: 'Play', exact: true }).click();
    const video = page.locator('video');
    await expect(video).toHaveCount(1);
    await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.readyState)).toBeGreaterThan(0);

    await page.getByRole('button', { name: 'Forward 15 seconds' }).focus();
    await page.keyboard.press('k');
    await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
    const before = await position(video);
    await page.keyboard.press('l');
    await expect.poll(() => position(video)).toBeGreaterThanOrEqual(before + 14);

    await page.keyboard.press(']');
    expect(await video.evaluate((el: HTMLVideoElement) => el.playbackRate)).toBe(1.25);
    await page.getByRole('button', { name: /^Speed/ }).click();
    await page.getByRole('option', { name: '2x', exact: true }).click();
    expect(await video.evaluate((el: HTMLVideoElement) => el.playbackRate)).toBe(2);
  });

  test('leaving the tab pauses the recording and keeps the place', async ({ app, page }) => {
    await app.goto(`${ADDRESS}?tab=recording`);
    await page.getByRole('button', { name: 'Play', exact: true }).click();
    const video = page.locator('video');
    await expect(video).toHaveCount(1);
    await expect.poll(() => video.evaluate((el: HTMLVideoElement) => !el.paused)).toBe(true);
    await page.getByRole('tab', { name: 'Overview' }).click();
    await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.paused)).toBe(true);
    await page.getByRole('tab', { name: 'Recording' }).click();
    expect(mints(app)).toHaveLength(1);
  });
});

test.describe('bringing the keys in', () => {
  test('a press on the tab lets K start the recording', async ({ app, page }) => {
    await app.goto(ADDRESS);
    await page.getByRole('tab', { name: 'Recording' }).click();
    await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeFocused();
    await page.keyboard.press('k');
    await expect(page.locator('video')).toHaveCount(1);
    expect(mints(app)).toHaveLength(1);
  });

  test('the arrow keys stay with the tabs', async ({ app, page }) => {
    await app.goto(`${ADDRESS}?tab=resume`);
    await page.getByRole('tab', { name: 'Resume' }).focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('tab', { name: 'Recording' })).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(page.getByRole('tab', { name: 'Resume' })).toHaveAttribute('aria-selected', 'true');
  });

  test('a click on the picture plays and pauses, and the keys answer after it', async ({ app, page }) => {
    await app.goto(`${ADDRESS}?tab=recording`);
    const picture = page.locator('[data-r1-recording-state]');
    await picture.click();
    const video = page.locator('video');
    await expect(video).toHaveCount(1);
    await expect.poll(() => video.evaluate((el: HTMLVideoElement) => !el.paused)).toBe(true);
    await picture.click();
    await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.paused)).toBe(true);
    await page.keyboard.press('k');
    await expect.poll(() => video.evaluate((el: HTMLVideoElement) => !el.paused)).toBe(true);
  });
});

test.describe('the strip and the transcript answer the reader', () => {
  test('a phase and a role-play mark answer the pointer, so their tooltips can show', async ({ app, page }) => {
    await app.goto(`${ADDRESS}?tab=recording`);
    for (const selector of ['[data-phase]', '[data-marker]']) {
      // The widest, because on a phone the shortest phases are drawn wider than they last and overlap a
      // neighbour. What matters here is that the rail under them does not take the pointer.
      const onTop = await page.locator(selector).evaluateAll((els) => {
        const widest = els.reduce((a, b) => (b.getBoundingClientRect().width > a.getBoundingClientRect().width ? b : a));
        widest.scrollIntoView({ block: 'center' });
        const box = widest.getBoundingClientRect();
        return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === widest;
      });
      expect(onTop, selector).toBe(true);
    }
    await expect(page.locator('[data-call-strip] figcaption')).toContainText('Phases: ');
  });

  test('a press on a phase seeks like a press on the rail', async ({ app, page }) => {
    await app.goto(`${ADDRESS}?tab=recording`);
    await page.locator('[data-phase]').last().click();
    await expect(page.getByTestId('position')).not.toHaveText('0:00');
  });

  test('the playhead is dragged, and letting go plays from there (owner, 2026-12-08)', async ({ app, page }) => {
    await app.goto(`${ADDRESS}?tab=recording`);
    const rail = page.getByRole('slider', { name: 'Position in the recording' });
    const box = (await rail.boundingBox())!;
    const max = Number(await rail.getAttribute('aria-valuemax'));
    // The scale is the review's length; the file the mint serves is shorter, so the drag stays inside it.
    const to = (R1_REC_LENGTH_SEC * 0.6) / max;
    const y = box.y + 12;
    await page.mouse.move(box.x + 2, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * (to / 2), y, { steps: 4 });
    await page.mouse.move(box.x + box.width * to, y, { steps: 4 });
    await page.mouse.up();
    const landed = Number(await rail.getAttribute('aria-valuenow'));
    expect(landed).toBeGreaterThan(R1_REC_LENGTH_SEC * 0.5);
    expect(landed).toBeLessThan(R1_REC_LENGTH_SEC * 0.7);
    await expect(page.getByTestId('position')).not.toHaveText('0:00');

    // Letting go mints the link and plays from where the drag left it.
    const video = page.locator('video');
    await expect(video).toHaveCount(1);
    expect(mints(app)).toHaveLength(1);
    await expect.poll(() => position(video)).toBeGreaterThanOrEqual(landed - 1);
    await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible();
  });

  test('the keys step the rail and it says where it is as a sentence, and start nothing', async ({ app, page }) => {
    await app.goto(`${ADDRESS}?tab=recording`);
    const rail = page.getByRole('slider', { name: 'Position in the recording' });
    await rail.focus();
    await page.keyboard.press('PageUp');
    await expect(rail).toHaveAttribute('aria-valuenow', '15');
    await expect(rail).toHaveAttribute('aria-valuetext', /^15 seconds of \d+ minutes?( \d+ seconds?)?$/);
    await page.keyboard.press('ArrowRight');
    await expect(rail).toHaveAttribute('aria-valuenow', '20');
    await page.keyboard.press('PageDown');
    await expect(rail).toHaveAttribute('aria-valuenow', '5');
    await page.keyboard.press('Home');
    await expect(rail).toHaveAttribute('aria-valuetext', /^0 seconds of /);
    await expect(page.locator('video, audio')).toHaveCount(0);
    expect(mints(app)).toHaveLength(0);
  });

  test('a recording with no stored start reads "≈" on every time, and a time still plays', async ({ app, page }, testInfo) => {
    const review = app.db.r1.review;
    app.db.r1.review = {
      ...review,
      attempts: review.attempts.map((attempt) => ({ ...attempt, recording: { ...attempt.recording, started_at_ms: null } })),
    };
    await app.goto(`${ADDRESS}?tab=recording`);
    await expect(page.getByText('Times in this call (≈) are estimated from its first turn, so playback can start a moment early or late.')).toBeVisible();
    const estimated = page.locator('[data-turn-row="3"]').getByRole('button', { name: /^Play from about / });
    const text = (await estimated.textContent())!;
    const [, minutes, seconds] = /≈(\d+):(\d\d)/.exec(text)!;
    const at = Number(minutes) * 60 + Number(seconds);
    await estimated.click();
    const video = page.locator('video');
    await expect(video).toHaveCount(1);
    await expect.poll(() => position(video)).toBeGreaterThanOrEqual(at - 1);
    expect(await position(video)).toBeLessThan(at + 5);
    await auditA11y(page, testInfo, 'r1-review-recording-estimated', { strict: true });
  });

  test('a move of the panel\'s own keeps following: its `scroll` is not the reader', async ({ app, page }) => {
    await app.goto(`${ADDRESS}?tab=recording`);
    const rail = page.getByRole('slider', { name: 'Position in the recording' });
    await rail.focus();
    await page.keyboard.press('End');
    const scroller = page.getByRole('region', { name: 'Transcript turns' });
    await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    // The event lands after the frame that moved it.
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    await expect(page.getByRole('button', { name: 'Back to current' })).toHaveCount(0);
  });

  test('a scroll the reader makes stops following, and a row change no longer moves the panel', async ({ app, page }) => {
    await app.goto(`${ADDRESS}?tab=recording&t=${R1_REVIEW_SEEK_SEC}`);
    const scroller = page.getByRole('region', { name: 'Transcript turns' });
    await expect(page.getByRole('button', { name: 'Back to current' })).toHaveCount(0);
    await scroller.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await expect(page.getByRole('button', { name: 'Back to current' })).toBeVisible();
    const parked = await scroller.evaluate((el) => el.scrollTop);
    await page.getByRole('button', { name: 'Back 15 seconds' }).click();
    expect(await scroller.evaluate((el) => el.scrollTop)).toBe(parked);
  });
});

test.describe('moving between the scorecard and the recording', () => {
  test('a quote opens Recording at its turn, and plays it (owner, 2026-12-08)', async ({ app, page }) => {
    const asked = await holdTheMint(page);
    await app.goto(ADDRESS);
    await page.getByRole('button', { name: /What made you start looking at this now/ }).click();
    await expect(page.getByRole('tab', { name: 'Recording' })).toHaveAttribute('aria-selected', 'true');
    await expect(page).toHaveURL(/tab=recording/);
    await expect(page).toHaveURL(/t=318/);
    await expect(page.locator('[data-turn-row="9"]')).toHaveAttribute('aria-current', 'true');
    // In view inside its panel: on a phone the panel itself is below the video.
    const inPanel = await page.locator('[data-turn-row="9"]').evaluate((row) => {
      const panel = row.closest('[role="region"]')!.getBoundingClientRect();
      const box = row.getBoundingClientRect();
      return box.top >= panel.top && box.bottom <= panel.bottom;
    });
    expect(inPanel).toBe(true);
    // A quote is a jump button: it plays its turn, so the link is asked for and Play is busy until it comes.
    await expect(page.locator('[data-tape-toggle]')).toBeFocused();
    await expect.poll(() => asked.length).toBe(1);
    await expect(page.locator('[data-tape-toggle]')).toHaveAttribute('aria-busy', 'true');
  });

  test('searching narrows the transcript, and the filter keeps to the candidate', async ({ app, page }) => {
    await app.goto(`${ADDRESS}?tab=recording`);
    await page.getByRole('searchbox', { name: 'Search the transcript' }).fill('Thursday');
    await expect(page.getByText('3 of 27 turns')).toBeVisible();
    await page.getByRole('button', { name: 'Candidate only' }).click();
    await expect(page.getByText('1 of 27 turns')).toBeVisible();
  });
});

test.describe('notes at a moment', () => {
  const COLLEAGUE_ID = '9c0d1111-0000-4000-8000-000000000000';
  const stored = (app: AppHarness, over: Partial<AppHarness['db']['notes'][number]>) =>
    app.db.notes.push({
      id: `0000000${app.db.notes.length}-0000-4000-8000-000000000000`, candidate_id: R1_CANDIDATE_ID, author_id: ADMIN_USER_ID, note: 'Asked the right follow-up here.',
      created_at: '2026-11-05T09:30:00.000Z', round_id: R1_ROUND_ID, session_id: R1_SESSION_ATTEMPT_1, media_ms: R1_REVIEW_SEEK_SEC * 1000, ...over,
    });
  const notes = (page: Page) => page.getByRole('region', { name: 'Notes', exact: true });
  const openNotes = (page: Page) => page.getByRole('tab', { name: 'Notes' }).click();
  const posts = (app: AppHarness) => app.calls.filter((c) => c.method === 'POST' && new URL(c.url).pathname === '/api/notes');

  test('notes pinned close together leave the strip on the first screen', async ({ app, page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'the first-screen rule is for the 1440x900 layout');
    // Seconds apart, so every flag would want a lane of its own: this is how a reviewer pins them. The
    // fixture's quotes already fill the three lanes of Moments, so this is the strip at its tallest.
    for (let index = 0; index < 8; index += 1) stored(app, { media_ms: 60_000 + index * 5000, note: `Close note ${index}.` });
    await app.goto(`${ADDRESS}?tab=recording`);
    await expect(page.locator('[data-note-flag]')).toHaveCount(8);
    const strip = page.locator('[data-call-strip]');
    // Three lanes, 60 of its own pixels: drawn at 0.8 on this wide screen (`.app-scale-80`), 48 on screen.
    const lanes = await page.locator('[data-moment-row="Moments"]').evaluate((row) => ({
      own: (row as HTMLElement).offsetHeight,
      drawn: row.getBoundingClientRect().height,
    }));
    expect(lanes.own).toBe(60);
    expect(lanes.drawn).toBeCloseTo(60 * 0.8, 1);
    expect(await strip.evaluate((el) => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(900);
    await expect(strip.getByRole('button', { name: 'Hide speakers' })).toBeInViewport({ ratio: 1 });
    await look(page, 'notes-close-together', testInfo.project.name);
  });

  test('every crowded flag is still reached by the keyboard, and comes to the front as it is', async ({ app, page }) => {
    for (let index = 0; index < 3; index += 1) stored(app, { media_ms: 60_000 + index * 1000, note: `Close note ${index}.` });
    await app.goto(`${ADDRESS}?tab=recording`);
    await page.getByRole('button', { name: 'Note, 1:00' }).focus();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Note, 1:01' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Note, 1:02' })).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    const flag = page.getByRole('button', { name: 'Note, 1:01' });
    const onTop = await flag.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
    });
    expect(onTop).toBe(true);
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('position')).toHaveText('1:01');
    await expect(page.getByRole('tab', { name: 'Notes' })).toHaveAttribute('aria-selected', 'true');
  });

  test('the tab reads, fits and passes axe', async ({ app, page }, testInfo) => {
    stored(app, {});
    stored(app, { author_id: COLLEAGUE_ID, media_ms: 30_000, note: 'Warm opening.\nGood rapport.' });
    stored(app, { media_ms: null, note: 'Worth a second listen.' });
    await app.goto(`${ADDRESS}?tab=recording`);
    await openNotes(page);
    await expect(notes(page).locator('[data-note-row]')).toHaveCount(3);
    await expect(page.locator('[data-note-flag]')).toHaveCount(2);
    await noSideways(app);
    await look(page, 'notes', testInfo.project.name);
    await auditA11y(page, testInfo, 'r1-review-notes', { strict: true });

    await notes(page).getByRole('button', { name: /^Add note at/ }).click();
    await look(page, 'notes-writing', testInfo.project.name);
    await auditA11y(page, testInfo, 'r1-review-notes-writing', { strict: true });
    expect(mints(app)).toHaveLength(0);
    app.expectHealthy();
  });

  test('a note is pinned to the playhead, gets its flag, and its timecode brings the reader back', async ({ app, page }) => {
    await app.goto(`${ADDRESS}?tab=recording&t=${R1_REVIEW_SEEK_SEC}`);
    await openNotes(page);
    await notes(page).getByRole('button', { name: 'Add note at 1:10' }).click();
    await expect(notes(page).getByRole('textbox', { name: 'Note at 1:10' })).toBeFocused();
    await page.keyboard.type('Good question, kept it short.');
    await notes(page).getByRole('button', { name: 'Save note' }).click();

    await expect(notes(page).locator('[data-note-row]')).toHaveCount(1);
    await expect(notes(page).getByRole('button', { name: /^Add note at/ })).toBeFocused();
    await expect(page.getByRole('button', { name: 'Note, 1:10' })).toBeVisible();
    await expect(notes(page).locator('[data-note-row]')).toContainText('You');
    expect(posts(app)).toHaveLength(1);
    expect(app.db.notes.at(-1)).toMatchObject({ round_id: R1_ROUND_ID, session_id: R1_SESSION_ATTEMPT_1, media_ms: R1_REVIEW_SEEK_SEC * 1000 });

    await page.getByRole('button', { name: 'Back 15 seconds' }).click();
    await expect(page.getByTestId('position')).toHaveText('0:55');
    await expect(notes(page).getByRole('button', { name: 'Add note at 0:55' })).toBeVisible();
    await notes(page).getByRole('button', { name: /^Go to 1:10/ }).click();
    await expect(page.getByTestId('position')).toHaveText('1:10');
    expect(mints(app)).toHaveLength(0);
  });

  test('the words stay selectable, and only the timecode seeks', async ({ app, page }) => {
    stored(app, { note: 'Selectable words.' });
    await app.goto(`${ADDRESS}?tab=recording`);
    await openNotes(page);
    const words = notes(page).getByText('Selectable words.');
    expect(await words.evaluate((el) => getComputedStyle(el).userSelect)).not.toBe('none');
    expect(await words.evaluate((el) => el.closest('button'))).toBeNull();
  });

  test('a press on a flag seeks and opens the note, in view inside its panel', async ({ app, page }) => {
    for (let index = 0; index < 14; index += 1) stored(app, { media_ms: 20_000 + index * 1000, note: `Earlier note ${index}.` });
    stored(app, { note: 'The one pressed.' });
    await app.goto(`${ADDRESS}?tab=recording`);
    await expect(page.getByRole('tab', { name: 'Transcript' })).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('button', { name: 'Note, 1:10' }).click();
    await expect(page.getByRole('tab', { name: 'Notes' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('position')).toHaveText('1:10');
    await expect(page.locator(`[data-turn-row="3"]`)).toHaveAttribute('aria-current', 'true');
    const inPanel = await notes(page).getByText('The one pressed.').evaluate((words) => {
      const box = words.closest('[role="region"]')!.getBoundingClientRect();
      const row = words.getBoundingClientRect();
      return row.top >= box.top && row.bottom <= box.bottom;
    });
    expect(inPanel).toBe(true);
  });

  test('a flag on a quote\'s own second stays pressable: notes have their own row on the strip', async ({ app, page }) => {
    stored(app, { media_ms: 318_000, note: 'Right on the quote.' });
    await app.goto(`${ADDRESS}?tab=recording`);
    await page.getByRole('button', { name: 'Note, 5:18' }).click();
    await expect(page.getByRole('tab', { name: 'Notes' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('position')).toHaveText('5:18');
  });

  test('a quote pressed with Notes left open shows its turn beside the video', async ({ app, page }) => {
    await holdTheMint(page);
    await app.goto(`${ADDRESS}?tab=recording`);
    await openNotes(page);
    await page.getByRole('tab', { name: 'Overview' }).click();
    await page.getByRole('button', { name: /What made you start looking at this now/ }).click();
    await expect(page.getByRole('tab', { name: 'Transcript' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('[data-turn-row="9"]')).toBeVisible();
    await expect(page.locator('[data-turn-row="9"]')).toHaveAttribute('aria-current', 'true');
  });

  test('an unsaved note waits on its attempt while the reader looks at another', async ({ app, page }) => {
    await app.goto(`${ADDRESS}?tab=recording&t=${R1_REVIEW_SEEK_SEC}`);
    await openNotes(page);
    await notes(page).getByRole('button', { name: 'Add note at 1:10' }).click();
    await page.keyboard.type('Half a thought.');
    const attempts = page.getByRole('group', { name: 'Attempt', exact: true });
    await attempts.getByRole('button', { name: /^Attempt 2/ }).click();
    await expect(notes(page).getByRole('textbox')).toHaveCount(0);
    await attempts.getByRole('button', { name: /^Attempt 1/ }).click();
    await expect(notes(page).getByRole('textbox', { name: 'Note at 1:10' })).toHaveValue('Half a thought.');
    expect(posts(app)).toHaveLength(0);
  });

  test('the arrow keys move the tabs and leave the recording where it is', async ({ app, page }) => {
    await app.goto(`${ADDRESS}?tab=recording&t=${R1_REVIEW_SEEK_SEC}`);
    await page.getByRole('tab', { name: 'Transcript' }).focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('tab', { name: 'Notes' })).toBeFocused();
    await expect(page.getByRole('tab', { name: 'Notes' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('position')).toHaveText('1:10');
  });

  test('each attempt has its own notes and flags', async ({ app, page }) => {
    stored(app, { note: 'On the first attempt.' });
    stored(app, { note: 'On the retake.', session_id: R1_SESSION_ATTEMPT_2, media_ms: 5000 });
    await app.goto(`${ADDRESS}?tab=recording&attempt=2`);
    await openNotes(page);
    await expect(notes(page).getByText('On the retake.')).toBeVisible();
    await expect(notes(page).getByText('On the first attempt.')).toHaveCount(0);
    await expect(page.locator('[data-note-flag]')).toHaveCount(1);
  });

  test('a long unbroken note wraps, and the page never scrolls sideways', async ({ app, page }) => {
    stored(app, { note: 'x'.repeat(2000) });
    await app.goto(`${ADDRESS}?tab=recording`);
    await openNotes(page);
    await expect(notes(page).locator('[data-note-row]')).toHaveCount(1);
    await noSideways(app);
    const inside = await notes(page).locator('[data-note-row]').evaluate((row) => row.getBoundingClientRect().right <= row.closest('[role="region"]')!.getBoundingClientRect().right);
    expect(inside).toBe(true);
  });

  test('a flag survives forced colours, as the other marks do', async ({ app, page }) => {
    stored(app, {});
    await page.emulateMedia({ forcedColors: 'active' });
    await app.goto(`${ADDRESS}?tab=recording`);
    const canvas = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const fill = await page.locator('[data-note-flag] [data-mark]').first().evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(fill).not.toBe(canvas);
    expect(fill).not.toBe('rgba(0, 0, 0, 0)');
  });

  test('a viewer reads the notes, and is offered nothing to write', async ({ app, page }) => {
    app.db.me.role = 'viewer';
    stored(app, {});
    await app.goto(`${ADDRESS}?tab=recording`);
    await openNotes(page);
    await expect(notes(page).locator('[data-note-row]')).toHaveCount(1);
    await expect(notes(page).getByRole('button', { name: /^Add note/ })).toHaveCount(0);
  });

  test('with no recording a note still reads, and a new one carries no time', async ({ app, page }) => {
    const { review } = app.db.r1;
    app.db.r1.review = { ...review, attempts: [{ ...review.attempts[0], recording: { state: 'none' } }] };
    stored(app, {});
    await app.goto(`${ADDRESS}?tab=recording`);
    await openNotes(page);
    await expect(notes(page).locator('[data-note-row]')).toContainText('1:10');
    await expect(notes(page).getByRole('button', { name: /^Go to/ })).toHaveCount(0);
    await notes(page).getByRole('button', { name: 'Add note', exact: true }).click();
    await notes(page).getByRole('textbox').fill('Heard about this from the candidate.');
    await notes(page).getByRole('button', { name: 'Save note' }).click();
    await expect(notes(page).locator('[data-note-row]')).toHaveCount(2);
    expect(app.db.notes.at(-1)).toMatchObject({ round_id: R1_ROUND_ID, session_id: R1_SESSION_ATTEMPT_1, media_ms: null });
  });
});

test.describe('the states', () => {
  test('an appeal withholds every score and keeps the interview', async ({ app, page }, testInfo) => {
    const { review } = app.db.r1;
    app.db.r1.review = { ...review, assessment: null, phone_screening: null, round: { ...review.round, recommendation: null, overall: null, scores_withheld: true } };
    await app.goto(ADDRESS);
    await expect(page.getByText('Decision use is paused — open appeal')).toBeVisible();
    await expect(page.getByRole('tabpanel', { name: 'Overview' })).toContainText('Scorecards are suppressed while an appeal is under review.');
    await expect(page.locator('[data-verdict-mark]')).toHaveCount(0);
    await look(page, 'state-appeal', testInfo.project.name);
    await auditA11y(page, testInfo, 'r1-review-appeal', { strict: true });
  });

  test('consent withdrawn disables Recording, with the reason', async ({ app, page }, testInfo) => {
    const { review } = app.db.r1;
    app.db.r1.review = {
      ...review,
      attempts: [{ ...review.attempts[0], consent_withdrawn: true, transcript_hidden: true, turns: [], recording: { state: 'deleted', reason: 'consent_withdrawn' } }],
      // The API drops the rationales and the quotes with the transcript.
      assessment: { ...review.assessment!, metric_results: review.assessment!.metric_results.map((metric) => ({ ...metric, evidence: [], rationale: null })) },
    };
    await app.goto(`${ADDRESS}?tab=recording`);
    await expect(page.getByRole('tab', { name: 'Recording' })).toBeDisabled();
    await expect(page.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('This recording was deleted because consent was withdrawn.')).toBeVisible();
    await expect(page.getByText('The transcript is hidden.')).toBeVisible();
    await expect(page.getByText('Detail hidden with the transcript.').first()).toBeVisible();
    await look(page, 'state-consent-withdrawn', testInfo.project.name);
    await auditA11y(page, testInfo, 'r1-review-consent-withdrawn', { strict: true });
  });

  test('a round whose consent was withdrawn mid-interview says it ended, and never that a score is coming', async ({ app, page }) => {
    const { review } = app.db.r1;
    app.db.r1.review = {
      ...review,
      assessment: null,
      round: { ...review.round, recommendation: null, overall: null },
      attempts: [{ ...review.attempts[0], session_status: 'failed', outcome: 'candidate_left', consent_withdrawn: true, transcript_hidden: true, turns: [], recording: { state: 'deleted', reason: 'consent_withdrawn' } }],
    };
    await app.goto(ADDRESS);
    await expect(page.getByRole('tabpanel', { name: 'Overview' })).toContainText('This round ended without a scored interview.');
    await expect(page.getByText('Scoring in progress')).toHaveCount(0);
  });

  test('a staff dry run is marked', async ({ app, page }) => {
    app.db.r1.review = { ...app.db.r1.review, round: { ...app.db.r1.review.round, is_staff_dry_run: true } };
    await app.goto(ADDRESS);
    await expect(page.getByRole('note')).toHaveText('Not used for any decision');
    await expect(page.getByRole('list', { name: 'About this interview' })).toContainText('Staff dry run');
  });

  test('a pending rejection can be cancelled, after a confirmation', async ({ app, page }, testInfo) => {
    const { review } = app.db.r1;
    app.db.r1.review = { ...review, round: { ...review.round, recommendation: 'reject', status_write: 'pending_reject', pending_reject_until: review.round.expires_at } };
    await app.goto(ADDRESS);
    await page.getByRole('button', { name: 'Cancel rejection' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Cancel this pending rejection?');
    await auditA11y(page, testInfo, 'r1-review-cancel-rejection', { strict: true });
    await dialog.getByRole('button', { name: 'Cancel the rejection' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('list', { name: 'About this interview' })).not.toContainText('Reject pending');
    await expect(page.getByRole('list', { name: 'About this interview' })).toContainText('R1 status: Reject cancelled by HR');
    expect(app.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/cancel-pending-reject'))).toHaveLength(1);
  });

  test('no recording: the sentence, no player, and the transcript still reads', async ({ app, page }, testInfo) => {
    const { review } = app.db.r1;
    app.db.r1.review = { ...review, attempts: [{ ...review.attempts[0], recording: { state: 'none' } }] };
    await app.goto(`${ADDRESS}?tab=recording`);
    await expect(page.getByText('No recording was made for this attempt.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Play', exact: true })).toHaveCount(0);
    await expect(page.getByText('Hello Naveen, I am Dex')).toBeVisible();
    await look(page, 'state-no-recording', testInfo.project.name);
    await auditA11y(page, testInfo, 'r1-review-no-recording', { strict: true });
  });

  test('an audio-only attempt says so, and bands the strip', async ({ app, page }) => {
    await app.goto(`${ADDRESS}?tab=recording&attempt=2`);
    const panel = page.getByRole('tabpanel', { name: 'Recording' });
    await expect(panel.getByText('The camera was not available, so this is an audio-only recording.')).toBeVisible();
    await expect(page.locator('[data-band]')).toContainText('Audio only');
  });

  test('a viewer reads the transcript, and is offered nothing to write', async ({ app, page }) => {
    app.db.me.role = 'viewer';
    const { review } = app.db.r1;
    app.db.r1.review = { ...review, round: { ...review.round, recommendation: 'reject', status_write: 'pending_reject', pending_reject_until: review.round.expires_at } };
    await app.goto(`${ADDRESS}?tab=recording`);
    await expect(page.getByText('Hello Naveen, I am Dex')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Cancel rejection' })).toHaveCount(0);
  });
});

test.describe('the space bar (owner, 2026-12-08)', () => {
  /** Recording playing from its start: the fixture's file is 130 s of silence. */
  async function playing(app: AppHarness, page: Page): Promise<Locator> {
    await app.goto(`${ADDRESS}?tab=recording`);
    await page.getByRole('button', { name: 'Play', exact: true }).click();
    const video = page.locator('video');
    await expect(video).toHaveCount(1);
    await expect.poll(() => video.evaluate((el: HTMLVideoElement) => !el.paused)).toBe(true);
    return video;
  }

  test('after a mouse click on Forward 15 seconds, Space pauses and does not skip again', async ({ app, page }) => {
    const video = await playing(app, page);
    await page.getByRole('button', { name: 'Forward 15 seconds' }).click();
    await expect.poll(() => position(video)).toBeGreaterThanOrEqual(14);
    expect(await video.evaluate((el: HTMLVideoElement) => el.paused), 'the file ran out, so this proves nothing').toBe(false);
    const before = await position(video);
    await page.keyboard.press('Space');
    await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.paused)).toBe(true);
    expect(await position(video), 'Space pressed Forward 15 seconds again').toBeLessThan(before + 5);
  });

  test('a button a keyboard user has reached with Tab keeps Space: it presses the button and does not toggle', async ({ app, page }) => {
    const video = await playing(app, page);
    // From Play, Tab walks to Back 15 seconds by the keyboard.
    await page.locator('[data-tape-toggle]').focus();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Back 15 seconds' })).toBeFocused();
    await page.keyboard.press('Space');
    await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.paused)).toBe(false);
  });

  test('Space types a space in the transcript search and in a note, and toggles nothing', async ({ app, page }) => {
    const video = await playing(app, page);
    const search = page.getByRole('searchbox', { name: 'Search the transcript' });
    await search.click();
    await page.keyboard.type('a b');
    await expect(search).toHaveValue('a b');
    expect(await video.evaluate((el: HTMLVideoElement) => el.paused)).toBe(false);
    await page.getByRole('tab', { name: 'Notes' }).click();
    await page.getByRole('button', { name: /^Add note/ }).click();
    const note = page.getByRole('textbox', { name: /^Note/ });
    await note.click();
    await page.keyboard.type('c d');
    await expect(note).toHaveValue('c d');
    expect(await video.evaluate((el: HTMLVideoElement) => el.paused)).toBe(false);
  });
});
