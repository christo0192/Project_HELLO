/**
 * Transcript click-to-seek on the Review tab (M014).
 *
 * The recruiter presses a turn's timecode; the recording loads on demand and
 * the audio element's playhead moves to that turn. A turn on a call whose
 * recording FAILED shows its time and the reason instead of "no timing data"
 * and never seeks another call's file.
 *
 * A seek leaves keyboard focus where it was, and a file that runs out hands Play to the next call. Both
 * are real-browser facts: jsdom cannot focus an <audio>, and only a browser orders the events of an end.
 *
 * An earlier screening whose call rows are gone seeks like the latest one (owner, 2026-12-04): its turns
 * are placed from the first turn, every time says "≈", and Play starts where the bar stands. The bar can
 * be dragged, clicked and stepped from the keyboard.
 */
import { expect, test } from './fixtures/harness';
import { pickSession } from './fixtures/flows';
import { auditA11y } from './fixtures/axe';
import {
  SEEK_CANDIDATE_ID,
  SEEK_LEG1_LATER_TURN_SEC,
  SEEK_LEG1_TURN_SEC,
  SEEK_LEGLESS_LATER_TURN_SEC,
  SEEK_LEGLESS_QUOTE_TURN_SEC,
} from './fixtures/data';

/** The two seek sessions share a start, so the picker tells them apart by what was recorded. */
const NORMAL_SESSION = /Recorded 2m 0s/;
const FAILED_SESSION = /Recorded 1m 30s/;

async function openReview(app: import('./fixtures/harness').AppHarness, session: RegExp) {
  await app.goto(`/candidates/${SEEK_CANDIDATE_ID}`);
  await app.page.getByRole('tab', { name: 'Phone screening' }).click();
  const panel = app.page.getByRole('tabpanel', { name: 'Phone screening' });
  await pickSession(panel, session);
  await expect(panel.getByRole('list', { name: 'Calls in this session' }).getByRole('listitem')).toHaveCount(2);
  return panel;
}

test.describe('transcript click-to-seek', () => {
  test('a timed turn loads its call recording and moves the playhead to the turn', async ({ app, page }) => {
    const panel = await openReview(app, NORMAL_SESSION);
    const first = panel.getByRole('group', { name: 'Call 1 of 2 · first call' });
    // Exact (stamped) leg: no estimate marker on its turns.
    const later = first.getByRole('button', { name: /Turn 2:/ });
    await expect(later).toContainText('0:40');
    await expect(later).not.toContainText('≈');

    await later.click();
    const audio = page.locator('audio[aria-label="Call 1 of 2 recording player"]');
    await expect(audio).toHaveCount(1);
    await expect
      .poll(() => audio.evaluate((el: HTMLAudioElement) => el.currentTime), { timeout: 10_000 })
      .toBeGreaterThanOrEqual(SEEK_LEG1_LATER_TURN_SEC - 1);
    const t = await audio.evaluate((el: HTMLAudioElement) => el.currentTime);
    expect(t).toBeLessThan(SEEK_LEG1_LATER_TURN_SEC + 15);
    // Focusing the audio would scroll the pane away from the moment.
    await expect(later).toBeFocused();

    // An earlier turn seeks backwards in the same, already loaded, file.
    await first.getByRole('button', { name: /Turn 1:/ }).click();
    await expect
      .poll(() => audio.evaluate((el: HTMLAudioElement) => el.currentTime), { timeout: 10_000 })
      .toBeLessThan(SEEK_LEG1_TURN_SEC + 15);

    // The legacy reconnect's times are estimates and say so. The clock runs on across the drop.
    const second = panel.getByRole('group', { name: 'Call 2 of 2 · reconnect' });
    await expect(second.getByRole('button', { name: /Turn 3:/ })).toContainText('≈02:13');
    app.expectHealthy();
  });

  test('when a call runs out, Play moves on to the next call and plays it', async ({ app, page }) => {
    const panel = await openReview(app, NORMAL_SESSION);
    await panel.getByRole('group', { name: 'Call 1 of 2 · first call' }).getByRole('button', { name: /Turn 2:/ }).click();
    const callOne = page.locator('audio[aria-label="Call 1 of 2 recording player"]');
    await expect(callOne).toHaveCount(1);
    await expect.poll(() => callOne.evaluate((el: HTMLAudioElement) => el.duration), { timeout: 10_000 }).toBeGreaterThan(1);

    await callOne.evaluate((el: HTMLAudioElement) => {
      el.currentTime = el.duration - 0.2;
      return el.play();
    });
    await expect.poll(() => callOne.evaluate((el: HTMLAudioElement) => el.ended), { timeout: 10_000 }).toBe(true);

    const play = panel.getByRole('button', { name: 'Play', exact: true });
    await expect(panel.locator('[data-tape-clock]')).toHaveText(/^02:10/);
    await play.click();
    const callTwo = page.locator('audio[aria-label="Call 2 of 2 recording player"]');
    await expect(callTwo).toHaveCount(1);
    await expect.poll(() => callTwo.evaluate((el: HTMLAudioElement) => el.paused), { timeout: 10_000 }).toBe(false);
    expect(await callTwo.evaluate((el: HTMLAudioElement) => el.currentTime)).toBeLessThan(5);
    app.expectHealthy();
  });

  test('turns on a call whose recording failed show their time and the reason, not "no timing data"', async ({ app, page }) => {
    const panel = await openReview(app, FAILED_SESSION);
    const first = panel.getByRole('group', { name: 'Call 1 of 2 · first call' });
    await expect(first.getByText(/Recording failed for this call, so its turns cannot start playback\./)).toBeVisible();
    await expect(first.getByText('0:02')).toBeVisible();
    await expect(first.getByText('1:05')).toBeVisible();
    await expect(first.getByRole('button')).toHaveCount(0);
    await expect(page.getByText(/no timing data/i)).toHaveCount(0);
    // Nothing was minted: a failed call has no file, and leg 2's file is not used.
    expect(app.calls.filter((c) => /\/api\/recordings\//.test(c.url))).toEqual([]);
    app.expectHealthy();
  });

  test('an earlier screening with no call rows seeks like the latest', async ({ app, page }, testInfo) => {
    await app.goto(`/candidates/${SEEK_CANDIDATE_ID}`);
    await page.getByRole('tab', { name: 'Phone screening' }).click();
    const panel = page.getByRole('tabpanel', { name: 'Phone screening' });
    // The one session with no recorded roll-up: its call rows are gone.
    await panel.getByRole('button', { name: /^Screening/ }).click();
    await panel.getByRole('option').filter({ hasNotText: /Recorded/ }).click();
    const tape = panel.getByRole('region', { name: 'Call recording and strip' });
    const mints = () => app.calls.filter((c) => /\/api\/recordings\//.test(c.url)).length;

    // Review opens cued on the weakest quote, nothing minted, and the clock names that moment as an estimate.
    const play = tape.getByRole('button', { name: 'Play', exact: true });
    const clock = tape.locator('[data-tape-clock]');
    await expect(clock).toHaveText(/^≈01:28/);
    await expect(panel.getByText('Times in this call (≈) are estimated from its first turn, so playback can start a moment early or late.')).toBeVisible();
    expect(mints()).toBe(0);

    // Every timed turn is a button with its estimate, underlined under the pointer.
    const later = panel.getByRole('button', { name: /^Turn 4:/ });
    await expect(later).toContainText('≈00:52');
    await later.hover();
    await expect.poll(() => later.evaluate((el) => getComputedStyle(el).textDecorationLine)).toContain('underline');

    // Play starts at the cued moment, never at the start of the file.
    await play.click();
    const audio = page.locator('#sync-workspace-audio');
    await expect(audio).toHaveCount(1);
    await expect
      .poll(() => audio.evaluate((el: HTMLAudioElement) => el.currentTime), { timeout: 10_000 })
      .toBeGreaterThanOrEqual(SEEK_LEGLESS_QUOTE_TURN_SEC - 1);
    expect(await audio.evaluate((el: HTMLAudioElement) => el.currentTime)).toBeLessThan(SEEK_LEGLESS_QUOTE_TURN_SEC + 15);
    await tape.getByRole('button', { name: 'Pause' }).click();

    // A timecode plays its turn.
    await later.click();
    await expect
      .poll(() => audio.evaluate((el: HTMLAudioElement) => el.currentTime), { timeout: 10_000 })
      .toBeLessThan(SEEK_LEGLESS_LATER_TURN_SEC + 15);
    expect(await audio.evaluate((el: HTMLAudioElement) => el.currentTime)).toBeGreaterThanOrEqual(SEEK_LEGLESS_LATER_TURN_SEC - 1);
    await tape.getByRole('button', { name: 'Pause' }).click();
    await expect(play).toBeVisible();

    // Dragging the bar moves the position and plays from there (owner, 2026-12-08): a strip position is the
    // file's own, no "≈".
    const slider = tape.getByRole('slider', { name: 'Position in the recording' });
    const box = (await slider.boundingBox())!;
    const mintsBefore = mints();
    await page.mouse.move(box.x + box.width * 0.1, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.35, box.y + box.height / 2, { steps: 4 });
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height / 2, { steps: 4 });
    await page.mouse.up();
    await expect(clock).toHaveText(/^\d\d:\d\d/);
    const landed = Number(await slider.getAttribute('aria-valuenow'));
    expect(landed).toBeGreaterThan(50);
    expect(landed).toBeLessThan(85);
    expect(mints()).toBeGreaterThanOrEqual(mintsBefore);

    // It plays where the bar was left.
    await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.paused), { timeout: 10_000 }).toBe(false);
    const heard = await audio.evaluate((el: HTMLAudioElement) => el.currentTime);
    expect(heard).toBeGreaterThanOrEqual(landed - 1);
    expect(heard).toBeLessThan(landed + 15);
    await tape.getByRole('button', { name: 'Pause' }).click();

    // The keyboard: Home, End and a step, each said as a sentence.
    await slider.focus();
    await page.keyboard.press('Home');
    await expect(slider).toHaveAttribute('aria-valuenow', '0');
    await expect(slider).toHaveAttribute('aria-valuetext', /^0 seconds of about 1 minute 5\d seconds$/);
    await page.keyboard.press('ArrowRight');
    // A key is a press on the bar, so it plays from there and the position moves on from 5 s.
    await expect(slider).toHaveAttribute('aria-valuenow', /^[5-9]$/);
    await page.keyboard.press('End');
    await expect(slider).toHaveAttribute('aria-valuetext', /^1 minute 5\d seconds of about 1 minute 5\d seconds$/);

    await auditA11y(page, testInfo, 'review-legless-seek', { strict: true });
    app.expectHealthy();
  });
});
