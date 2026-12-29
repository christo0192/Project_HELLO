/**
 * The disabled-by-default configuration spine.
 *
 * The load-bearing property is not any individual default: it is that
 * IMPORTING this module, and loading it from an EMPTY environment, produces a
 * system that does nothing. So the suite drives an injected env map — never
 * `process.env` — and separately proves the import itself is inert.
 */

import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  MAX_DIAL_ALLOWLIST_ENTRIES,
  PHONE_OPENING_GATE_SECONDS,
  PHONE_BOUNDS,
  PHONE_DIAL_MODES,
  describePhoneScreeningConfig,
  isDialAllowedForDigest,
  isLiveDialPermitted,
  isPhoneRuntimeActive,
  loadPhoneScreeningConfig,
  parseDialAllowlist,
  parseDialMode,
  parseDialScope,
} from '../lib/phone-screening/config.js';

/**
 * A phone-SHAPED value that is NOT dialable: `+91` followed by a leading `0`,
 * which fails 0042's `^\\+91[6-9][0-9]{9}$` gate. India publishes no reserved
 * documentation range — there is no +1-555 equivalent — so a committed literal
 * must be one the substrate itself would refuse, never a plausible subscriber
 * number. A structural assertion keeps any dialable form out of this tree.
 */
const NON_DIALABLE = '+910000000000';

const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);

const CONFIG_SOURCE = readFileSync(
  fileURLToPath(new URL('../lib/phone-screening/config.ts', import.meta.url)),
  'utf8',
);

/**
 * P4 moved the TRANSPORT knobs into `livekit-phone-dial/config.ts`, because
 * the domain core carries a structural assertion that no file under it names
 * SIP or a trunk — and a `sipTrunkId` field there would have forced that
 * assertion to be weakened. So the env contract now spans TWO config files,
 * and this suite reads both: the invariant being protected is "every PHONE_*
 * variable is declared, exampled and actually READ SOMEWHERE", which is
 * exactly as strong across two files as across one, and would be silently
 * lost if this suite kept reading only the first.
 */
const DIAL_CONFIG_SOURCE = readFileSync(
  fileURLToPath(new URL('../integrations/livekit-phone-dial/config.ts', import.meta.url)),
  'utf8',
);

/**
 * THIRD config file, for the same reason as the second.
 *
 * P5's cadence knobs cannot live in `phone-screening/config.ts`: that module
 * is forbidden from importing a timer, a queue or a logger (enforced by
 * `phone-screening-structural`), and its config type is the DOMAIN's, not the
 * runtime's. So the seven `PHONE_RUNTIME_*` knobs are read where they are
 * used. The invariant this suite protects — every PHONE_* variable is
 * declared, exampled and actually READ SOMEWHERE — is exactly as strong
 * across three files as across one, and would be silently lost if the suite
 * kept reading only two.
 */
const RUNTIME_CONFIG_SOURCE = readFileSync(
  fileURLToPath(new URL('../lib/phone-runtime/config.ts', import.meta.url)),
  'utf8',
);

/**
 * FOURTH config file, for the same reason as the second and third.
 *
 * Answer-first origination ("bounce" mode) adds a Plivo webhook surface whose
 * enablement gate reads `PHONE_BOUNCE_CALLER_ID` (the caller id the candidate
 * sees). It lives OUTSIDE the domain core for the same reason the dial transport
 * knobs do — the core may not name a provider — so its `PHONE_*` read is here,
 * and this suite reads it so the "declared, exampled and READ SOMEWHERE"
 * invariant stays whole. (The other three bounce knobs — `PHONE_BOUNCE_MODE`,
 * `PHONE_BOUNCE_TRUNK_ID`, `PHONE_BOUNCE_SIP_USER` — are read in the dial config
 * above; the PLIVO_* names are provider credentials, not PHONE_* knobs, so they
 * are outside this bijection by construction.)
 */
const PLIVO_CONFIG_SOURCE = readFileSync(
  fileURLToPath(new URL('../integrations/plivo-phone/config.ts', import.meta.url)),
  'utf8',
);

// M036's API-only scoring switches are read at the scoring boundary. Keep the
// same declared/exampled/read bijection across that fifth source as well.
const SCORING_CONFIG_SOURCE = [
  '../lib/scorecards/phone-policy.ts',
  // M036 S11: the one API reader of the bundle master.
  '../lib/scorecards/phone-bundle.ts',
].map((relative) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8')).join('\n');

// M065: the bridge for calls to our line reads its settings with the call-back line's.
const CALLBACK_CONFIG_SOURCE = readFileSync(
  fileURLToPath(new URL('../integrations/plivo-callback/config.ts', import.meta.url)),
  'utf8',
);

const ALL_CONFIG_SOURCE =
  `${CONFIG_SOURCE}\n${DIAL_CONFIG_SOURCE}\n${RUNTIME_CONFIG_SOURCE}\n${PLIVO_CONFIG_SOURCE}\n${SCORING_CONFIG_SOURCE}\n${CALLBACK_CONFIG_SOURCE}`;

const SCHEMA = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../../../config/environment.schema.json', import.meta.url)), 'utf8'),
) as { components: { api: { variables: Record<string, unknown> } } };

const ENV_EXAMPLE = readFileSync(
  fileURLToPath(new URL('../../.env.example', import.meta.url)),
  'utf8',
);

describe('defaults: an empty environment does nothing', () => {
  it('every switch is off and the allowlist is empty', () => {
    const c = loadPhoneScreeningConfig({});
    expect(c.screeningEnabled).toBe(false);
    expect(c.runtimeEnabled).toBe(false);
    expect(c.dialMode).toBe('off');
    expect(c.dialAllowlist).toEqual([]);
    expect(isPhoneRuntimeActive(c)).toBe(false);
    expect(isLiveDialPermitted(c)).toBe(false);
  });

  it('numeric defaults are the documented ones', () => {
    const c = loadPhoneScreeningConfig({});
    expect(c.slotSeconds).toBe(1_800);
    expect(c.reconnectBackoffSeconds).toBe(120);
    expect(c.ringTimeoutSeconds).toBe(45);
    // Not 60, and since 0095 not 180 either. The lease has to span the whole
    // stretch during which nobody is heartbeating yet — the ring, then the
    // opening gate with its awaited egress call — and at 60 a candidate
    // answering on the last ring left roughly thirty seconds for it.
    //
    // Asserted as the RELATION rather than a literal, because that is the
    // thing that actually has to hold: the default must still cover the
    // maximum ring plus a full opening gate, which now includes the
    // conversational gate's pre-consent identity turn. Pinning the literal is
    // what let the bound move underneath its own test.
    expect(c.leaseSeconds).toBe(240);
    expect(c.leaseSeconds).toBeGreaterThanOrEqual(
      PHONE_BOUNDS.ringTimeoutSeconds.max + PHONE_OPENING_GATE_SECONDS,
    );
    expect(c.webhookMaxBytes).toBe(65_536);
    expect(c.webhookToleranceSeconds).toBe(300);
  });

  it('the slot bound stays inside 0042\'s 900-3600s appointment envelope', () => {
    expect(PHONE_BOUNDS.slotSeconds.min).toBeGreaterThanOrEqual(900);
    expect(PHONE_BOUNDS.slotSeconds.max).toBeLessThanOrEqual(3_600);
  });

  it('the lease bound stays inside the RPC\'s own [5,900] clamp', () => {
    expect(PHONE_BOUNDS.leaseSeconds.min).toBeGreaterThanOrEqual(5);
    expect(PHONE_BOUNDS.leaseSeconds.max).toBeLessThanOrEqual(900);
  });

  it('there is NO fleet daily cap knob — 0042 has nothing to enforce it', () => {
    // A value with no consumer is a decoration. The per-day control in 0042 is
    // `uq_phone_attempts_one_per_ist_day`, which is PER-ENGAGEMENT.
    expect(CONFIG_SOURCE).not.toContain('PHONE_MAX_DIALS_PER_IST_DAY');
    expect(ENV_EXAMPLE).not.toContain('PHONE_MAX_DIALS_PER_IST_DAY');
    expect(SCHEMA.components.api.variables).not.toHaveProperty('PHONE_MAX_DIALS_PER_IST_DAY');
  });

  it('the window and the cap are NOT configurable here', () => {
    // They live in the SQL helpers and are mirrored in `ist-window.ts`.
    for (const name of ['PHONE_WINDOW', 'PHONE_MAX_CONCURRENT', '09:00', '21:00']) {
      expect(CONFIG_SOURCE).not.toContain(name);
    }
  });
});

describe('the two switches are independent', () => {
  it('neither flag alone activates the runtime', () => {
    expect(isPhoneRuntimeActive(loadPhoneScreeningConfig({ PHONE_SCREENING_ENABLED: 'true' })))
      .toBe(false);
    expect(isPhoneRuntimeActive(loadPhoneScreeningConfig({ PHONE_RUNTIME_ENABLED: 'true' })))
      .toBe(false);
    expect(isPhoneRuntimeActive(loadPhoneScreeningConfig({
      PHONE_SCREENING_ENABLED: 'true', PHONE_RUNTIME_ENABLED: 'true',
    }))).toBe(true);
  });

  it('each flag reads independently of the other', () => {
    const c = loadPhoneScreeningConfig({ PHONE_RUNTIME_ENABLED: 'true' });
    expect(c.runtimeEnabled).toBe(true);
    expect(c.screeningEnabled).toBe(false);
  });

  it('only the exact string "true" enables; anything else is off', () => {
    for (const raw of ['TRUE', 'True', '1', 'yes', 'on', '', ' true', 'true ']) {
      expect(loadPhoneScreeningConfig({ PHONE_SCREENING_ENABLED: raw }).screeningEnabled)
        .toBe(false);
    }
  });
});

describe('dial mode', () => {
  it('resolves the three modes and reads anything else as off', () => {
    expect(PHONE_DIAL_MODES).toEqual(['off', 'synthetic', 'live']);
    expect(parseDialMode('synthetic')).toBe('synthetic');
    expect(parseDialMode(' LIVE ')).toBe('live');
    for (const raw of [undefined, '', 'production', 'real', 'liv', 'off ']) {
      expect(parseDialMode(raw as string | undefined)).toBe(raw === 'off ' ? 'off' : 'off');
    }
  });

  it('live dialing needs BOTH switches, live mode, AND a non-empty allowlist', () => {
    const base = {
      PHONE_SCREENING_ENABLED: 'true',
      PHONE_RUNTIME_ENABLED: 'true',
      PHONE_DIAL_MODE: 'live',
    };
    // Enabled and live, but the allowlist is empty: FAIL CLOSED.
    expect(isLiveDialPermitted(loadPhoneScreeningConfig(base))).toBe(false);
    const withList = loadPhoneScreeningConfig({ ...base, PHONE_DIAL_ALLOWLIST: DIGEST_A });
    expect(isLiveDialPermitted(withList)).toBe(true);
    expect(isDialAllowedForDigest(withList, DIGEST_A)).toBe(true);
    expect(isDialAllowedForDigest(withList, DIGEST_B)).toBe(false);
    // Synthetic never permits a live dial, however long the allowlist is.
    expect(isLiveDialPermitted(loadPhoneScreeningConfig({
      ...base, PHONE_DIAL_MODE: 'synthetic', PHONE_DIAL_ALLOWLIST: DIGEST_A,
    }))).toBe(false);
  });
});

describe('the allowlist holds DIGESTS, never numbers', () => {
  it('accepts only 64-char lowercase hex, and drops everything else', () => {
    expect(parseDialAllowlist(`${DIGEST_A},${DIGEST_B}`)).toEqual([DIGEST_A, DIGEST_B]);
    expect(parseDialAllowlist(` ${DIGEST_A.toUpperCase()} `)).toEqual([DIGEST_A]);
    // A raw number, a partial digest and a non-hex run are all DROPPED rather
    // than coerced, so a malformed entry can never widen the allowlist.
    expect(parseDialAllowlist(NON_DIALABLE)).toEqual([]);
    expect(parseDialAllowlist('a'.repeat(63))).toEqual([]);
    expect(parseDialAllowlist('a'.repeat(65))).toEqual([]);
    expect(parseDialAllowlist('z'.repeat(64))).toEqual([]);
    expect(parseDialAllowlist('')).toEqual([]);
    expect(parseDialAllowlist(undefined)).toEqual([]);
  });

  it('deduplicates and caps', () => {
    expect(parseDialAllowlist(`${DIGEST_A},${DIGEST_A}`)).toEqual([DIGEST_A]);
    const many = Array.from({ length: MAX_DIAL_ALLOWLIST_ENTRIES + 10 }, (_, i) =>
      i.toString(16).padStart(64, '0')).join(',');
    expect(parseDialAllowlist(many)).toHaveLength(MAX_DIAL_ALLOWLIST_ENTRIES);
  });

  it('a valid entry survives an invalid neighbour', () => {
    expect(parseDialAllowlist(`not-a-digest,${DIGEST_A},,${NON_DIALABLE}`)).toEqual([DIGEST_A]);
  });
});

describe('numeric knobs are clamped, never fatal', () => {
  const cases: Array<[keyof typeof PHONE_BOUNDS, string]> = [
    ['slotSeconds', 'PHONE_SLOT_SECONDS'],
    ['reconnectBackoffSeconds', 'PHONE_RECONNECT_BACKOFF_SECONDS'],
    ['ringTimeoutSeconds', 'PHONE_RING_TIMEOUT_SECONDS'],
    ['leaseSeconds', 'PHONE_LEASE_SECONDS'],
    ['webhookMaxBytes', 'PHONE_WEBHOOK_MAX_BYTES'],
    ['webhookToleranceSeconds', 'PHONE_WEBHOOK_TOLERANCE_SECONDS'],
  ];

  for (const [key, name] of cases) {
    it(`${name} clamps low, clamps high, and falls back on garbage`, () => {
      const bound = PHONE_BOUNDS[key];
      expect(loadPhoneScreeningConfig({ [name]: '0' })[key]).toBe(bound.min);
      expect(loadPhoneScreeningConfig({ [name]: String(bound.max + 1_000) })[key]).toBe(bound.max);
      expect(loadPhoneScreeningConfig({ [name]: String(bound.min) })[key]).toBe(bound.min);
      expect(loadPhoneScreeningConfig({ [name]: String(bound.max) })[key]).toBe(bound.max);
      for (const bad of ['', 'abc', '-5', '1.5', '1e3', ' ', '99999999999999999999']) {
        // A typo in an operator's environment must not take the API down.
        expect(() => loadPhoneScreeningConfig({ [name]: bad })).not.toThrow();
        expect(loadPhoneScreeningConfig({ [name]: bad })[key]).toBe(bound.def);
      }
    });
  }
});

describe('the health view leaks nothing', () => {
  it('reports a COUNT, never the allowlist contents', () => {
    const c = loadPhoneScreeningConfig({
      PHONE_SCREENING_ENABLED: 'true',
      PHONE_RUNTIME_ENABLED: 'true',
      PHONE_DIAL_MODE: 'live',
      PHONE_DIAL_ALLOWLIST: `${DIGEST_A},${DIGEST_B}`,
    });
    const described = describePhoneScreeningConfig(c);
    expect(described.dialAllowlistSize).toBe(2);
    const serialized = JSON.stringify(described);
    expect(serialized).not.toContain(DIGEST_A);
    expect(serialized).not.toContain(DIGEST_B);
    expect(described).toEqual({
      screeningEnabled: true,
      runtimeEnabled: true,
      runtimeActive: true,
      dialMode: 'live',
      // 0094. A closed two-member vocabulary, not an identifier about anyone,
      // and reported because it changes which refusals an operator should
      // expect to see for a candidate who is not being called.
      dialScope: 'allowlist',
      dialAllowlistSize: 2,
      liveDialPermitted: true,
    });
  });
});

describe('importing the module does nothing at all', () => {
  it('opens no connection, arms no timer, and reads no ambient state', async () => {
    const timers = {
      setTimeout: vi.spyOn(globalThis, 'setTimeout'),
      setInterval: vi.spyOn(globalThis, 'setInterval'),
    };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('network access from a disabled module');
    });
    try {
      vi.resetModules();
      const mod = await import('../lib/phone-screening/index.js');
      expect(typeof mod.loadPhoneScreeningConfig).toBe('function');
      expect(timers.setTimeout).not.toHaveBeenCalled();
      expect(timers.setInterval).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      timers.setTimeout.mockRestore();
      timers.setInterval.mockRestore();
      fetchSpy.mockRestore();
    }
  });

  it('the loader is a function of its argument, not of process.env', () => {
    const before = process.env.PHONE_SCREENING_ENABLED;
    try {
      process.env.PHONE_SCREENING_ENABLED = 'true';
      // An explicitly injected map wins; the ambient value is not consulted.
      expect(loadPhoneScreeningConfig({}).screeningEnabled).toBe(false);
    } finally {
      if (before === undefined) delete process.env.PHONE_SCREENING_ENABLED;
      else process.env.PHONE_SCREENING_ENABLED = before;
    }
  });
});

describe('the env contract holds in BOTH directions', () => {
  const NAMES = [
    'PHONE_M036_BUNDLE',
    'PHONE_SCORE_STT_AWARE',
    // M036 S11: the API mirror of the voice date policy, paired with the scorer.
    'PHONE_DATED_ROLE_FACTS',
    // M036 lane E: the API half of S01 (carried continuations in the evidence count).
    'PHONE_SCORE_CARRIED_ANSWERS',
    'PHONE_SCREENING_ENABLED',
    'PHONE_RUNTIME_ENABLED',
    'PHONE_DIAL_MODE',
    'PHONE_DIAL_ALLOWLIST',
    // 0094 — which question the pre-claim dial gate asks. `allowlist` (the
    // default, and the rollback) filters by digest against the list above;
    // `pipeline` delegates to admit_phone_attempt. Read in
    // `lib/phone-screening/config.ts`.
    'PHONE_DIAL_SCOPE',
    'PHONE_SLOT_SECONDS',
    'PHONE_RECONNECT_BACKOFF_SECONDS',
    // 0083 / P3 — backoff applied to next_eligible_at on a worker-not-ready
    // infra defer, read in `lib/phone-screening/config.ts`. A BOUND, not a
    // switch; default 300, clamped [60,3600].
    'PHONE_INFRA_DEFER_BACKOFF_SEC',
    'PHONE_RING_TIMEOUT_SECONDS',
    'PHONE_LEASE_SECONDS',
    'PHONE_WEBHOOK_MAX_BYTES',
    'PHONE_WEBHOOK_TOLERANCE_SECONDS',
    // P4 transport knobs, read in `livekit-phone-dial/config.ts`.
    'PHONE_SIP_TRUNK_ID',
    'PHONE_AGENT_NAME',
    'PHONE_ORIGINATE_TIMEOUT_SECONDS',
    'PHONE_MAX_CALL_SECONDS',
    // M009 E2: the per-machine agent-join wait before origination, a BOUND
    // (default 20, clamped [5,60]), read in `livekit-phone-dial/config.ts`.
    'PHONE_AGENT_JOIN_TIMEOUT_SEC',
    // Answer-first origination ("bounce") transport knobs. The first three are
    // read in `livekit-phone-dial/config.ts`; the caller id is read in
    // `plivo-phone/config.ts`. All four are OFF/empty by default (bounce is a
    // deliberate flip), so none is required in production.
    'PHONE_BOUNCE_MODE',
    'PHONE_BOUNCE_TRUNK_ID',
    'PHONE_BOUNCE_SIP_USER',
    'PHONE_BOUNCE_CALLER_ID',
    // M064: the dial stamp and the caller-line pool, both OFF unless exactly
    // `on`, read in `livekit-phone-dial/config.ts`.
    'PHONE_DIAL_STAMP',
    'PHONE_CALLER_POOL',
    // P5 runtime cadence and batch knobs, read in `lib/phone-runtime/config.ts`.
    // Every one of them is a BOUND, not a switch: the two switches that decide
    // whether the loops run at all are PHONE_SCREENING_ENABLED and
    // PHONE_RUNTIME_ENABLED, both already above.
    'PHONE_RUNTIME_DUE_MS',
    'PHONE_RUNTIME_RECLAIM_MS',
    'PHONE_RUNTIME_RECONCILE_MS',
    'PHONE_RUNTIME_EXPIRE_MS',
    'PHONE_RUNTIME_DUE_LIMIT',
    'PHONE_RUNTIME_RECLAIM_LIMIT',
    'PHONE_RUNTIME_JOB_LEASE_SECONDS',
    // D1 partial-finalize grace (reconnect window before a disconnected
    // session is scored + finalized), read in `lib/phone-runtime/config.ts`.
    'PHONE_PARTIAL_FINALIZE_GRACE_SEC',
    // 0114 (C10d) due-loop starvation alert threshold, read in
    // `lib/phone-runtime/config.ts`. An alerting bound, not a switch.
    'PHONE_DUE_STARVATION_ALERT_SEC',
    // M045 S5a: the due pass's two read switches (halt gate, dialable due read),
    // read in `lib/phone-runtime/config.ts`. Both default to today's reads.
    'PHONE_DUE_GATE_MODE',
    'PHONE_DUE_READ_MODE',
    // The minimum gap between ordinary dials (default 0 = off), read in
    // `lib/phone-runtime/config.ts`.
    'PHONE_DIAL_MIN_GAP_SEC',
    // M045 S5b: the phone loops under the work probe (default off), read in
    // `lib/phone-runtime/config.ts` (and functionally through the work probe's
    // `probeSwitch('phone')`).
    'PHONE_PROBE',
    // M065: a caller to our line is put through to the bot, OFF unless exactly
    // `on` or `true`, read in `plivo-callback/config.ts`.
    'PHONE_INBOUND_BOT_ENABLED',
    'PHONE_INBOUND_AUDIENCE',
    'PHONE_INBOUND_ALLOW_DIGESTS',
    'PHONE_INBOUND_UNKNOWN_CLIPS',
    'PHONE_INBOUND_INFO_CALLS',
    'PHONE_INBOUND_HONOUR_HALT',
    'PHONE_INBOUND_WAIT_LIMIT_MS',
    'PHONE_INBOUND_BRIDGE_ALLOWANCE_MS',
    'PHONE_INBOUND_ANSWER_DEADLINE_MS',
    'PHONE_INBOUND_BARRIER_MS',
    'PHONE_INBOUND_AGENT_NAME',
    'PHONE_INBOUND_EARLY_RING',
    'PHONE_INBOUND_CALLER_ID_OVERRIDE',
    'PHONE_INBOUND_SIP_USER',
    'PHONE_INBOUND_SIP_PASSWORD',
  ];

  it('every variable is declared, exampled, and read', () => {
    for (const name of NAMES) {
      expect(SCHEMA.components.api.variables).toHaveProperty(name);
      expect(ENV_EXAMPLE).toMatch(new RegExp(`^${name}=`, 'm'));
      // The contract checker greps for a literal `process.env.<NAME>`; the
      // functional reads go through the injectable `source` map. Both phone
      // config files are searched — see ALL_CONFIG_SOURCE above for why the
      // knobs live in two places.
      expect(ALL_CONFIG_SOURCE).toContain(`process.env.${name}`);
    }
  });

  it('no PHONE_* variable exists in one place and not the others', () => {
    // `PHONE_WORKER_READY_TIMEOUT_SEC` is a WORKER-ORCHESTRATION knob that
    // happens to be PHONE_-prefixed (it sizes the phone dial gate's ready
    // budget). It is read in `lib/env.ts` alongside the other WORKER_/FLY_ vars,
    // NOT in any phone-CONFIG source file, so it is out of scope for this
    // phone-runtime-config consistency check. The env-contract checker
    // (scripts/check-env-contract.mjs) already proves it is declared + exampled
    // + read. Excluded from all three filters so this test stays about the
    // phone-config knobs it was written for.
    // `PHONE_WAKE_MODE` (M045 S3) is a SCHEDULER switch that happens to be
    // PHONE_-prefixed: it decides whether the process-wide wake bus delivers
    // phone keys. It is read in `lib/scheduler-modes.ts` with the other
    // scheduler switches, not in a phone-config source file, and it changes no
    // phone config value. Out of scope here for the same reason.
    // The three settings of the inbound call server (M065) are read in
    // `integrations/livekit-phone-inbound/server/config.ts`: a server of its own,
    // off without them, and no phone config value depends on them.
    const OUT_OF_SCOPE = new Set([
      'PHONE_WORKER_READY_TIMEOUT_SEC', 'PHONE_WAKE_MODE',
      'PHONE_INBOUND_SERVER_APP', 'PHONE_INBOUND_FLY_TOKEN', 'PHONE_INBOUND_SERVER_MODE',
    ]);
    const notOOS = (k: string): boolean => !OUT_OF_SCOPE.has(k);
    const inSchema = Object.keys(SCHEMA.components.api.variables)
      .filter((k) => k.startsWith('PHONE_')).filter(notOOS);
    const inExample = [...ENV_EXAMPLE.matchAll(/^(PHONE_[A-Z0-9_]*)=/gm)]
      .map((m) => m[1]).filter(notOOS);
    const inSource = [...ALL_CONFIG_SOURCE.matchAll(/process\.env\.(PHONE_[A-Z0-9_]*)/g)]
      .map((m) => m[1]).filter(notOOS);
    expect(new Set(inSchema)).toEqual(new Set(NAMES));
    expect(new Set(inExample)).toEqual(new Set(NAMES));
    expect(new Set(inSource)).toEqual(new Set(NAMES));
  });

  it('no PHONE_* variable is marked required in production', () => {
    // The whole domain is off by default; requiring any of these would make a
    // production boot depend on a subsystem that must stay dormant.
    for (const name of NAMES) {
      expect((SCHEMA.components.api.variables[name] as { requiredInProduction: boolean })
        .requiredInProduction).toBe(false);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════
//  The lease must outlive the stretch nobody heartbeats
// ═══════════════════════════════════════════════════════════════════════

describe('the shipped lease covers ring + opening gate, and the cadence stays under half of it', () => {
  it('the DEFAULT lease covers the WORST-CASE ring plus a full opening gate', () => {
    // Asserted against the bounds, not against literals: raising
    // `ringTimeoutSeconds.max` without raising the lease is exactly the drift
    // this is here to catch, and a literal 180 would not notice it.
    expect(PHONE_BOUNDS.leaseSeconds!.def)
      .toBeGreaterThanOrEqual(PHONE_BOUNDS.ringTimeoutSeconds!.max + PHONE_OPENING_GATE_SECONDS);
  });

  it('the published heartbeat cadence is STRICTLY under half the lease, across the whole range', () => {
    // The route publishes `max(1, floor(leaseSeconds / 3))`. A third is under
    // a half for every positive integer, so what this really guards is
    // somebody changing the divisor — which is why it sweeps the bound range
    // rather than checking the default.
    const { min, max, def } = PHONE_BOUNDS.leaseSeconds!;
    for (const lease of [min, def, max, min + 1, Math.floor((min + max) / 2)]) {
      const cadence = Math.max(1, Math.floor(lease / 3));
      expect(cadence * 2, `cadence ${cadence} against lease ${lease}`).toBeLessThan(lease);
    }
  });

  it('CONTROL — a HALF-lease cadence would fail the same assertion', () => {
    // Without this the sweep above passes for an assertion that cannot fail.
    const lease = PHONE_BOUNDS.leaseSeconds!.def;
    expect(Math.floor(lease / 2) * 2).not.toBeLessThan(lease);
  });
});

// ═══════════════════════════════════════════════════════════════════════
//  `.env.example` MUST BE A CONFIGURATION THAT DIALS
// ═══════════════════════════════════════════════════════════════════════

describe('the shipped .env.example satisfies the bounds it will be measured against', () => {
  /** Every `PHONE_*=<integer>` actually written in `.env.example`. */
  function exampleInts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const m of ENV_EXAMPLE.matchAll(/^(PHONE_[A-Z0-9_]*)=(-?\d+)\s*$/gm)) {
      out[m[1]] = Number.parseInt(m[2], 10);
    }
    return out;
  }

  it('CONTROL — the parser finds the values this block reasons about', () => {
    // Without this, every assertion below is vacuously true the moment the
    // file is reformatted or a knob is commented out: `undefined` would
    // simply never be compared. This is the guard the guard needed.
    const ints = exampleInts();
    for (const name of ['PHONE_LEASE_SECONDS', 'PHONE_RING_TIMEOUT_SECONDS'] as const) {
      expect(ints, `${name} is not parsed out of .env.example`).toHaveProperty(name);
      expect(Number.isFinite(ints[name])).toBe(true);
    }
  });

  it('the EXAMPLE lease covers the example ring plus a full opening gate', () => {
    // THE DEFECT THIS EXISTS FOR. `PHONE_BOUNDS.leaseSeconds.def` was raised
    // to 180 to cover the opening gate, and the dial controller was taught to
    // REFUSE `lease_too_short_for_gate` below that relation — but
    // `.env.example` still said 60 against a 45 s ring. Because the file sets
    // the value EXPLICITLY, the raised default never reached anybody who used
    // it: an operator copying this file got a lane that refused every single
    // dial, which is the failure the raise was meant to prevent, inverted.
    //
    // Asserted against the example's OWN ring value, not the default, because
    // the file is free to set both and the relation is between the two.
    const ints = exampleInts();
    const lease = ints.PHONE_LEASE_SECONDS;
    const ring = ints.PHONE_RING_TIMEOUT_SECONDS;
    expect(
      lease,
      `.env.example ships PHONE_LEASE_SECONDS=${lease} against `
      + `PHONE_RING_TIMEOUT_SECONDS=${ring}; dialPhoneAttempt refuses `
      + `lease_too_short_for_gate below ${ring + PHONE_OPENING_GATE_SECONDS}, `
      + 'so this file would place no calls at all',
    ).toBeGreaterThanOrEqual(ring + PHONE_OPENING_GATE_SECONDS);
  });

  it('every exampled integer this module bounds is INSIDE its bounds', () => {
    // A value outside [min,max] is silently clamped, so the file would be
    // documenting a number the system does not use.
    const ints = exampleInts();
    const bounded: ReadonlyArray<[string, keyof typeof PHONE_BOUNDS]> = [
      ['PHONE_SLOT_SECONDS', 'slotSeconds'],
      ['PHONE_RECONNECT_BACKOFF_SECONDS', 'reconnectBackoffSeconds'],
      ['PHONE_RING_TIMEOUT_SECONDS', 'ringTimeoutSeconds'],
      ['PHONE_LEASE_SECONDS', 'leaseSeconds'],
      ['PHONE_WEBHOOK_MAX_BYTES', 'webhookMaxBytes'],
      ['PHONE_WEBHOOK_TOLERANCE_SECONDS', 'webhookToleranceSeconds'],
    ];
    for (const [envName, boundKey] of bounded) {
      const b = PHONE_BOUNDS[boundKey]!;
      expect(ints, `${envName} missing from .env.example`).toHaveProperty(envName);
      const v = ints[envName];
      expect(v, `${envName}=${v} is below its floor ${b.min}`).toBeGreaterThanOrEqual(b.min);
      expect(v, `${envName}=${v} is above its ceiling ${b.max}`).toBeLessThanOrEqual(b.max);
    }
  });

  it('CONTROL — a 60 s lease against the exampled ring WOULD fail the relation', () => {
    // The old shipped pair, asserted to be rejected by the same arithmetic the
    // test above applies. Without this, that test passes for a relation that
    // nothing can violate.
    const ring = exampleInts().PHONE_RING_TIMEOUT_SECONDS;
    expect(60).toBeLessThan(ring + PHONE_OPENING_GATE_SECONDS);
  });
});


// ════════════════════════════════════════════════════════════════════
//  0094 — PHONE_DIAL_SCOPE
// ════════════════════════════════════════════════════════════════════

describe('the dial SCOPE decides which question the pre-claim gate asks', () => {
  const live = (over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    PHONE_SCREENING_ENABLED: 'true',
    PHONE_RUNTIME_ENABLED: 'true',
    PHONE_DIAL_MODE: 'live',
    ...over,
  });

  it('defaults to `allowlist` — merging this change alters nothing', () => {
    expect(loadPhoneScreeningConfig({}).dialScope).toBe('allowlist');
    expect(loadPhoneScreeningConfig(live()).dialScope).toBe('allowlist');
  });

  it('an unrecognised value reads as the NARROWER scope, never the wider', () => {
    // Same reasoning as an unrecognised dial mode reading as `off`: a typo on
    // a billable dialer must not widen who can be called.
    for (const raw of ['pipelin', 'pipe', 'all', 'any', 'none', '', ' ', 'true', '1']) {
      expect(parseDialScope(raw), `${JSON.stringify(raw)} must not widen`).toBe('allowlist');
    }
    expect(parseDialScope(undefined)).toBe('allowlist');
    // CASE AND SURROUNDING SPACE ARE NOT typos, and are accepted — exactly as
    // `parseDialMode` accepts them. An operator who wrote `PIPELINE` said what
    // they meant; silently narrowing that would be its own surprise, and would
    // make the two sibling parsers disagree about what an environment means.
    for (const raw of ['pipeline', 'PIPELINE', 'Pipeline', ' pipeline ', '\tpipeline\n']) {
      expect(parseDialScope(raw), `${JSON.stringify(raw)} is not a typo`).toBe('pipeline');
      expect(parseDialMode(raw.replace(/pipeline/i, 'LIVE'))).toBe('live');
    }
  });

  it('under `allowlist`, an empty list still fails closed', () => {
    const cfg = loadPhoneScreeningConfig(live({ PHONE_DIAL_ALLOWLIST: '' }));
    expect(isLiveDialPermitted(cfg)).toBe(false);
    expect(isDialAllowedForDigest(cfg, DIGEST_A)).toBe(false);
  });

  it('under `allowlist`, only a listed digest passes', () => {
    const cfg = loadPhoneScreeningConfig(live({
      PHONE_DIAL_ALLOWLIST: DIGEST_A, PHONE_DIAL_SCOPE: 'allowlist',
    }));
    expect(isDialAllowedForDigest(cfg, DIGEST_A)).toBe(true);
    expect(isDialAllowedForDigest(cfg, DIGEST_B)).toBe(false);
  });

  it('under `pipeline`, an EMPTY allowlist permits live dialling', () => {
    // The point of the flag. Requiring a non-empty list here would make it
    // self-defeating: an operator who set `pipeline` and cleared the
    // now-meaningless digests would silently dial nobody.
    const cfg = loadPhoneScreeningConfig(live({ PHONE_DIAL_SCOPE: 'pipeline' }));
    expect(cfg.dialAllowlist).toHaveLength(0);
    expect(isLiveDialPermitted(cfg)).toBe(true);
    expect(isDialAllowedForDigest(cfg, DIGEST_A)).toBe(true);
    expect(isDialAllowedForDigest(cfg, DIGEST_B)).toBe(true);
  });

  it('`pipeline` widens the DIGEST gate and NOTHING else', () => {
    // It is not an override for the mode or the two switches. Each of these
    // must still refuse on its own, or the flag would be a way to dial from a
    // system somebody had deliberately turned off.
    for (const off of [
      { PHONE_SCREENING_ENABLED: 'false' },
      { PHONE_RUNTIME_ENABLED: 'false' },
      { PHONE_DIAL_MODE: 'off' },
      { PHONE_DIAL_MODE: 'synthetic' },
    ]) {
      const cfg = loadPhoneScreeningConfig(live({ PHONE_DIAL_SCOPE: 'pipeline', ...off }));
      expect(isLiveDialPermitted(cfg), JSON.stringify(off)).toBe(false);
      expect(isDialAllowedForDigest(cfg, DIGEST_A), JSON.stringify(off)).toBe(false);
    }
  });

  it('the health view reports the scope, and still never the digests', () => {
    const cfg = loadPhoneScreeningConfig(live({
      PHONE_DIAL_SCOPE: 'pipeline', PHONE_DIAL_ALLOWLIST: `${DIGEST_A},${DIGEST_B}`,
    }));
    const view = describePhoneScreeningConfig(cfg);
    expect(view.dialScope).toBe('pipeline');
    expect(view.dialAllowlistSize).toBe(2);
    expect(JSON.stringify(view)).not.toContain(DIGEST_A);
    expect(JSON.stringify(view)).not.toContain(DIGEST_B);
  });

  it('the fleet daily cap is STILL not a knob here — it lives in SQL', () => {
    // 0094 added the ceiling this file used to say did not exist, and put it in
    // `phone_max_daily_dials()` where `admit_phone_attempt` enforces it under
    // the admission lock. A cap read from an environment is bypassed by any
    // other caller and raced by a second replica.
    expect(CONFIG_SOURCE).not.toContain('PHONE_MAX_DIALS_PER_IST_DAY');
    expect(loadPhoneScreeningConfig({})).not.toHaveProperty('maxDailyDials');
  });
});
