/**
 * The Meet glow tile in a real Chromium, with no GPU (the Recall bot's `web_4_core` has none) at
 * the 1280x720 output-media size. The room is the scripted stand-in, but the SOUND is real: the
 * interviewer's voice and the meeting audio are real MediaStreamTracks made in the page from
 * oscillators, so the tile's Web Audio meters measure genuine audio, and the state word and the
 * caption are checked against when the sound starts and stops.
 *
 * It walks joining -> speaking with a caption -> listening -> thinking -> the role-play -> the end,
 * and a technical stop, saving a 1280x720 screenshot of each to `GLOW_SHOTS_DIR` (default: the
 * e2e artifacts folder), and reports the frame cost the tile measures itself (`data-frame-ms`) and
 * the page's main-thread time (CDP Performance metrics), plain and under 4x CPU throttling.
 *
 *   npx playwright test --config e2e/playwright.config.ts e2e/r1-meet-glow.e2e.ts --project desktop
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { ARTIFACTS_DIR } from './fixtures/axe';
import { expect, test, type R1Harness } from './fixtures/candidate-harness';
import { bodiesOf, expectTileReportsClosed, MEET_TICKET_HASH, openBridge } from './fixtures/candidate-flows';
import { MOCK_API_ORIGIN } from './fixtures/env';

const SHOTS = process.env.GLOW_SHOTS_DIR ?? path.join(ARTIFACTS_DIR, 'r1-meet-glow');

test.use({
  viewport: { width: 1280, height: 720 },
  deviceScaleFactor: 1,
  // The tile's own motion is what is being checked: do not collapse it.
  reducedMotion: 'no-preference',
  launchOptions: {
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--disable-gpu',
      '--autoplay-policy=no-user-gesture-required',
    ],
  },
});

declare global {
  interface Window {
    __glow?: {
      /** The meeting audio's loudness (0 = silent), on the track the page captured. */
      meeting: GainNode | null;
      /** Her voice's loudness, on the track the page plays. */
      voice: GainNode | null;
      makeVoice: () => MediaStreamTrack;
      /** Every change of the tile's data-mode, with its performance.now(). */
      modes: Array<{ mode: string; at: number }>;
    };
  }
}

/**
 * Real audio from oscillators: getUserMedia's audio answer is a controllable "meeting", and the
 * interviewer's voice is a 4 Hz amplitude-modulated tone (syllables with gaps). Nothing here is
 * connected to the speakers.
 */
async function installSound(page: Page): Promise<void> {
  await page.addInitScript(() => {
    if (!navigator.mediaDevices) return;
    const tone = (frequency: number, syllables: boolean) => {
      const context = new AudioContext();
      const oscillator = context.createOscillator();
      oscillator.frequency.value = frequency;
      const gain = context.createGain();
      gain.gain.value = 0;
      const out = context.createMediaStreamDestination();
      if (syllables) {
        // Syllables: a 4 Hz envelope that dips to near silence between them.
        const envelope = context.createGain();
        envelope.gain.value = 0.5;
        const lfo = context.createOscillator();
        lfo.frequency.value = 4;
        const depth = context.createGain();
        depth.gain.value = 0.5;
        lfo.connect(depth).connect(envelope.gain);
        lfo.start();
        oscillator.connect(envelope).connect(gain).connect(out);
      } else {
        oscillator.connect(gain).connect(out);
      }
      oscillator.start();
      return { gain, track: out.stream.getAudioTracks()[0] };
    };
    const glow = {
      meeting: null as GainNode | null,
      voice: null as GainNode | null,
      modes: [] as Array<{ mode: string; at: number }>,
      makeVoice() {
        const made = tone(220, true);
        glow.voice = made.gain;
        return made.track;
      },
    };
    window.__glow = glow;
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      if (constraints && constraints.audio && !constraints.video) {
        const made = tone(170, false);
        glow.meeting = made.gain;
        return new MediaStream([made.track]);
      }
      return original(constraints);
    };
    // Record every mode change with its time, for the attack and release measurements.
    new MutationObserver(() => {
      const tile = document.querySelector('section[data-tile="glow"]');
      const mode = tile?.getAttribute('data-mode') ?? '';
      const last = glow.modes[glow.modes.length - 1];
      if (mode && (!last || last.mode !== mode)) glow.modes.push({ mode, at: performance.now() });
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ['data-mode'] });
  });
}

const tile = (page: Page) => page.locator('section[data-tile="glow"]');
const word = (page: Page) => tile(page).locator('.r1-glow__word');
const captionText = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('.r1-glow__line:not(.is-out) .r1-glow__w:not(.is-gone)')]
      .map((span) => span.textContent)
      .join(' '),
  );

async function setVoice(page: Page, on: boolean): Promise<number> {
  return page.evaluate((value) => {
    window.__glow!.voice!.gain.value = value ? 1 : 0;
    return performance.now();
  }, on);
}
async function setMeeting(page: Page, on: boolean): Promise<void> {
  await page.evaluate((value) => {
    window.__glow!.meeting!.gain.value = value ? 0.6 : 0;
  }, on);
}

/** Her turn, captioned word by word as the synchronised transcription would deliver it. */
async function say(r1: R1Harness, id: string, line: string, perWordMs = 280): Promise<void> {
  const words = line.split(' ');
  for (let n = 1; n <= words.length; n += 1) {
    await r1.mock.caption(id, words.slice(0, n).join(' '), n === words.length);
    await r1.page.waitForTimeout(perWordMs);
  }
}

async function shot(page: Page, name: string): Promise<void> {
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), clip: { x: 0, y: 0, width: 1280, height: 720 } });
}

/** Main-thread time per second of wall clock over `ms`, from the CDP Performance domain. */
async function mainThread(page: Page, ms: number): Promise<{ taskMsPerSec: number; scriptMsPerSec: number; frameMs: number; orbMs: number; fxMs: number; intervalMs: number; quality: string }> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const read = async () => {
    const { metrics } = await cdp.send('Performance.getMetrics');
    const get = (name: string) => metrics.find((metric) => metric.name === name)?.value ?? 0;
    return { task: get('TaskDuration'), script: get('ScriptDuration'), at: get('Timestamp') };
  };
  const before = await read();
  await page.waitForTimeout(ms);
  const after = await read();
  const seconds = after.at - before.at;
  const frameMs = Number(await tile(page).getAttribute('data-frame-ms'));
  const orbMs = Number(await tile(page).getAttribute('data-orb-ms'));
  const fxMs = Number(await tile(page).getAttribute('data-fx-ms'));
  const intervalMs = Number(await tile(page).getAttribute('data-frame-interval-ms'));
  const quality = (await tile(page).getAttribute('data-quality')) ?? '';
  await cdp.detach();
  return {
    taskMsPerSec: ((after.task - before.task) * 1000) / seconds,
    scriptMsPerSec: ((after.script - before.script) * 1000) / seconds,
    frameMs,
    orbMs,
    fxMs,
    intervalMs,
    quality,
  };
}

test.describe('the Meet glow tile in a real browser (no GPU, 1280x720)', () => {

  test('walks the interview: every state only while it is really happening', async ({ r1 }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'one 1280x720 run is the check');
    test.setTimeout(180_000);
    const { page } = r1;
    const requests: string[] = [];
    page.on('request', (request) => requests.push(request.url()));
    page.on('console', (message) => {
      if (/wasm|rive/i.test(message.text())) console.log(`[glow] console ${message.type()}: ${message.text().slice(0, 300)}`);
    });
    const wasmFetched: string[] = [];
    page.on('response', (response) => {
      if ((response.headers()['content-type'] ?? '').includes('application/wasm')) wasmFetched.push(new URL(response.url()).pathname);
      if (/\.(wasm|riv|woff2)(\?|$)/.test(response.url())) {
        console.log(`[glow] asset ${response.status()} ${response.headers()['content-type'] ?? ''} ${new URL(response.url()).pathname}`);
      }
    });
    await installSound(page);

    // Joining: the interviewer is still being prepared (one 202, the runner waits 3 s).
    r1.state.meetPreparing = 1;
    await openBridge(r1);
    await expect(tile(page)).toHaveAttribute('data-state', 'connecting');
    await expect(tile(page)).toHaveAttribute('data-quality', '0', { timeout: 15_000 });
    await expect(word(page)).toHaveClass(/is-empty/);
    await page.waitForTimeout(1200);
    await shot(page, '01-joining');
    await expect(tile(page)).toHaveAttribute('data-state', 'live', { timeout: 15_000 });
    await expect(tile(page)).toHaveAttribute('data-mode', 'idle');

    // The interviewer joins and her voice track is subscribed (silent for now).
    await r1.mock.joinAgent({ phase: 'opening', 'lk.agent.state': 'listening' });
    await page.evaluate(() => window.__r1Mock!.subscribeAgentAudio(window.__glow!.makeVoice()));
    await expect(tile(page)).toHaveAttribute('data-mode', 'listening');
    await expect(word(page)).toHaveText('Listening');

    // The attribute says "speaking" but nothing is audible: no Speaking, no word.
    await r1.mock.setAgentAttributes({ 'lk.agent.state': 'speaking' });
    await page.waitForTimeout(600);
    await expect(tile(page)).toHaveAttribute('data-mode', 'idle');
    await expect(word(page)).toHaveClass(/is-empty/);

    // Her voice starts: Speaking within ~120 ms, and the caption follows the transcription.
    const voiceOn = await setVoice(page, true);
    await expect(tile(page)).toHaveAttribute('data-mode', 'speaking');
    await expect(word(page)).toHaveText('Speaking');
    const line = "Hi, I'm Lexy, an AI interviewer. Thanks for joining today.";
    await say(r1, 'SG_open', line);
    await shot(page, '02-speaking');
    const captioned = await captionText(page);
    expect(line.endsWith(captioned)).toBe(true);
    expect(captioned.length).toBeGreaterThan(0);
    // The voice stops: the mode leaves Speaking within ~0.5 s, the caption within ~1 s.
    const voiceOff = await setVoice(page, false);
    await r1.mock.setAgentAttributes({ 'lk.agent.state': 'listening' });
    await expect(tile(page)).toHaveAttribute('data-mode', 'listening');
    await page.waitForTimeout(1200);
    expect(await captionText(page)).toBe('');
    const modes = await page.evaluate(() => window.__glow!.modes);
    const speakingAt = modes.find((entry) => entry.mode === 'speaking' && entry.at >= voiceOn)!.at;
    const endedAt = modes.find((entry) => entry.at > voiceOff && entry.mode !== 'speaking')!.at;
    const attackMs = speakingAt - voiceOn;
    const releaseMs = endedAt - voiceOff;
    test.info().annotations.push({ type: 'attack_ms', description: attackMs.toFixed(0) });
    test.info().annotations.push({ type: 'release_ms', description: releaseMs.toFixed(0) });
    console.log(`[glow] attack ${attackMs.toFixed(0)} ms, release ${releaseMs.toFixed(0)} ms`);
    expect(attackMs).toBeLessThan(200);
    expect(releaseMs).toBeLessThan(600);

    // Listening: the candidate talks (real meeting audio), the ripple moves.
    await r1.mock.setAgentAttributes({ phase: 'icebreaker' });
    await setMeeting(page, true);
    await page.waitForTimeout(700);
    await expect(word(page)).toHaveText('Listening');
    await shot(page, '03-listening');
    await setMeeting(page, false);

    // Thinking: only the attribute, while she is silent.
    await r1.mock.setAgentAttributes({ 'lk.agent.state': 'thinking' });
    await expect(word(page)).toHaveText('Thinking');
    await page.waitForTimeout(900);
    await shot(page, '04-thinking');

    // A barge-in: she speaks, the candidate cuts in, her voice stops: the caption goes at once.
    await r1.mock.setAgentAttributes({ 'lk.agent.state': 'speaking' });
    await setVoice(page, true);
    await say(r1, 'SG_q', "That's helpful, thank you. What drew you", 200);
    expect(await captionText(page)).not.toBe('');
    await setVoice(page, false);
    await setMeeting(page, true);
    await r1.mock.setAgentAttributes({ 'lk.agent.state': 'listening' });
    await page.waitForTimeout(500);
    expect(await captionText(page)).toBe('');
    await setMeeting(page, false);
    // Late segments of the interrupted turn never come back.
    await r1.mock.caption('SG_q', "That's helpful, thank you. What drew you to sales?", true);
    await page.waitForTimeout(300);
    expect(await captionText(page)).toBe('');

    // The role-play briefing, spoken.
    await r1.mock.setAgentAttributes({ phase: 'transition', leadname: 'Neha', rpleft: '720', 'lk.agent.state': 'speaking' });
    await setVoice(page, true);
    await say(r1, 'SG_brief', "Next is a short role-play. I'll play Neha, a learner who asked about the Data Science course.");
    await shot(page, '05-briefing');
    await setVoice(page, false);

    // The role-play: she speaks as the learner, the clock runs.
    await r1.mock.setAgentAttributes({ phase: 'roleplay', 'lk.agent.state': 'speaking' });
    await setVoice(page, true);
    await say(r1, 'SG_rp', "Hi, yes, I filled in the form. Honestly, I'm a bit worried about the cost.");
    await shot(page, '06-roleplay');

    // Frame cost while she speaks during the role-play (the heaviest picture).
    const plain = await mainThread(page, 8000);
    test.info().annotations.push({ type: 'frame_cost', description: JSON.stringify(plain) });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    const throttled = await mainThread(page, 8000);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    await cdp.detach();
    test.info().annotations.push({ type: 'frame_cost_4x', description: JSON.stringify(throttled) });
    console.log(`[glow] frame cost plain ${JSON.stringify(plain)}`);
    console.log(`[glow] frame cost 4x CPU ${JSON.stringify(throttled)}`);
    await setVoice(page, false);

    // The end: closing words, then ended. The glow stays on; no word, no speech animation.
    await r1.mock.setAgentAttributes({ phase: 'closing', 'lk.agent.state': 'speaking' });
    await setVoice(page, true);
    await say(r1, 'SG_end', "That's everything from me. Thank you for your time today.");
    await setVoice(page, false);
    await r1.mock.setPhase('ended');
    await expect(tile(page)).toHaveAttribute('data-state', 'ended');
    await expect(tile(page)).toHaveAttribute('data-reason', 'agent_ended');
    await page.waitForTimeout(1500);
    await expect(tile(page)).toHaveAttribute('data-mode', 'off');
    await expect(word(page)).toHaveClass(/is-empty/);
    expect(await captionText(page)).toBe('');
    await shot(page, '07-ended');

    // Everything came from our own origin: the WASM, the .riv and the font included.
    const origin = new URL(page.url()).origin;
    // (The fake API origin answers the ticket exchange: it is the server, not a third party.)
    const foreign = requests.filter(
      (url) => !url.startsWith(origin) && !url.startsWith(MOCK_API_ORIGIN) && !url.startsWith('data:') && !url.startsWith('blob:'),
    );
    expect(foreign).toEqual([]);
    for (const asset of [/rive\.wasm/, /ai-glow\.riv/, /figtree-latin-wght-normal\.woff2/]) {
      expect(requests.some((url) => asset.test(url)), String(asset)).toBe(true);
    }
    // Vite's dev server answers each `?url` import with a small JS module; the WASM itself is the
    // `application/wasm` response, and only the primary build is ever fetched.
    expect(wasmFetched).toEqual(['/node_modules/@rive-app/canvas-lite/rive.wasm']);
    // The tile health report (owner 2026-12-04): to our own API only, closed words and numbers,
    // the first about 15 s after live and the last when the interview ended.
    const reports = bodiesOf(r1, '/api/r1/meet/tile-report');
    console.log(`[glow] tile reports ${JSON.stringify(reports.map((report) => ({ ...report, ticket: undefined })))}`);
    expect(reports.length).toBeGreaterThanOrEqual(2);
    expect(reports[0]).toMatchObject({ tile: 'glow', fallback: null, stage: 'live', seq: 1, viewport_w: 1280, viewport_h: 720 });
    expect(reports[reports.length - 1]).toMatchObject({ tile: 'glow', stage: 'ended' });
    expectTileReportsClosed(r1);
    r1.expectHealthy();
  });

  test('a technical stop shows the problem look, and the classic marker draws the classic tile', async ({ r1 }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'one 1280x720 run is the check');
    const { page } = r1;
    await installSound(page);
    await openBridge(r1);
    await expect(tile(page)).toHaveAttribute('data-quality', '0', { timeout: 15_000 });
    await r1.mock.joinAgent({ phase: 'icebreaker', 'lk.agent.state': 'listening' });
    await r1.mock.setPhase('aborted');
    await r1.mock.setPhase('ended');
    await expect(tile(page)).toHaveAttribute('data-reason', 'aborted');
    await expect(tile(page)).toHaveAttribute('data-look', 'problem');
    await page.waitForTimeout(1200);
    await shot(page, '08-problem');

    await page.goto('about:blank');
    r1.state.meetClaimed = false;
    await openBridge(r1, `${MEET_TICKET_HASH}&tile=classic`);
    await expect(page.locator('section.r1-meet-tile')).toBeVisible();
    await expect(page.locator('[data-tile="glow"]')).toHaveCount(0);
    await shot(page, '09-classic-marker');
    r1.expectHealthy();
  });
});
