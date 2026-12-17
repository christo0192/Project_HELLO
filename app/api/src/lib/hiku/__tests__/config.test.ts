import { describe, expect, it } from 'vitest';
import { HIKU_CAPABILITIES, isPilotUser, readHikuConfig } from '../config.js';

const UUID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const UUID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

describe('readHikuConfig', () => {
  it('ships dark: everything off except reads, nobody in the pilot, safe defaults (R17, R18, R28)', () => {
    const { config, problems } = readHikuConfig({});
    expect(problems).toEqual([]);
    expect(config.enabled).toBe(false);
    expect(config.pilot.mode).toBe('none');
    expect(config.model).toBe('claude-opus-5-5');
    expect(config.effort).toBe('medium');
    expect(config.brain.ready).toBe(false);
    // Slice 1 review (owner, 2026-12-17): 12 steps, 25 tool calls, 100 loopback requests, 300 s.
    expect(config.limits).toMatchObject({ stepsPerTurn: 12, toolCallsPerStep: 3, toolCallsPerTurn: 25, liveProposalsPerTurn: 2, loopbackPerTurn: 100, turnWallClockMs: 300_000 });
    expect(config.budgets).toEqual({ userDailySteps: 100, userDailyUsd: 5, globalDailySteps: 300, globalDailyUsd: 15, stepMaxUsd: 0.5 });
    expect(config.toolTimeoutMs).toBe(20_000);
    expect(config.concurrency).toMatchObject({ globalRunning: 2, userRunning: 1, userQueued: 1, queueMax: 10 });
    expect(config.lease).toEqual({ seconds: 90, renewEveryMs: 20_000, claimRetryMs: 1_000 });
    expect(config.allowanceStopAt).toBe(0.95);
    expect(config.context).toMatchObject({ maxMessages: 30, maxChars: 60_000 });
    for (const key of HIKU_CAPABILITIES) expect(config.capabilities[key]).toBe(key === 'reads');
  });

  it.each(['True', 'TRUE', 'yes', '1', 'on', 'ture', ' true x'])('a typo\'d boolean (%s) never switches anything on', (value) => {
    const { config, problems } = readHikuConfig({
      HIKU_ENABLED: value,
      HIKU_WRITES_ENABLED: value,
      HIKU_ASHBY_GO_LIVE_ENABLED: value,
      HIKU_TEST_CALLS_ENABLED: value,
      HIKU_DIALLER_RESUME_ENABLED: value,
    });
    expect(config.enabled).toBe(false);
    expect(config.capabilities.writes).toBe(false);
    expect(config.capabilities.ashby_go_live).toBe(false);
    expect(config.capabilities.test_calls).toBe(false);
    expect(config.capabilities.dialler_resume).toBe(false);
    expect(problems.length).toBeGreaterThanOrEqual(5);
  });

  it('a typo in an attempt to switch reads off switches reads off (fails closed)', () => {
    expect(readHikuConfig({ HIKU_READS_ENABLED: 'no' }).config.capabilities.reads).toBe(false);
    expect(readHikuConfig({ HIKU_READS_ENABLED: 'false' }).config.capabilities.reads).toBe(false);
    expect(readHikuConfig({ HIKU_READS_ENABLED: 'true' }).config.capabilities.reads).toBe(true);
  });

  it('exactly "true" switches on', () => {
    const { config } = readHikuConfig({ HIKU_ENABLED: 'true', HIKU_WRITES_ENABLED: 'true' });
    expect(config.enabled).toBe(true);
    expect(config.capabilities.writes).toBe(true);
  });

  it('pilot list: unset = nobody, * = all staff, a list of ids, one bad entry = nobody', () => {
    expect(isPilotUser(readHikuConfig({}).config, UUID_A)).toBe(false);
    expect(isPilotUser(readHikuConfig({ HIKU_PILOT_USER_IDS: '*' }).config, UUID_A)).toBe(true);
    const listed = readHikuConfig({ HIKU_PILOT_USER_IDS: ` ${UUID_A.toUpperCase()} ,` }).config;
    expect(isPilotUser(listed, UUID_A)).toBe(true);
    expect(isPilotUser(listed, UUID_B)).toBe(false);
    const bad = readHikuConfig({ HIKU_PILOT_USER_IDS: `${UUID_A},not-a-uuid` });
    expect(bad.config.pilot.mode).toBe('none');
    expect(bad.problems.join(' ')).toContain('HIKU_PILOT_USER_IDS');
  });

  it('numbers out of bounds or malformed fall back to the default and are reported', () => {
    const { config, problems } = readHikuConfig({
      HIKU_MAX_STEPS_PER_TURN: '50',
      HIKU_MAX_TOOL_CALLS_PER_STEP: '-1',
      HIKU_GLOBAL_RUNNING_TURNS: '2.5',
      HIKU_ALLOWANCE_STOP_AT: '1.5',
      HIKU_USER_DAILY_USD: 'NaN',
      HIKU_CLAIM_RETRY_MS: '5000',
    });
    expect(config.limits.stepsPerTurn).toBe(12);
    expect(config.limits.toolCallsPerStep).toBe(3);
    expect(config.concurrency.globalRunning).toBe(2);
    expect(config.allowanceStopAt).toBe(0.95);
    expect(config.budgets.userDailyUsd).toBe(5);
    expect(config.lease.claimRetryMs).toBe(1_000);
    expect(problems).toHaveLength(6);
  });

  it('accepts tighter valid limits', () => {
    const { config, problems } = readHikuConfig({ HIKU_MAX_STEPS_PER_TURN: '4', HIKU_ALLOWANCE_STOP_AT: '0.8', HIKU_USER_DAILY_USD: '2.5' });
    expect(problems).toEqual([]);
    expect(config.limits.stepsPerTurn).toBe(4);
    expect(config.allowanceStopAt).toBe(0.8);
    expect(config.budgets.userDailyUsd).toBe(2.5);
  });

  it('brain: a plain origin and a 32+ character secret, else not ready; values never reported', () => {
    const secret = 'k'.repeat(40);
    const ok = readHikuConfig({ HIKU_BRAIN_URL: 'http://project-hello-hiku-brain.flycast:80', HIKU_BRAIN_SECRET: secret });
    expect(ok.config.brain.ready).toBe(true);
    expect(ok.config.brain.url).toBe('http://project-hello-hiku-brain.flycast');
    for (const url of ['ftp://x', 'http://user:pw' + String.fromCharCode(64) + 'host', 'http://host/path', 'http://host?q=1', 'not a url']) {
      const bad = readHikuConfig({ HIKU_BRAIN_URL: url, HIKU_BRAIN_SECRET: secret });
      expect(bad.config.brain.ready).toBe(false);
      expect(bad.problems.join(' ')).not.toContain(url);
    }
    const shortSecret = readHikuConfig({ HIKU_BRAIN_URL: 'http://h', HIKU_BRAIN_SECRET: 'short' });
    expect(shortSecret.config.brain.ready).toBe(false);
    expect(shortSecret.problems.join(' ')).not.toContain('short"');
  });

  it('a renewal cadence too close to the lease is replaced by the safe pair', () => {
    const { config, problems } = readHikuConfig({ HIKU_TURN_LEASE_SECONDS: '30', HIKU_TURN_LEASE_RENEW_MS: '20000' });
    expect(config.lease.seconds).toBe(90);
    expect(config.lease.renewEveryMs).toBe(20_000);
    expect(problems.length).toBe(1);
  });

  it('the config is frozen', () => {
    const { config } = readHikuConfig({});
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.capabilities)).toBe(true);
    expect(Object.isFrozen(config.limits)).toBe(true);
  });
});
