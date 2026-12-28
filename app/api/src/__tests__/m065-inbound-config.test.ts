/** The settings of the inbound bridge: the safe value of each, the bounds, and that none of them can throw. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { describePhoneInboundConfig, loadPhoneInboundConfig } from '../integrations/plivo-callback/config.js';
import { callerDigest, inCallingHours } from '../integrations/plivo-callback/inbound.js';
import { parseNumber } from '../integrations/plivo-callback/router.js';
import { FROM } from './support/plivo-callback-cases.js';
import { CALLER, DIGEST, INBOUND_ENV, inboundConfig } from './support/inbound-world.js';

it('nothing set: everything is off or at its safe value', () => {
  expect(loadPhoneInboundConfig({})).toEqual({
    enabled: false, on: false, audience: 'pilot', allowDigests: [], badDigests: 0, unknownClips: false, infoCalls: false,
    honourHalt: false, earlyRing: false, ringAnswered: false, deadlineMs: 5_500, barrierMs: 3_000, timingOk: true, agentName: 'phone-inbound', showOurLine: false,
    sipUser: '', sipPassword: '', sipSubdomain: '', liveKitReady: false, signatureReady: false,
  });
});

it('a switch is on for exactly on or true', () => {
  for (const [name, field] of [
    ['PHONE_INBOUND_BOT_ENABLED', 'enabled'], ['PHONE_INBOUND_UNKNOWN_CLIPS', 'unknownClips'], ['PHONE_INBOUND_INFO_CALLS', 'infoCalls'],
    ['PHONE_INBOUND_HONOUR_HALT', 'honourHalt'], ['PHONE_INBOUND_CALLER_ID_OVERRIDE', 'showOurLine'],
  ] as const) {
    for (const v of ['on', 'true']) expect(loadPhoneInboundConfig({ [name]: v })[field]).toBe(true);
    for (const v of ['ON', 'yes', '1', ' on', 'off', '']) expect(loadPhoneInboundConfig({ [name]: v })[field], v).toBe(false);
  }
});

it('the early ringing is on for exactly on or answered', () => {
  expect(inboundConfig({ PHONE_INBOUND_EARLY_RING: 'on' })).toMatchObject({ on: true, earlyRing: true, ringAnswered: false });
  expect(inboundConfig({ PHONE_INBOUND_EARLY_RING: 'answered' })).toMatchObject({ on: true, earlyRing: true, ringAnswered: true });
  for (const v of ['true', 'ON', 'yes', '1', ' on', 'off', '']) expect(inboundConfig({ PHONE_INBOUND_EARLY_RING: v }), v).toMatchObject({ on: true, earlyRing: false });
});

describe('the times', () => {
  const of = (env: Record<string, string | undefined>) => { const c = inboundConfig(env); return [c.on, c.deadlineMs]; };
  it('unset, the reply gets 5,500 or what the bridge leaves', () => {
    expect(of({})).toEqual([true, 5_500]);
    expect(of({ PHONE_INBOUND_BRIDGE_ALLOWANCE_MS: '3500' })).toEqual([true, 4_500]);
    expect(of({ PHONE_INBOUND_WAIT_LIMIT_MS: '12000' })).toEqual([true, 5_500]);
  });
  it('set, it must fit between 3,000 and what the bridge leaves', () => {
    expect(of({ PHONE_INBOUND_ANSWER_DEADLINE_MS: '3000' })).toEqual([true, 3_000]);
    expect(of({ PHONE_INBOUND_ANSWER_DEADLINE_MS: '7000', PHONE_INBOUND_WAIT_LIMIT_MS: '10000' })).toEqual([true, 7_000]);
    for (const env of [
      { PHONE_INBOUND_ANSWER_DEADLINE_MS: '2999' }, { PHONE_INBOUND_ANSWER_DEADLINE_MS: '5501' }, { PHONE_INBOUND_WAIT_LIMIT_MS: '5000' },
      { PHONE_INBOUND_WAIT_LIMIT_MS: '3999' }, { PHONE_INBOUND_WAIT_LIMIT_MS: '15001' }, { PHONE_INBOUND_BRIDGE_ALLOWANCE_MS: '499' },
      { PHONE_INBOUND_BRIDGE_ALLOWANCE_MS: 'NaN' }, { PHONE_INBOUND_ANSWER_DEADLINE_MS: '5000.5' }, { PHONE_INBOUND_ANSWER_DEADLINE_MS: '-5000' },
    ]) {
      expect(of(env), JSON.stringify(env)).toEqual([false, 0]);
      expect(describePhoneInboundConfig(inboundConfig(env)).inbound_timing_bad).toBe(true);
    }
    expect(inboundConfig({ PHONE_INBOUND_BARRIER_MS: '6001' })).toMatchObject({ on: false, timingOk: false });
  });
});

it('our answer never takes longer than Plivo waits for it, whatever the settings say', () => {
  const longest = (over: Record<string, string>) => inboundConfig({ PHONE_INBOUND_WAIT_LIMIT_MS: '15000', ...over });
  expect([longest({}).on, longest({}).deadlineMs]).toEqual([true, 5_500]);
  expect([longest({ PHONE_INBOUND_ANSWER_DEADLINE_MS: '7000' }).on, longest({ PHONE_INBOUND_ANSWER_DEADLINE_MS: '7001' }).on]).toEqual([true, false]);
});
it('a LiveKit address that is no address is a missing one', () => {
  for (const LIVEKIT_URL of ['not an address', 'livekit.example', 'wss://', 'ftp://x.example']) expect(inboundConfig({ LIVEKIT_URL }).on).toBe(false);
  for (const LIVEKIT_URL of ['wss://x.example', 'https://x.example/']) expect(inboundConfig({ LIVEKIT_URL }).on).toBe(true);
});
it('the digest of a caller is one, however Plivo writes the number, and as sha256 of +91 and ten digits', () => {
  const ten = FROM.slice(2);
  // Ten bare digits or a number with spaces is not read as a caller at all: today's path.
  for (const n of [ten, ` +91${ten} `, `+0${ten}`, `00${ten}`, `0${FROM}`, `0${ten}1`, `0${ten.slice(1)}`, `05${ten.slice(1)}`, `0${ten};x`]) {
    expect(parseNumber(n)).toBeNull();
  }
  const digests = [FROM, `+${FROM}`, `0${ten}`].map((n) => callerDigest(parseNumber(n)!));
  expect(new Set(digests)).toEqual(new Set([createHash('sha256').update(CALLER).digest('hex')]));
  expect(digests[0]).toBe(DIGEST);
  expect(digests[0]).toMatch(/^[0-9a-f]{64}$/);
  // The SQL side, by its text: the same hash, as hex, of the number as it is passed on.
  const sql = (name: string) => readFileSync(new URL(`../../../supabase/migrations/${name}`, import.meta.url), 'utf8');
  expect(sql('0016_dashboard_access_allowlist.sql')).toContain("select encode(digest(p_value, 'sha256'), 'hex')");
  expect(sql('0256_phone_inbound_screening.sql')).toMatch(/screening_v2\.sha256_hex\(p_from\)/);
});

it('the description holds no list, name or secret', () => {
  const text = JSON.stringify(describePhoneInboundConfig(inboundConfig({ PHONE_INBOUND_ALLOW_DIGESTS: `${DIGEST} bad` })));
  for (const secret of [DIGEST, INBOUND_ENV.PHONE_INBOUND_SIP_PASSWORD!, 'trunkuser', 'example-sub']) expect(text).not.toContain(secret);
  expect(JSON.parse(text)).toMatchObject({ pilot_setting_count: 1, bad_digests: 1, sip_ready: true, on: true, signature_ready: true });
  expect(describePhoneInboundConfig(inboundConfig({ PLIVO_AUTH_TOKEN: '' }))).toMatchObject({ on: false, enabled: true, signature_ready: false });
});

it('calling hours are 09:00 to 21:00 in India at any date', () => {
  expect(inCallingHours(new Date('2026-12-26T03:30:00Z'))).toBe(true);
  expect(inCallingHours(new Date('2026-12-26T15:30:00Z'))).toBe(false);
  expect(inCallingHours(new Date('2026-12-31T19:00:00Z'))).toBe(false);
});
