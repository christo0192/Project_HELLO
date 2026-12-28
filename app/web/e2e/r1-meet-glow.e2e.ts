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
 * The governor (glow-governor.ts, owner 2026-12-07) is checked with real CPU throttling: a starved
 * start (the first ~15 s of the live interview, throttled) changes nothing before the page has
 * settled; throttling after it steps quality down; healthy again, it climbs back; and the health
 * reports carry what it did (`governor`).
 *
 * The audio numbers (owner 2026-12-07): every report from live on carries `audio`, read from the
 * interviewer's receiver statistics (synthetic in the mock, with known answers: about 1 % lost,
 * 0.5 % concealed, 4 ms jitter, a 60 ms jitter buffer, 0.1 % of playout synthesized), and the
 * reading adds no request to anywhere.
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
    // The audio numbers: every report from live on carries them, read from her receiver.
    for (const report of reports) expect(report, 'every live report carries the audio section').toHaveProperty('audio');
    const audio = (reports[reports.length - 1] as { audio: Record<string, number | null> }).audio;
    console.log(`[glow] audio ${JSON.stringify(audio)}`);
    test.info().annotations.push({ type: 'audio', description: JSON.stringify(audio) });
    expect(await page.evaluate(() => window.__r1Mock!.audioStatsReads)).toBeGreaterThan(5);
    expect(audio.samples).toBeGreaterThan(5);
    expect(audio.packets_received).toBeGreaterThan(100);
    expect(audio.packets_lost).toBeGreaterThan(0);
    expect(audio.loss_x100).toBeGreaterThanOrEqual(90);
    expect(audio.loss_x100).toBeLessThanOrEqual(100);
    expect(audio.conceal_x100).toBeGreaterThanOrEqual(45);
    expect(audio.conceal_x100).toBeLessThanOrEqual(55);
    expect(audio.conceal_events).toBeGreaterThan(0);
    expect(audio).toMatchObject({ jitter_ms: 4, jitter_ms_max: 4, jb_ms: 60, playout_synth_x100: 10 });
    expect(audio.worst_x100).toBeGreaterThanOrEqual(40);
    expect(audio.worst_x100).toBeLessThanOrEqual(60);
    expect(audio.worst_at_live_s).not.toBeNull();
    expect(audio.playout_synth_events).not.toBeNull();
    // Chromium reports long tasks (the 4x CPU throttle above makes some).
    expect(audio.long_tasks).not.toBeNull();
    expect(audio.long_task_ms).not.toBeNull();
    expectTileReportsClosed(r1);
    r1.expectHealthy();
  });

  test('the governor ignores a starved start, steps down when starved after settling, and climbs back', async ({ r1 }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'one 1280x720 run is the check');
    test.setTimeout(300_000);
    const { page } = r1;
    const requests: string[] = [];
    page.on('request', (request) => requests.push(request.url()));
    await installSound(page);
    const attr = async (name: string) => tile(page).getAttribute(name);
    const num = async (name: string) => {
      const value = await attr(name);
      return value === null ? null : Number(value);
    };
    /** Everything the governor publishes, read in one go. */
    const read = () =>
      tile(page).evaluate((el: HTMLElement) => {
        const d = el.dataset;
        const n = (value: string | undefined) => (value === undefined ? null : Number(value));
        return {
          quality: d.quality ?? null,
          drops: d.govDrops ?? null,
          climbs: d.govClimbs ?? null,
          lastDrop: d.govLastDrop ?? null,
          ceiling: d.govCeiling ?? null,
          firstDropLiveS: n(d.govFirstDropLiveS),
          frameMs: n(d.frameMs),
          intervalMs: n(d.frameIntervalMs),
          costs: [n(d.govL0Ms), n(d.govL1Ms), n(d.govL2Ms), n(d.govL3Ms)],
          l4Ms: n(d.govL4Ms),
          seconds: [n(d.govL0S), n(d.govL1S), n(d.govL2S), n(d.govL3S), n(d.govL4S)],
        };
      });
    const cdp = await page.context().newCDPSession(page);
    const throttle = (rate: number) => cdp.send('Emulation.setCPUThrottlingRate', { rate });
    /**
     * The slowdown under which a full-quality frame is well over the 25 ms budget. Sixfold is enough on
     * most machines (42 to 47 ms a frame) but not on a fast one (22.6 ms, main's run 52034258926), so it
     * is raised below from the frame cost the tile itself reports, never lowered.
     */
    let starvedRate = 6;
    const STARVED_FRAME_MS = 40;

    await openBridge(r1);
    // The engine is ready (it loads unthrottled: the 12 s load timeout is the fallback's business),
    // then the start is starved: joining, her first audio and the first ~15 s of the interview.
    await expect(tile(page)).toHaveAttribute('data-quality', '0', { timeout: 15_000 });
    await throttle(starvedRate);
    await expect(tile(page)).toHaveAttribute('data-state', 'live', { timeout: 15_000 });
    const liveAt = Date.now();
    // Her voice (real audio) and her first words; nothing slow from the test while throttled.
    await r1.mock.joinAgent({ phase: 'opening', 'lk.agent.state': 'speaking' });
    await page.evaluate(() => window.__r1Mock!.subscribeAgentAudio(window.__glow!.makeVoice()));
    await setVoice(page, true);
    await r1.mock.caption('SG_gov', "Hi, I'm Lexy, an AI interviewer.", false);
    await page.waitForTimeout(Math.max(0, 4_000 - (Date.now() - liveAt)));
    const early = await num('data-frame-ms');
    if (early !== null && early > 0 && early < STARVED_FRAME_MS) {
      starvedRate = Math.min(20, Math.ceil((starvedRate * STARVED_FRAME_MS) / early));
      await throttle(starvedRate);
    }
    console.log(`[glow] governor: slowdown ${starvedRate} (a frame took ${early} ms at the start)`);
    await page.waitForTimeout(Math.max(0, 12_000 - (Date.now() - liveAt)));
    // One read of the tile (a throttled page answers slowly: read everything at once).
    const starved = await tile(page).evaluate((el: HTMLElement) => ({
      sinceLiveMs: 0,
      quality: el.dataset.quality ?? null,
      drops: el.dataset.govDrops ?? null,
      settled: el.dataset.govSettled ?? null,
      frameMs: el.dataset.frameMs === undefined ? null : Number(el.dataset.frameMs),
      intervalMs: el.dataset.frameIntervalMs === undefined ? null : Number(el.dataset.frameIntervalMs),
      l0Ms: el.dataset.govL0Ms === undefined ? null : Number(el.dataset.govL0Ms),
    }));
    starved.sinceLiveMs = Date.now() - liveAt;
    await throttle(1);
    console.log(`[glow] governor: starved start ${JSON.stringify(starved)}`);
    test.info().annotations.push({ type: 'starved_start', description: JSON.stringify(starved) });
    // Before settling: over budget, and still full quality with no drop. Settling is the page's own
    // judgement (20 s live AND 30 frames), so it is read from the tile, not from the test's clock: a
    // throttled page answers the test late (20.4 s after live on a busy laptop) and a starved loop
    // needs longer than 20 s for its 30 frames.
    expect(starved.settled).toBeNull();
    expect((starved.frameMs ?? 0) > 25 || (starved.intervalMs ?? 0) > 150).toBe(true);
    expect(starved.quality).toBe('0');
    expect(starved.drops).toBe('0');

    // Settled: 20 s live (and 30 frames).
    await expect(tile(page)).toHaveAttribute('data-gov-settled', '1', { timeout: 20_000 });
    const settledAt = Date.now();
    await expect(tile(page)).toHaveAttribute('data-quality', '0');
    await page.waitForTimeout(3_000);
    const healthyL0 = await num('data-frame-ms');

    // Starved after settling: one step down within a few seconds; the throttle comes off at once.
    await throttle(starvedRate);
    const throttledAt = Date.now();
    await page.waitForFunction(
      () => document.querySelector('section[data-tile="glow"]')?.getAttribute('data-quality') !== '0',
      null,
      { timeout: 20_000, polling: 100 },
    );
    const droppedAt = Date.now();
    await throttle(1);
    const dropped = { ...(await read()), afterThrottleMs: droppedAt - throttledAt, afterSettleMs: droppedAt - settledAt };
    console.log(`[glow] governor: dropped ${JSON.stringify(dropped)}`);
    test.info().annotations.push({ type: 'governor_drop', description: JSON.stringify(dropped) });
    expect(Number(dropped.quality)).toBeGreaterThanOrEqual(1);
    expect(dropped.lastDrop === 'cost' || dropped.lastDrop === 'interval').toBe(true);
    expect(Number(dropped.firstDropLiveS)).toBeGreaterThanOrEqual(20);
    expect(dropped.afterThrottleMs).toBeGreaterThanOrEqual(1_500);
    expect(Number(dropped.quality), 'level = drops - climbs').toBe(Number(dropped.drops) - Number(dropped.climbs));

    // Healthy again: 30 s with headroom at a level climbs one level. The test does not assume how
    // deep the drop went: on a busy box the page may still step down once more after the throttle
    // comes off (a 2026-12-07 local run went to level 2), so it waits long enough for four climbs.
    let climbed = true;
    try {
      await page.waitForFunction(
        () => document.querySelector('section[data-tile="glow"]')?.getAttribute('data-quality') === '0',
        null,
        { timeout: 4 * 30_000 + 30_000, polling: 250 },
      );
    } catch {
      climbed = false;
    }
    const climbedAt = Date.now();
    // One read of everything (the tile changes between separate reads).
    const after = { ...(await read()), climbed, climbAfterMs: climbedAt - droppedAt, healthyL0 };
    console.log(`[glow] governor: after ${JSON.stringify(after)}`);
    test.info().annotations.push({ type: 'governor_climb', description: JSON.stringify(after) });
    // The level and the counts are written in the same frame (CI run 47779488616 read a climbed level
    // with a stale climb count): at any moment, level = drops - climbs.
    expect(Number(after.quality), 'level = drops - climbs').toBe(Number(after.drops) - Number(after.climbs));
    if (climbed) {
      expect(Number(after.climbs)).toBe(Number(after.drops));
      // Each climb needs 30 s at its level; later drops only make it longer.
      expect(after.climbAfterMs).toBeGreaterThanOrEqual(Number(after.climbs) * 30_000 - 1_000);
    } else {
      // A box with no headroom at its level must not climb: that is the rule, not a failure.
      expect((after.frameMs ?? 0) >= 15 || (after.intervalMs ?? 0) >= 100, 'no climb only without headroom').toBe(true);
    }
    expect(after.l4Ms).toBeNull();
    await setVoice(page, false);

    // The end report carries what the governor did.
    await r1.mock.setPhase('ended');
    await expect(tile(page)).toHaveAttribute('data-state', 'ended');
    await page.waitForTimeout(1_500);
    await cdp.detach();
    const final = await read();
    const reports = bodiesOf(r1, '/api/r1/meet/tile-report');
    console.log(`[glow] governor reports ${JSON.stringify(reports.map((report) => ({ ...report, ticket: undefined })))}`);
    expect(reports.length).toBeGreaterThanOrEqual(2);
    for (const report of reports) {
      expect(report, 'every glow report carries the governor section').toHaveProperty('governor');
      const section = (report as { quality: number; governor: { drops: number; climbs: number } });
      expect(section.quality, 'every report: level = drops - climbs').toBe(section.governor.drops - section.governor.climbs);
    }
    const last = reports[reports.length - 1] as { stage: string; governor: Record<string, unknown> };
    expect(last.stage).toBe('ended');
    expect(last.governor).toMatchObject({ drops: Number(final.drops), climbs: Number(final.climbs), last_drop: final.lastDrop });
    expect(last.governor).not.toHaveProperty('l4_ms');
    expect(Number(last.governor.first_drop_live_s)).toBeGreaterThanOrEqual(20);
    expect(Number(last.governor.first_drop_s)).toBeGreaterThanOrEqual(Number(last.governor.first_drop_live_s));
    // The audio numbers ride along, read from her receiver even on a starved page.
    expect((last as unknown as { audio: { samples: number } }).audio.samples).toBeGreaterThan(0);
    expectTileReportsClosed(r1);
    // Everything came from our own origin (the fake API origin is the server, not a third party).
    const origin = new URL(page.url()).origin;
    const foreign = requests.filter(
      (url) => !url.startsWith(origin) && !url.startsWith(MOCK_API_ORIGIN) && !url.startsWith('data:') && !url.startsWith('blob:'),
    );
    expect(foreign).toEqual([]);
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
