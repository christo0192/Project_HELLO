#!/usr/bin/env node
// Tests for scripts/m036-release-profile.mjs (M036 S11). Offline; temp files only.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  checkRepo, configRollbackErrors, evaluate, fingerprint, flyCommands, gateCheck, loadContract, main,
  parseProfile, renderProfile, simulatorProfiles, simulatorRollbackProfiles, surgicalClosure,
  targetProfiles, validatePair,
} from './m036-release-profile.mjs';

const contract = loadContract();
let failures = 0;
function check(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (error) { failures += 1; console.error(`not ok - ${name}\n${error.stack}`); }
}

// Pinned in app/voice-livekit/tests/test_m036_bundle.py and the API bundle test.
const VOICE_ALL_ON = '971d-0356-87f5-bbb9';
const VOICE_ALL_OFF = 'ed94-6da6-497c-2e11';
const API_ALL_ON = 'bea3-d9d0-57a9-c66b';
const API_ALL_OFF = 'af19-cd98-e4dd-0069';

const profile = (target, app) => renderProfile(targetProfiles(target, contract)[app]);
const voiceChildren = contract.apps.voice.children.map((c) => c.name);

check('the repository mirrors the committed contract', () => {
  const result = checkRepo();
  assert.deepEqual(result.errors, []);
});

check('all-on / all-off profiles name every switch and pin the shared fingerprints', () => {
  const voiceOn = profile('all-on', 'voice');
  assert.equal(voiceOn.trim().split('\n').length, 1 + voiceChildren.length);
  assert.ok(voiceOn.trim().split('\n').every((line) => /^PHONE_[A-Z0-9_]+=on$/.test(line)));
  const fp = (text, app) => fingerprint(parseProfile(text, { app, contract }).values, { app, contract });
  assert.equal(fp(voiceOn, 'voice'), VOICE_ALL_ON);
  assert.equal(fp(profile('all-off', 'voice'), 'voice'), VOICE_ALL_OFF);
  assert.equal(fp('', 'voice'), VOICE_ALL_OFF, 'unset = off, defaults pinned');
  assert.equal(fp(profile('all-on', 'api'), 'api'), API_ALL_ON);
  assert.equal(fp(profile('all-off', 'api'), 'api'), API_ALL_OFF);
  assert.equal(fp('PHONE_M036_BUNDLE= ON \n', 'api'), fp('PHONE_M036_BUNDLE=on\n', 'api'));
});

check('the complete bundle validates as all-on; all-off validates as all-off', () => {
  const on = validatePair(profile('all-on', 'voice'), profile('all-on', 'api'), { contract, expect: 'all-on' });
  assert.deepEqual(on.errors, []);
  assert.ok(Object.values(on.voice.effective).every(Boolean));
  assert.ok(Object.values(on.api.effective).every(Boolean));
  const off = validatePair(profile('all-off', 'voice'), profile('all-off', 'api'), { contract, expect: 'all-off' });
  assert.deepEqual(off.errors, []);
  assert.ok(!Object.values(off.voice.effective).some(Boolean));
});

check('master OFF overrides every child ON in both apps', () => {
  const voice = parseProfile(profile('all-on', 'voice').replace('PHONE_M036_BUNDLE=on', 'PHONE_M036_BUNDLE=off'), { app: 'voice', contract });
  const result = evaluate(voice.values, { app: 'voice', contract });
  assert.equal(result.master, false);
  assert.ok(!Object.values(result.effective).some(Boolean));
  assert.deepEqual(result.violations, []);
  const api = parseProfile('PHONE_M036_BUNDLE=off\nPHONE_SCORE_STT_AWARE=on\nPHONE_DATED_ROLE_FACTS=on\n', { app: 'api', contract });
  assert.ok(!Object.values(evaluate(api.values, { app: 'api', contract }).effective).some(Boolean));
});

check('every supported surgical-OFF state is valid, closed over dependents and the cross-app pair', () => {
  const expected = {
    PHONE_INTERRUPTED_CREDIT_GUARD: ['PHONE_INTERRUPTED_CREDIT_GUARD', 'PHONE_STALE_REPLY_CANCEL',
      'PHONE_SUSTAINED_SPEECH_YIELD', 'PHONE_ANSWER_ASSEMBLY'],
    PHONE_WATCHDOG_SPEECH_PAUSE: ['PHONE_WATCHDOG_SPEECH_PAUSE', 'PHONE_STALE_REPLY_CANCEL',
      'PHONE_STREAMED_TAIL_RECOVERY', 'PHONE_DELIVERED_QNA_CLOSE', 'PHONE_SUSTAINED_SPEECH_YIELD',
      'PHONE_SPEECH_ADMISSION'],
    PHONE_REPEAT_PRESENCE_REPAIR: ['PHONE_REPEAT_PRESENCE_REPAIR', 'PHONE_ESSENTIAL_ANSWER_REPAIR', 'PHONE_GENERAL_FOLLOWUPS',
      'PHONE_MISSED_ANSWER_REPAIR', 'PHONE_DOUBT_PART_ASK', 'PHONE_AUTO_QUESTION_PARTS'],
    // M036 S21 needs S20's ledger; S24 needs S06, S20 and S13.
    PHONE_REPAIR_BUDGET: ['PHONE_REPAIR_BUDGET', 'PHONE_SPEECH_ADMISSION', 'PHONE_MISSED_ANSWER_REPAIR',
      'PHONE_DOUBT_PART_ASK', 'PHONE_AUTO_QUESTION_PARTS'],
    PHONE_GENERAL_FOLLOWUPS: ['PHONE_GENERAL_FOLLOWUPS', 'PHONE_MISSED_ANSWER_REPAIR', 'PHONE_DOUBT_PART_ASK',
      'PHONE_AUTO_QUESTION_PARTS'],
    // M036 S26 needs S24 (and S06, S20, S13).
    PHONE_MISSED_ANSWER_REPAIR: ['PHONE_MISSED_ANSWER_REPAIR', 'PHONE_DOUBT_PART_ASK', 'PHONE_AUTO_QUESTION_PARTS'],
    // M036 S27 rides S26. S28 (M061) needs only the master: no closure.
    PHONE_DOUBT_PART_ASK: ['PHONE_DOUBT_PART_ASK', 'PHONE_AUTO_QUESTION_PARTS'],
    PHONE_WARM_FACTUAL_REPLIES: ['PHONE_WARM_FACTUAL_REPLIES', 'PHONE_EARLY_ANSWER_MAPPING', 'PHONE_CASUAL_ACKS'],
  };
  for (const name of voiceChildren) {
    assert.deepEqual(surgicalClosure(name, { app: 'voice', contract }), expected[name] ?? [name], name);
    const target = `surgical-off:${name}`;
    const result = validatePair(profile(target, 'voice'), profile(target, 'api'), { contract });
    assert.deepEqual(result.errors, [], name);
    const off = Object.entries(result.voice.effective).filter(([, on]) => !on).map(([n]) => n);
    if (name === 'PHONE_DATED_ROLE_FACTS') {
      assert.deepEqual(off, ['PHONE_DATED_ROLE_FACTS']);
      // The scorer pair reverts with the date policy; the independent S01 API
      // half (lane E) is not part of the pair and stays as it was.
      assert.deepEqual(result.api.effective, { PHONE_SCORE_STT_AWARE: false, PHONE_DATED_ROLE_FACTS: false,
        PHONE_SCORE_CARRIED_ANSWERS: true }, 'the scorer pair reverts with the date policy');
    } else {
      assert.deepEqual(off.sort(), [...(expected[name] ?? [name])].sort(), name);
      assert.ok(Object.values(result.api.effective).every(Boolean), `${name} leaves the scorer pair on`);
    }
  }
  for (const name of ['PHONE_SCORE_STT_AWARE', 'PHONE_DATED_ROLE_FACTS']) {
    const target = `surgical-off:${name}`;
    const result = validatePair(profile(target, 'voice'), profile(target, 'api'), { contract });
    assert.deepEqual(result.errors, [], name);
    assert.equal(result.voice.effective.PHONE_DATED_ROLE_FACTS, false, `${name}: voice date policy follows`);
    assert.equal(result.api.effective.PHONE_SCORE_STT_AWARE, false);
    assert.equal(result.api.effective.PHONE_SCORE_CARRIED_ANSWERS, true, `${name}: the carried-answer credit stays on`);
  }
  // M036 lane E: the carried-answer credit reverts alone; nothing depends on it.
  const carried = validatePair(profile('surgical-off:PHONE_SCORE_CARRIED_ANSWERS', 'voice'),
    profile('surgical-off:PHONE_SCORE_CARRIED_ANSWERS', 'api'), { contract });
  assert.deepEqual(carried.errors, []);
  assert.deepEqual(Object.entries(carried.api.effective).filter(([, on]) => !on).map(([n]) => n),
    ['PHONE_SCORE_CARRIED_ANSWERS']);
  assert.ok(Object.values(carried.voice.effective).every(Boolean), 'the voice bundle stays on');
});

check('a dependency left on, a broken pair and partial or mismatched profiles are refused', () => {
  const allOnVoice = profile('all-on', 'voice');
  const allOnApi = profile('all-on', 'api');
  const s02Off = allOnVoice.replace('PHONE_WATCHDOG_SPEECH_PAUSE=on', 'PHONE_WATCHDOG_SPEECH_PAUSE=off');
  const refused = validatePair(s02Off, allOnApi, { contract });
  assert.deepEqual(refused.errors, ['voice: dependency s04_requires_s02', 'voice: dependency s14_requires_s02',
    'voice: dependency s15_requires_s02', 'voice: dependency s18_requires_s02',
    'voice: dependency s21_requires_s02']);
  // Scorer on with the date policy off in the voice app: the pair is broken.
  const datedOff = allOnVoice.replace('PHONE_DATED_ROLE_FACTS=on', 'PHONE_DATED_ROLE_FACTS=off');
  assert.deepEqual(validatePair(datedOff, allOnApi, { contract }).errors, ['cross-app: s09_s05_pair broken']);
  // API master off (a partial apply) while the voice bundle runs dated facts.
  const apiMasterOff = allOnApi.replace('PHONE_M036_BUNDLE=on', 'PHONE_M036_BUNDLE=off');
  assert.deepEqual(validatePair(allOnVoice, apiMasterOff, { contract }).errors, ['cross-app: s09_s05_pair broken']);
  // API mirror on, scorer off.
  const scorerOff = allOnApi.replace('PHONE_SCORE_STT_AWARE=on', 'PHONE_SCORE_STT_AWARE=off');
  assert.ok(validatePair(datedOff, scorerOff, { contract }).errors.includes('api: dependency s09_requires_s05'));
  // A profile that leaves a switch to the manifest is incomplete.
  const missing = allOnVoice.replace('PHONE_OPENING_SEAM=on\n', '');
  assert.ok(validatePair(missing, allOnApi, { contract }).errors
    .includes('voice: PHONE_OPENING_SEAM missing (a complete profile names every switch)'));
  // all-on expected but one surgical state applied.
  assert.ok(validatePair(profile('surgical-off:PHONE_OPENING_SEAM', 'voice'), allOnApi, { contract, expect: 'all-on' })
    .errors.includes('expected the complete bundle ON in both apps'));
});

check('malformed, duplicate, unknown, test-only and owner-pinned values fail closed', () => {
  const parse = (text, app = 'voice') => parseProfile(text, { app, contract }).errors;
  assert.deepEqual(parse('PHONE_SAARAS_V4=true\n'), ['PHONE_SAARAS_V4: must be on or off']);
  assert.deepEqual(parse('PHONE_SAARAS_V4=on\nPHONE_SAARAS_V4=off\n'), ['PHONE_SAARAS_V4: duplicate']);
  assert.deepEqual(parse('PHONE_SCORE_STT_AWARE=on\n'), ['PHONE_SCORE_STT_AWARE: not a voice bundle variable']);
  assert.deepEqual(parse('PHONE_SAARAS_V4=on\n', 'api'), ['PHONE_SAARAS_V4: not a api bundle variable']);
  assert.deepEqual(parse('SARVAM_API_KEY=x\n'), ['SARVAM_API_KEY: not a voice bundle variable']);
  assert.deepEqual(parse('PHONE_M036_SIMULATION=on\n'), ['PHONE_M036_SIMULATION: test-only switch is never part of a target profile']);
  assert.deepEqual(parse('PHONE_ROLE_JOINING_DATE=2026-12-01\n'), ['PHONE_ROLE_JOINING_DATE: owner-pinned value changed']);
  assert.deepEqual(parse('PHONE_BULBUL_V4_VOICE=roopa_en_conversational\n'), ['PHONE_BULBUL_V4_VOICE: owner-pinned value changed']);
  assert.deepEqual(parse('export PHONE_SAARAS_V4=on\n'), ['line 1: not a NAME=value assignment']);
  assert.deepEqual(parse('﻿# comment\n\nPHONE_SAARAS_V4="on"\r\n'), []);
});

check('the live-call gate fails closed on anything but a fresh zero-live halted health and stopped machines', () => {
  // 2026-11-29 06:00 IST.
  const nowMs = Date.parse('2026-11-29T00:30:00Z');
  const admission = { control_present: true, halted: true, halt_reason: 'operator_pause' };
  const health = (patch = {}) => JSON.stringify({ ok: true, enabled: true, admission,
    window: { ist_date: '2026-11-29' }, concurrency: { live: 0, live_with_unexpired_lease: 0 }, ...patch });
  const stopped = JSON.stringify([{ id: 'm1', state: 'stopped' }, { id: 'm2', state: 'stopped' }]);
  const good = { healthText: health(), phoneMachinesText: stopped, voiceMachinesText: stopped, assessmentsIdle: 'yes',
    nowMs, inputAgesSec: { health: 5, 'phone-machines': 5, 'voice-machines': 5 } };
  assert.deepEqual(gateCheck(good).errors, []);
  // Windows PowerShell 5.1 `Out-File -Encoding utf8` writes a BOM: still valid.
  const bom = '﻿';
  assert.deepEqual(gateCheck({ ...good, healthText: bom + health(), phoneMachinesText: bom + stopped,
    voiceMachinesText: bom + stopped }).errors, []);
  const stale = [
    [{ healthText: health({ window: { ist_date: '2026-11-28' } }) }, "health: window.ist_date is not today's IST date (stale health body)"],
    [{ healthText: health({ window: undefined }) }, "health: window.ist_date is not today's IST date (stale health body)"],
    [{ healthText: health({ admission: { ...admission, control_present: false } }) },
      'health: admission control row not present (an unreadable halt is not a halt)'],
    [{ healthText: health({ admission: { ...admission, halt_reason: 'budget_exhausted' } }) }, 'health: halt_reason is not operator_pause'],
    [{ inputAgesSec: { health: 3600, 'phone-machines': 5, 'voice-machines': 5 } }, 'health: saved more than 10 minutes ago (re-read it now)'],
    [{ inputAgesSec: { health: 5, 'phone-machines': null, 'voice-machines': 5 } }, 'phone-machines: saved more than 10 minutes ago (re-read it now)'],
  ];
  for (const [patch, error] of stale) assert.ok(gateCheck({ ...good, ...patch }).errors.includes(error), error);
  const cases = [
    [{ healthText: '' }, 'health: not a JSON health body (missing or 401 fails closed)'],
    [{ healthText: '{"error":"unauthorized"}' }, 'health: ok is not true'],
    [{ healthText: health({ concurrency: null }) }, 'health: concurrency.live is not exactly 0'],
    [{ healthText: health({ concurrency: { live: 1, live_with_unexpired_lease: 1 } }) }, 'health: concurrency.live is not exactly 0'],
    [{ healthText: health({ concurrency: { live: '0', live_with_unexpired_lease: 0 } }) }, 'health: concurrency.live is not exactly 0'],
    [{ healthText: health({ admission: { halted: false } }) }, 'health: admissions are not halted'],
    [{ phoneMachinesText: JSON.stringify([{ state: 'started' }]) }, 'project-hello-phone-voice: 1 machine(s) not stopped'],
    [{ voiceMachinesText: '[]' }, 'project-hello-voice: no machines listed'],
    [{ voiceMachinesText: 'Error: not authorized' }, 'project-hello-voice: not a machines JSON list'],
    [{ assessmentsIdle: undefined }, 'assessments: queued and in-flight assessment jobs not attested idle (--assessments-idle yes)'],
  ];
  for (const [patch, error] of cases) assert.ok(gateCheck({ ...good, ...patch }).errors.includes(error), error);
});

check('validate accepts only tested states: all-on, all-off or ONE tabled surgical-OFF state', () => {
  const allOnVoice = profile('all-on', 'voice');
  const allOnApi = profile('all-on', 'api');
  // Bundle review S11: both of these break no dependency rule, yet were never tested.
  let multi = allOnVoice;
  for (const name of ['PHONE_SAARAS_V4', 'PHONE_STT_FINAL_METRICS', 'PHONE_BULBUL_V4', 'PHONE_CARRIER_CALLBACK_GUARD',
    'PHONE_INTERRUPTED_CREDIT_GUARD', 'PHONE_STALE_REPLY_CANCEL', 'PHONE_REPEAT_PRESENCE_REPAIR',
    'PHONE_ESSENTIAL_ANSWER_REPAIR', 'PHONE_GENERAL_FOLLOWUPS', 'PHONE_SUSTAINED_SPEECH_YIELD',
    'PHONE_ANSWER_ASSEMBLY',
    'PHONE_EARLY_ANSWER_MAPPING',
    'PHONE_MISSED_ANSWER_REPAIR',
    'PHONE_DOUBT_PART_ASK',
    'PHONE_AUTO_QUESTION_PARTS',
    'PHONE_CANDIDATE_QNA_HOLD',
  ]) multi = multi.replace(`${name}=on`, `${name}=off`);
  const untested = 'untested_state: not all-on, all-off or one tabled surgical-OFF state';
  assert.ok(validatePair(multi, allOnApi, { contract }).errors.includes(untested));
  let masterOnly = allOnVoice;
  for (const name of voiceChildren) masterOnly = masterOnly.replace(`${name}=on`, `${name}=off`);
  let apiMasterOnly = allOnApi;
  for (const c of contract.apps.api.children) apiMasterOnly = apiMasterOnly.replace(`${c.name}=on`, `${c.name}=off`);
  assert.ok(validatePair(masterOnly, apiMasterOnly, { contract }).errors.includes(untested));
  // Every generated target still validates.
  for (const target of ['all-on', 'all-off', ...voiceChildren.map((n) => `surgical-off:${n}`)]) {
    assert.deepEqual(validatePair(profile(target, 'voice'), profile(target, 'api'), { contract }).errors, [], target);
  }
});

check('Fly commands stage both apps then deploy each once, with complete profiles', () => {
  const commands = flyCommands('all-off', contract);
  assert.equal(commands.length, 4);
  assert.match(commands[0], /^fly secrets set --stage PHONE_M036_BUNDLE=off .* -a project-hello-phone-voice$/);
  assert.equal(commands[1], 'fly secrets deploy -a project-hello-phone-voice');
  assert.equal(commands[2], 'fly secrets set --stage PHONE_M036_BUNDLE=off PHONE_SCORE_STT_AWARE=off PHONE_DATED_ROLE_FACTS=off PHONE_SCORE_CARRIED_ANSWERS=off -a project-hello-api');
  assert.equal(commands[3], 'fly secrets deploy -a project-hello-api');
  for (const name of voiceChildren) assert.ok(commands[0].includes(` ${name}=off`), name);
  assert.ok(!commands.join('\n').includes('PHONE_M036_SIMULATION'));
});

check('simulator arms are the baseline, the bundle, master-off and only SUPPORTED surgical states', () => {
  const arms = simulatorProfiles(contract);
  assert.deepEqual(arms.off, { PHONE_M036_BUNDLE: 'off' });
  assert.equal(Object.keys(arms).length, 3 + voiceChildren.length);
  assert.ok(Object.values(arms.on).every((v) => v === 'on'));
  assert.equal(arms['master-off-children-on'].PHONE_M036_BUNDLE, 'off');
  const s02 = arms['surgical-off-phone-watchdog-speech-pause'];
  for (const name of ['PHONE_WATCHDOG_SPEECH_PAUSE', 'PHONE_STALE_REPLY_CANCEL', 'PHONE_STREAMED_TAIL_RECOVERY',
    'PHONE_DELIVERED_QNA_CLOSE', 'PHONE_SUSTAINED_SPEECH_YIELD', 'PHONE_SPEECH_ADMISSION']) {
    assert.equal(s02[name], 'off', name);
  }
  assert.equal(s02.PHONE_REPEAT_PRESENCE_REPAIR, 'on');
  for (const [label, arm] of Object.entries(arms)) {
    assert.ok(Object.values(arm).every((v) => v === 'on' || v === 'off'), label);
    assert.ok(!('PHONE_M036_SIMULATION' in arm), label);
  }
});

// M036 S13: PHONE_FOLLOWUP_WORDING's one supported rollback state.
const VOICE_ROLLBACK_WORDING = '0da0-8145-b80b-55eb'; // pinned in tests/test_m036_followup_wording.py
const ROLLBACK = 'rollback:PHONE_FOLLOWUP_WORDING';

check('the S13 wording rollback is the all-on pair plus PHONE_FOLLOWUP_WORDING=fixed, and validates', () => {
  assert.deepEqual(contract.apps.voice.configRollback,
    { PHONE_FOLLOWUP_WORDING: 'fixed', PHONE_RECONNECT_PROBES: 'none', PHONE_AUTO_PARTS_READING: 'model',
      PHONE_AUTO_PARTS_CONFLICT_HOLD: 'off', PHONE_INTEREST_CHECK: 'off',
      PHONE_CONSENT_AVAILABILITY: 'off', PHONE_BOT_TYPE_OPENERS: 'off' });
  const voice = profile(ROLLBACK, 'voice');
  assert.equal(voice, `${profile('all-on', 'voice')}PHONE_FOLLOWUP_WORDING=fixed\n`);
  assert.equal(profile(ROLLBACK, 'api'), profile('all-on', 'api'));
  const result = validatePair(voice, profile(ROLLBACK, 'api'), { contract });
  assert.deepEqual(result.errors, []);
  assert.ok(Object.values(result.voice.effective).every(Boolean));
  assert.equal(result.voice.fingerprint, VOICE_ROLLBACK_WORDING);
  assert.notEqual(VOICE_ROLLBACK_WORDING, VOICE_ALL_ON);
  // The default value, named or unset, is the all-on state.
  const named = validatePair(`${profile('all-on', 'voice')}PHONE_FOLLOWUP_WORDING=model\n`, profile('all-on', 'api'), { contract, expect: 'all-on' });
  assert.deepEqual(named.errors, []);
  assert.equal(named.voice.fingerprint, VOICE_ALL_ON);
  assert.deepEqual(validatePair(voice, profile('all-on', 'api'), { contract, expect: 'all-on' }).errors, []);
});

check('fixed wording is refused outside its tabled rollback state; other values stay owner-pinned', () => {
  const untested = 'untested_state: not all-on, all-off or one tabled surgical-OFF state';
  const fixed = 'PHONE_FOLLOWUP_WORDING=fixed\n';
  for (const target of ['all-off', ...voiceChildren.map((n) => `surgical-off:${n}`)]) {
    const result = validatePair(profile(target, 'voice') + fixed, profile(target, 'api'), { contract });
    assert.ok(result.errors.includes(untested), target);
  }
  const parse = (text) => parseProfile(text, { app: 'voice', contract }).errors;
  assert.deepEqual(parse('PHONE_FOLLOWUP_WORDING=model\n'), []);
  assert.deepEqual(parse(fixed), []);
  for (const value of ['FIXED', 'garbage', '']) {
    assert.deepEqual(parse(`PHONE_FOLLOWUP_WORDING=${value}\n`), ['PHONE_FOLLOWUP_WORDING: owner-pinned value changed'], value);
  }
  // A rollback value exists only for the tabled values (PHONE_FOLLOWUP_WORDING, PHONE_RECONNECT_PROBES).
  assert.deepEqual(parse('PHONE_SPEECH_YIELD_SEC=fixed\n'), ['PHONE_SPEECH_YIELD_SEC: owner-pinned value changed']);
});

check('the rollback target has Fly commands, a simulator arm and a repository check', () => {
  const commands = flyCommands(ROLLBACK, contract);
  assert.equal(commands.length, 4);
  assert.ok(commands[0].endsWith(' PHONE_FOLLOWUP_WORDING=fixed -a project-hello-phone-voice'), commands[0]);
  assert.deepEqual(commands.slice(1), flyCommands('all-on', contract).slice(1));
  assert.deepEqual(simulatorRollbackProfiles(contract), {
    'rollback-phone-followup-wording': { ...simulatorProfiles(contract).on, PHONE_FOLLOWUP_WORDING: 'fixed' },
    'rollback-phone-reconnect-probes': { ...simulatorProfiles(contract).on, PHONE_RECONNECT_PROBES: 'none' },
    'rollback-phone-auto-parts-reading': { ...simulatorProfiles(contract).on, PHONE_AUTO_PARTS_READING: 'model' },
    'rollback-phone-auto-parts-conflict-hold': { ...simulatorProfiles(contract).on, PHONE_AUTO_PARTS_CONFLICT_HOLD: 'off' },
    'rollback-phone-interest-check': { ...simulatorProfiles(contract).on, PHONE_INTEREST_CHECK: 'off' },
    'rollback-phone-consent-availability': { ...simulatorProfiles(contract).on, PHONE_CONSENT_AVAILABILITY: 'off' },
    'rollback-phone-bot-type-openers': { ...simulatorProfiles(contract).on, PHONE_BOT_TYPE_OPENERS: 'off' },
  });
  const broken = { ...contract, apps: { ...contract.apps, voice: { ...contract.apps.voice,
    configRollback: { PHONE_NOT_A_CONFIG_VALUE: 'x' } } } };
  assert.deepEqual(configRollbackErrors(broken), ['voice: configRollback PHONE_NOT_A_CONFIG_VALUE is not a config value']);
  assert.deepEqual(configRollbackErrors(contract), []);
  assert.throws(() => targetProfiles('rollback:PHONE_SPEECH_YIELD_SEC', contract), /no rollback value/);
});

// M036 lane L: PHONE_RECONNECT_PROBES's one supported rollback state (no new
// S07 / S13 probe on a resumed leg; a never-dropped call is unchanged).
const VOICE_ROLLBACK_RECONNECT = '8015-cb0e-cae3-c555';
const ROLLBACK_RECONNECT = 'rollback:PHONE_RECONNECT_PROBES';

check('the reconnect-probe rollback is the all-on pair plus PHONE_RECONNECT_PROBES=none, and validates', () => {
  const voice = profile(ROLLBACK_RECONNECT, 'voice');
  assert.equal(voice, `${profile('all-on', 'voice')}PHONE_RECONNECT_PROBES=none\n`);
  assert.equal(profile(ROLLBACK_RECONNECT, 'api'), profile('all-on', 'api'));
  const result = validatePair(voice, profile(ROLLBACK_RECONNECT, 'api'), { contract });
  assert.deepEqual(result.errors, []);
  assert.ok(Object.values(result.voice.effective).every(Boolean));
  assert.equal(result.voice.fingerprint, VOICE_ROLLBACK_RECONNECT);
  for (const other of [VOICE_ALL_ON, VOICE_ALL_OFF, VOICE_ROLLBACK_WORDING]) assert.notEqual(VOICE_ROLLBACK_RECONNECT, other);
  // The default value, named, is the all-on state.
  const named = validatePair(`${profile('all-on', 'voice')}PHONE_RECONNECT_PROBES=fresh\n`, profile('all-on', 'api'), { contract, expect: 'all-on' });
  assert.deepEqual(named.errors, []);
  assert.equal(named.voice.fingerprint, VOICE_ALL_ON);
});

check('none is refused outside its tabled rollback state, and both rollback values together are untested', () => {
  const untested = 'untested_state: not all-on, all-off or one tabled surgical-OFF state';
  const none = 'PHONE_RECONNECT_PROBES=none\n';
  for (const target of ['all-off', ...voiceChildren.map((n) => `surgical-off:${n}`)]) {
    const result = validatePair(profile(target, 'voice') + none, profile(target, 'api'), { contract });
    assert.ok(result.errors.includes(untested), target);
  }
  const both = validatePair(`${profile(ROLLBACK, 'voice')}${none}`, profile('all-on', 'api'), { contract });
  assert.ok(both.errors.includes(untested));
  const parse = (text) => parseProfile(text, { app: 'voice', contract }).errors;
  assert.deepEqual(parse('PHONE_RECONNECT_PROBES=fresh\n'), []);
  assert.deepEqual(parse(none), []);
  for (const value of ['NONE', 'off', 'garbage', '']) {
    assert.deepEqual(parse(`PHONE_RECONNECT_PROBES=${value}\n`), ['PHONE_RECONNECT_PROBES: owner-pinned value changed'], value);
  }
  const commands = flyCommands(ROLLBACK_RECONNECT, contract);
  assert.ok(commands[0].endsWith(' PHONE_RECONNECT_PROBES=none -a project-hello-phone-voice'), commands[0]);
  assert.deepEqual(commands.slice(1), flyCommands('all-on', contract).slice(1));
});

// M036 S27 code-first (2026-12-08): PHONE_AUTO_PARTS_READING's one supported
// rollback state ("model": a turn the code reader cannot tell takes the one
// reading; the code still decides every other turn).
const VOICE_ROLLBACK_READING = '2700-8372-90c2-813e';

check('the auto-parts reading rollback is the all-on pair plus PHONE_AUTO_PARTS_READING=model, and validates', () => {
  const target = 'rollback:PHONE_AUTO_PARTS_READING';
  const voice = profile(target, 'voice');
  assert.equal(voice, `${profile('all-on', 'voice')}PHONE_AUTO_PARTS_READING=model
`);
  const result = validatePair(voice, profile(target, 'api'), { contract });
  assert.deepEqual(result.errors, []);
  assert.equal(result.voice.fingerprint, VOICE_ROLLBACK_READING);
  for (const other of [VOICE_ALL_ON, VOICE_ALL_OFF, VOICE_ROLLBACK_WORDING, VOICE_ROLLBACK_RECONNECT]) {
    assert.notEqual(VOICE_ROLLBACK_READING, other);
  }
  const named = validatePair(`${profile('all-on', 'voice')}PHONE_AUTO_PARTS_READING=code
`, profile('all-on', 'api'), { contract, expect: 'all-on' });
  assert.deepEqual(named.errors, []);
  assert.equal(named.voice.fingerprint, VOICE_ALL_ON);
  const parse = (text) => parseProfile(text, { app: 'voice', contract }).errors;
  for (const value of ['MODEL', 'off', '']) {
    assert.deepEqual(parse(`PHONE_AUTO_PARTS_READING=${value}
`), ['PHONE_AUTO_PARTS_READING: owner-pinned value changed'], value);
  }
});

// M036 S27 code-first D3 (K4): the résumé-conflict hold has its own rollback.
const VOICE_ROLLBACK_CONFLICT_HOLD = 'af51-142d-1503-2228';

check('the conflict-hold rollback is the all-on pair plus PHONE_AUTO_PARTS_CONFLICT_HOLD=off, and validates', () => {
  const target = 'rollback:PHONE_AUTO_PARTS_CONFLICT_HOLD';
  const voice = profile(target, 'voice');
  assert.equal(voice, `${profile('all-on', 'voice')}PHONE_AUTO_PARTS_CONFLICT_HOLD=off
`);
  const result = validatePair(voice, profile(target, 'api'), { contract });
  assert.deepEqual(result.errors, []);
  assert.equal(result.voice.fingerprint, VOICE_ROLLBACK_CONFLICT_HOLD);
  for (const other of [VOICE_ALL_ON, VOICE_ALL_OFF, VOICE_ROLLBACK_READING]) assert.notEqual(VOICE_ROLLBACK_CONFLICT_HOLD, other);
  const named = validatePair(`${profile('all-on', 'voice')}PHONE_AUTO_PARTS_CONFLICT_HOLD=on
`, profile('all-on', 'api'), { contract, expect: 'all-on' });
  assert.deepEqual(named.errors, []);
  assert.equal(named.voice.fingerprint, VOICE_ALL_ON);
});

// The opening interest check: its worker switch has its own rollback (no agent gets it).
check('the interest-check rollback is the all-on pair plus PHONE_INTEREST_CHECK=off, and validates', () => {
  const target = 'rollback:PHONE_INTEREST_CHECK';
  const voice = profile(target, 'voice');
  assert.equal(voice, `${profile('all-on', 'voice')}PHONE_INTEREST_CHECK=off
`);
  const result = validatePair(voice, profile(target, 'api'), { contract });
  assert.deepEqual(result.errors, []);
  assert.equal(result.voice.fingerprint, 'f238-4b05-044d-0969');
});

// Addendum 1 W2: the availability consent line has its own rollback (today's line on every call).
check('the consent-availability rollback is the all-on pair plus PHONE_CONSENT_AVAILABILITY=off, and validates', () => {
  const target = 'rollback:PHONE_CONSENT_AVAILABILITY';
  const voice = profile(target, 'voice');
  assert.equal(voice, `${profile('all-on', 'voice')}PHONE_CONSENT_AVAILABILITY=off
`);
  const result = validatePair(voice, profile(target, 'api'), { contract });
  assert.deepEqual(result.errors, []);
  assert.equal(result.voice.fingerprint, '5ac1-efd7-4e7f-f7be');
});

// 0169 phone bot types: the warm / reactivation openers have their own rollback
// (a warm or reactivation agent gets today's call; cold is not affected).
check('the bot-type openers rollback is the all-on pair plus PHONE_BOT_TYPE_OPENERS=off, and validates', () => {
  const target = 'rollback:PHONE_BOT_TYPE_OPENERS';
  const voice = profile(target, 'voice');
  assert.equal(voice, `${profile('all-on', 'voice')}PHONE_BOT_TYPE_OPENERS=off
`);
  const result = validatePair(voice, profile(target, 'api'), { contract });
  assert.deepEqual(result.errors, []);
  assert.equal(result.voice.fingerprint, '09af-37e6-4b0a-442d');
  assert.notEqual(result.voice.fingerprint, VOICE_ALL_ON);
});

check('the launch state surgical-off:PHONE_SCORE_CARRIED_ANSWERS is supported: voice all-on, API carried answers off', () => {
  const target = 'surgical-off:PHONE_SCORE_CARRIED_ANSWERS';
  assert.equal(profile(target, 'voice'), profile('all-on', 'voice'));
  const api = profile(target, 'api');
  assert.ok(api.includes('PHONE_SCORE_CARRIED_ANSWERS=off\n'));
  assert.ok(api.includes('PHONE_SCORE_STT_AWARE=on\n') && api.includes('PHONE_DATED_ROLE_FACTS=on\n'));
  const result = validatePair(profile(target, 'voice'), api, { contract });
  assert.deepEqual(result.errors, []);
  assert.equal(result.voice.fingerprint, VOICE_ALL_ON);
  assert.equal(result.api.fingerprint, '453a-1278-1963-4237');
});

check('the bundle runbook is plain text and its rollback commands name real paths', () => {
  const runbook = readFileSync(new URL('../docs/runbooks/phone-m036-bundle.md', import.meta.url), 'utf8');
  // eslint-disable-next-line no-control-regex
  const control = runbook.match(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g) ?? [];
  assert.deepEqual(control, [], 'no control characters (a lost backslash such as \\v or \\a)');
  for (const app of ['voice', 'api']) {
    assert.ok(runbook.includes(`--target ${ROLLBACK} --out "$p\\${app}.env"`), app);
    assert.ok(runbook.includes(`--target ${ROLLBACK_RECONNECT} --out "$p\\${app}.env"`), app);
  }
  assert.ok(runbook.includes('--voice "$p\\voice.env" --api "$p\\api.env"'));
  assert.ok(!runbook.includes('plus `fixed` by hand, or any surgical state plus `fixed`, is refused'));
  // The sentence the runbook states: all-on plus fixed by hand IS the rollback state.
  const byHand = `${profile('all-on', 'voice')}PHONE_FOLLOWUP_WORDING=fixed\n`;
  assert.deepEqual(validatePair(byHand, profile('all-on', 'api'), { contract }).errors, []);
});

check('the CLI writes profiles outside the repository and exits by contract', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'm036-profile-'));
  try {
    const out = [];
    const stdout = { write: (text) => out.push(text) };
    assert.equal(main(['generate', '--app', 'voice', '--target', 'all-on', '--out', path.join(dir, 'v.env')], { stdout }), 0);
    assert.equal(main(['generate', '--app', 'api', '--target', 'all-on', '--out', path.join(dir, 'a.env')], { stdout }), 0);
    assert.equal(readFileSync(path.join(dir, 'v.env'), 'utf8'), profile('all-on', 'voice'));
    assert.equal(main(['validate', '--voice', path.join(dir, 'v.env'), '--api', path.join(dir, 'a.env'), '--expect', 'all-on'], { stdout }), 0);
    writeFileSync(path.join(dir, 'bad.env'), 'PHONE_M036_BUNDLE=on\n');
    assert.equal(main(['validate', '--voice', path.join(dir, 'bad.env'), '--api', path.join(dir, 'a.env')], { stdout }), 1);
    assert.equal(main(['gate', '--health', path.join(dir, 'absent.json'), '--phone-machines', path.join(dir, 'absent.json'),
      '--voice-machines', path.join(dir, 'absent.json')], { stdout }), 1);
    assert.throws(() => main(['generate', '--app', 'voice'], { stdout }), /--target is required/);
    assert.throws(() => main(['nope'], { stdout }), /command must be/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// M036 S24 + S25: the launch target on the production profile and its two
// single-switch rollbacks are named tabled states, each tested and pinned.
check('the S24 + S25 launch states validate, are pinned, and nothing else multi-off does', () => {
  const pinned = {
    // M036 S26: the S24 + S25 states keep their meaning (S26 off); launch-s26-on
    // is the same launch profile with S26 on (its rollback is launch-s24-s25-on).
    // M036 S27: every earlier state keeps its meaning with S27 off; launch-s27-on
    // is launch-s26-on with S27 on (its rollback is launch-s26-on).
    // M036 S28 (M061): every earlier state keeps its meaning with S28 off;
    // launch-s28-on is launch-s27-on with S28 on (its rollback is launch-s27-on).
    'launch-s24-s25-on': ['7f2d-d2e2-2f97-38f1', '453a-1278-1963-4237',
      ['PHONE_BULBUL_V4', 'PHONE_DOUBT_PART_ASK', 'PHONE_AUTO_QUESTION_PARTS', 'PHONE_CANDIDATE_QNA_HOLD'],
      ['PHONE_SCORE_CARRIED_ANSWERS']],
    'launch-s25-off': ['17bd-28aa-66d7-438a', '453a-1278-1963-4237',
      ['PHONE_BULBUL_V4', 'PHONE_CASUAL_ACKS', 'PHONE_DOUBT_PART_ASK', 'PHONE_AUTO_QUESTION_PARTS',
        'PHONE_CANDIDATE_QNA_HOLD'],
      ['PHONE_SCORE_CARRIED_ANSWERS']],
    'launch-s24-s25-off': ['7168-2358-71ad-1176', '453a-1278-1963-4237',
      ['PHONE_BULBUL_V4', 'PHONE_MISSED_ANSWER_REPAIR', 'PHONE_CASUAL_ACKS', 'PHONE_DOUBT_PART_ASK',
        'PHONE_AUTO_QUESTION_PARTS', 'PHONE_CANDIDATE_QNA_HOLD'],
      ['PHONE_SCORE_CARRIED_ANSWERS']],
    'launch-s26-on': ['0ec7-71e7-8c46-e8d5', '453a-1278-1963-4237',
      ['PHONE_BULBUL_V4', 'PHONE_AUTO_QUESTION_PARTS', 'PHONE_CANDIDATE_QNA_HOLD'], ['PHONE_SCORE_CARRIED_ANSWERS']],
    'launch-s27-on': ['e282-a78e-b122-d1ff', '453a-1278-1963-4237',
      ['PHONE_BULBUL_V4', 'PHONE_CANDIDATE_QNA_HOLD'], ['PHONE_SCORE_CARRIED_ANSWERS']],
    'launch-s28-on': ['50df-42c8-c88f-d275', '453a-1278-1963-4237',
      ['PHONE_BULBUL_V4'], ['PHONE_SCORE_CARRIED_ANSWERS']],
  };
  assert.deepEqual(Object.keys(contract.tabledStates).sort(), Object.keys(pinned).sort());
  for (const [name, [voiceFp, apiFp, voiceOff, apiOff]] of Object.entries(pinned)) {
    const target = `state:${name}`;
    const result = validatePair(profile(target, 'voice'), profile(target, 'api'), { contract });
    assert.deepEqual(result.errors, [], name);
    assert.equal(fingerprint(targetProfiles(target, contract).voice, { app: 'voice', contract }), voiceFp, name);
    assert.equal(fingerprint(targetProfiles(target, contract).api, { app: 'api', contract }), apiFp, name);
    const off = (app) => [...targetProfiles(target, contract)[app]].filter(([n, v]) => n !== contract.master && v === 'off')
      .map(([n]) => n).sort();
    assert.deepEqual(off('voice'), [...voiceOff].sort(), name);
    assert.deepEqual(off('api'), [...apiOff].sort(), name);
    assert.ok(flyCommands(target, contract).length === 4, name);
  }
  // The S28 launch target is the same voice profile as surgical-off:PHONE_BULBUL_V4
  // (M036 S28: before S28 this held for launch-s27-on, which now keeps S28 off).
  assert.equal(profile('state:launch-s28-on', 'voice'), profile('surgical-off:PHONE_BULBUL_V4', 'voice'));
  assert.equal(profile('state:launch-s27-on', 'voice'),
    profile('state:launch-s28-on', 'voice').replace('PHONE_CANDIDATE_QNA_HOLD=on', 'PHONE_CANDIDATE_QNA_HOLD=off'));
  assert.equal(profile('state:launch-s26-on', 'voice'),
    profile('state:launch-s27-on', 'voice').replace('PHONE_AUTO_QUESTION_PARTS=on', 'PHONE_AUTO_QUESTION_PARTS=off'));
  assert.equal(profile('state:launch-s24-s25-on', 'voice'),
    profile('state:launch-s26-on', 'voice').replace('PHONE_DOUBT_PART_ASK=on', 'PHONE_DOUBT_PART_ASK=off'));
  // A multi-off mix that is not tabled is still refused.
  let untabled = profile('all-on', 'voice');
  // M036 S26 rides S24 and S27 rides S26, so they go off with it (no dependency rule broken); S28 off too.
  for (const name of ['PHONE_BULBUL_V4', 'PHONE_MISSED_ANSWER_REPAIR', 'PHONE_DOUBT_PART_ASK', 'PHONE_AUTO_QUESTION_PARTS',
    'PHONE_CANDIDATE_QNA_HOLD']) untabled = untabled.replace(`${name}=on`, `${name}=off`);
  assert.ok(validatePair(untabled, profile('state:launch-s24-s25-on', 'api'), { contract }).errors
    .includes('untested_state: not all-on, all-off or one tabled surgical-OFF state'));
  // The S25 rollback with the API all-on (not the launch API state) is not tabled either.
  assert.ok(validatePair(profile('state:launch-s25-off', 'voice'), profile('all-on', 'api'), { contract }).errors
    .includes('untested_state: not all-on, all-off or one tabled surgical-OFF state'));
});

if (failures) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log('m036-release-profile: all checks passed');
