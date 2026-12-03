#!/usr/bin/env node
// M036 S11: operator release / rollback profile tool for the phone bundle.
//
// Offline only: it reads the committed contract (config/m036-bundle-profile.json),
// profile files and saved command outputs; it never calls Fly, the API, a
// database or a provider, and never prints a secret (profiles may hold only
// the bundle's non-secret switches and configuration values).
//
//   node scripts/m036-release-profile.mjs table
//   node scripts/m036-release-profile.mjs check-repo
//   node scripts/m036-release-profile.mjs generate --app voice|api --target all-on|all-off|surgical-off:<NAME>|rollback:<VALUE NAME>|state:<TABLED NAME> [--out FILE]
//   node scripts/m036-release-profile.mjs fingerprint --app voice|api --profile FILE
//   node scripts/m036-release-profile.mjs validate --voice FILE --api FILE [--expect all-on|all-off|supported]
//   node scripts/m036-release-profile.mjs gate --health FILE --phone-machines FILE --voice-machines FILE --assessments-idle yes
//   node scripts/m036-release-profile.mjs commands --target all-on|all-off|surgical-off:<NAME>|state:<TABLED NAME>
//   node scripts/m036-release-profile.mjs sim-profiles --out FILE   (S12 simulator --profiles arms)
//   node scripts/m036-release-profile.mjs sim-rollback-profiles --out FILE   (config-value rollback arms)
//
// Exit codes: 0 ok, 1 refused (fail closed), 2 usage.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function loadContract(root = ROOT) {
  return JSON.parse(readFileSync(path.join(root, 'config/m036-bundle-profile.json'), 'utf8'));
}

export const switchOn = (value) => typeof value === 'string' && value.trim().toLowerCase() === 'on';

function appContract(contract, app) {
  const config = contract.apps?.[app];
  if (!config) throw new UsageError(`unknown app ${app}`);
  return config;
}

class UsageError extends Error {}

/** Strict parse of a KEY=VALUE profile. Unknown names, duplicates, non on/off
 * switches, test-only switches and changed owner-pinned values are errors. A
 * configuration value may also carry its one tabled rollback value
 * (`configRollback`, M036 S13); `validatePair` accepts that value only in its
 * own `rollback:<NAME>` state. */
export function parseProfile(text, { app, contract }) {
  const config = appContract(contract, app);
  const switches = new Set([contract.master, ...config.children.map((c) => c.name)]);
  const settings = new Map(Object.entries(config.config ?? {}));
  const rollback = config.configRollback ?? {};
  const values = new Map();
  const errors = [];
  for (const [index, raw] of text.replace(/^﻿/, '').split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
    if (!match) { errors.push(`line ${index + 1}: not a NAME=value assignment`); continue; }
    const [, name, rawValue] = match;
    const value = rawValue.trim().replace(/^(["'])(.*)\1$/, '$2');
    if (values.has(name)) { errors.push(`${name}: duplicate`); continue; }
    if ((contract.testOnly ?? []).includes(name)) {
      errors.push(`${name}: test-only switch is never part of a target profile`);
      continue;
    }
    if (switches.has(name)) {
      if (!/^(?:on|off)$/i.test(value)) errors.push(`${name}: must be on or off`);
      values.set(name, value.toLowerCase());
    } else if (settings.has(name)) {
      if (value !== settings.get(name) && !(Object.hasOwn(rollback, name) && value === rollback[name])) {
        errors.push(`${name}: owner-pinned value changed`);
      }
      values.set(name, value);
    } else {
      errors.push(`${name}: not a ${app} bundle variable`);
    }
  }
  return { values, errors };
}

function ruleId(children, child, prerequisite) {
  const slice = new Map(children.map((c) => [c.name, c.slice.toLowerCase()]));
  return `${child.slice.toLowerCase()}_requires_${slice.get(prerequisite)}`;
}

/** Requested / effective state of one app profile and its dependency violations. */
export function evaluate(values, { app, contract }) {
  const config = appContract(contract, app);
  const master = switchOn(values.get(contract.master));
  const requested = Object.fromEntries(config.children.map((c) => [c.name, switchOn(values.get(c.name))]));
  const effective = {};
  for (const child of config.children) {
    effective[child.name] = master && requested[child.name]
      && child.requires.every((name) => master && requested[name]);
  }
  const violations = [];
  if (master) {
    for (const child of config.children) {
      if (!requested[child.name]) continue;
      for (const prerequisite of [...child.requires, ...child.profileRequires]) {
        if (!requested[prerequisite]) violations.push(ruleId(config.children, child, prerequisite));
      }
    }
  }
  return { app, master, requested, effective, violations, fingerprint: fingerprint(values, { app, contract }) };
}

/** Same canonical text and grouping as phone_m036_bundle.fingerprint (voice)
 * and phoneBundleApiFingerprint (API). */
export function fingerprint(values, { app, contract }) {
  const config = appContract(contract, app);
  const flag = (name) => `${name}=${switchOn(values.get(name)) ? 'on' : 'off'}`;
  const lines = [flag(contract.master), ...config.children.map((c) => flag(c.name))];
  if (app === 'voice') {
    for (const [name, fallback] of Object.entries(config.config ?? {})) {
      // Default only when UNSET: a set-but-empty value is recorded as empty
      // (the worker treats it as an invalid profile), matching the worker.
      lines.push(`${name}=${values.has(name) ? String(values.get(name)).trim() : fallback}`);
    }
  } else {
    lines.push(`SCORER_POLICY=${contract.scorerPolicyVersion}`);
  }
  const digest = createHash('sha256').update(`${lines.sort().join('\n')}\n`).digest('hex').slice(0, 16);
  return digest.match(/.{4}/g).join('-');
}

/** The children a dependency-safe surgical OFF of `name` turns off (transitive). */
export function surgicalClosure(name, { app, contract }) {
  const children = appContract(contract, app).children;
  if (!children.some((c) => c.name === name)) throw new UsageError(`${name} is not a ${app} child`);
  const off = [name];
  let changed = true;
  while (changed) {
    changed = false;
    for (const child of children) {
      if (off.includes(child.name)) continue;
      if ([...child.requires, ...child.profileRequires].some((p) => off.includes(p))) {
        off.push(child.name);
        changed = true;
      }
    }
  }
  return off;
}

/** Target profiles for BOTH apps. A surgical target names one child of either
 * app; the cross-app pair closes over both apps. A `rollback:<NAME>` target is
 * the complete bundle (all-on) with one configuration value set to its tabled
 * rollback value (M036 S13: PHONE_FOLLOWUP_WORDING=fixed). A `state:<NAME>`
 * target is one of the contract's named `tabledStates` (M036 S24 + S25: the
 * launch profile and its single-switch rollbacks): the complete bundle with
 * the listed children off in each app, each closed over its dependents. */
export function targetProfiles(target, contract) {
  const voice = appContract(contract, 'voice').children.map((c) => c.name);
  const api = appContract(contract, 'api').children.map((c) => c.name);
  const build = (names, offSet, master) => new Map([[contract.master, master ? 'on' : 'off'],
    ...names.map((n) => [n, master && !offSet.has(n) ? 'on' : 'off'])]);
  if (target === 'all-on') return { voice: build(voice, new Set(), true), api: build(api, new Set(), true) };
  if (target === 'all-off') return { voice: build(voice, new Set(), false), api: build(api, new Set(), false) };
  const rollback = /^rollback:([A-Z][A-Z0-9_]*)$/.exec(target ?? '');
  if (rollback) {
    const value = appContract(contract, 'voice').configRollback?.[rollback[1]];
    if (value === undefined) throw new UsageError(`${rollback[1]} has no rollback value`);
    const profiles = { voice: build(voice, new Set(), true), api: build(api, new Set(), true) };
    profiles.voice.set(rollback[1], value);
    return profiles;
  }
  const tabled = /^state:([a-z0-9][a-z0-9-]*)$/.exec(target ?? '');
  if (tabled) {
    const state = (contract.tabledStates ?? {})[tabled[1]];
    if (!state) throw new UsageError(`${tabled[1]} is not a tabled state`);
    const closeOver = (names, app) => new Set(names.flatMap((n) => surgicalClosure(n, { app, contract })));
    return { voice: build(voice, closeOver(state.voice ?? [], 'voice'), true),
      api: build(api, closeOver(state.api ?? [], 'api'), true) };
  }
  const match = /^surgical-off:([A-Z][A-Z0-9_]*)$/.exec(target ?? '');
  if (!match) throw new UsageError('target must be all-on, all-off, surgical-off:<NAME>, rollback:<NAME> or state:<NAME>');
  const name = match[1];
  const offVoice = new Set(voice.includes(name) ? surgicalClosure(name, { app: 'voice', contract }) : []);
  const offApi = new Set(api.includes(name) ? surgicalClosure(name, { app: 'api', contract }) : []);
  if (!offVoice.size && !offApi.size) throw new UsageError(`${name} is not a bundle child`);
  // The cross-app pair: either side off turns the other side's pair off.
  let changed = true;
  while (changed) {
    changed = false;
    for (const pair of contract.crossApp ?? []) {
      const pairOff = offVoice.has(pair.voice) || offApi.has(pair.api);
      if (!pairOff) continue;
      for (const n of offVoice.has(pair.voice) ? [] : surgicalClosure(pair.voice, { app: 'voice', contract })) {
        offVoice.add(n); changed = true;
      }
      for (const n of offApi.has(pair.api) ? [] : surgicalClosure(pair.api, { app: 'api', contract })) {
        offApi.add(n); changed = true;
      }
    }
  }
  return { voice: build(voice, offVoice, true), api: build(api, offApi, true) };
}

export function renderProfile(values) {
  return [...values].map(([name, value]) => `${name}=${value}`).join('\n') + '\n';
}

/** Validate both app profiles together (the operator transaction's pre-apply check). */
export function validatePair(voiceText, apiText, { contract, expect = 'supported' }) {
  const voiceParsed = parseProfile(voiceText, { app: 'voice', contract });
  const apiParsed = parseProfile(apiText, { app: 'api', contract });
  const errors = [...voiceParsed.errors.map((e) => `voice: ${e}`), ...apiParsed.errors.map((e) => `api: ${e}`)];
  for (const [app, parsed] of [['voice', voiceParsed], ['api', apiParsed]]) {
    const required = [contract.master, ...appContract(contract, app).children.map((c) => c.name)];
    for (const name of required) if (!parsed.values.has(name)) errors.push(`${app}: ${name} missing (a complete profile names every switch)`);
  }
  const voice = evaluate(voiceParsed.values, { app: 'voice', contract });
  const api = evaluate(apiParsed.values, { app: 'api', contract });
  errors.push(...voice.violations.map((v) => `voice: dependency ${v}`), ...api.violations.map((v) => `api: dependency ${v}`));
  for (const pair of contract.crossApp ?? []) {
    if (voice.effective[pair.voice] !== api.effective[pair.api]) errors.push(`cross-app: ${pair.rule} broken`);
  }
  const all = (result, value) => result.master === value
    && Object.values(result.requested).every((v) => v === value);
  if (expect === 'supported' && !errors.length) {
    // Only the tested states: all-on, all-off, or exactly one tabled
    // surgical-OFF state (both apps). A hand-edited multi-child-off profile
    // breaks no rule but was never tested, so it is refused here.
    // M036 S13: a configuration value at its rollback value belongs to its
    // own `rollback:<NAME>` state only (every other state needs the pinned
    // value or leaves it unset).
    const rollbackValues = appContract(contract, 'voice').configRollback ?? {};
    const matches = (target) => {
      const profiles = targetProfiles(target, contract);
      const configOk = Object.entries(rollbackValues).every(([name, value]) =>
        (profiles.voice.get(name) === value) === (voiceParsed.values.get(name) === value));
      return configOk && ['voice', 'api'].every((app) => {
        const parsed = app === 'voice' ? voiceParsed : apiParsed;
        return [...profiles[app]].every(([name, value]) => parsed.values.get(name) === value);
      });
    };
    const children = [...appContract(contract, 'voice').children, ...appContract(contract, 'api').children];
    const targets = ['all-on', 'all-off', ...children.map((c) => `surgical-off:${c.name}`),
      ...Object.keys(rollbackValues).map((name) => `rollback:${name}`),
      ...Object.keys(contract.tabledStates ?? {}).map((name) => `state:${name}`)];
    const supported = targets.find((target) => matches(target));
    if (!supported) errors.push('untested_state: not all-on, all-off or one tabled surgical-OFF state');
  }
  if (expect === 'all-on' && !(all(voice, true) && all(api, true))) errors.push('expected the complete bundle ON in both apps');
  if (expect === 'all-off' && !(all(voice, false) && all(api, false))) errors.push('expected the bundle OFF in both apps');
  if (!['supported', 'all-on', 'all-off'].includes(expect)) throw new UsageError('expect must be supported, all-on or all-off');
  return { ok: errors.length === 0, errors, voice, api };
}

/** Windows PowerShell 5.1 `Out-File -Encoding utf8` writes a UTF-8 BOM. */
const stripBom = (text) => String(text ?? '').replace(/^﻿/, '');

/** Today's IST calendar date (YYYY-MM-DD) at `nowMs`. */
export function istDate(nowMs) {
  return new Date(nowMs + 330 * 60 * 1000).toISOString().slice(0, 10);
}

/** A gate input older than this (seconds, by file mtime) is stale. */
export const GATE_MAX_INPUT_AGE_SEC = 600;

/** The live-call gate before any change: fails closed on anything but a fresh,
 * authenticated health body with zero live calls and an operator_pause halt
 * whose control row is present, today's IST date, every machine of both voice
 * apps stopped, every input saved within the last 10 minutes, and assessments
 * attested idle. */
export function gateCheck({ healthText, phoneMachinesText, voiceMachinesText, assessmentsIdle,
  nowMs = Date.now(), inputAgesSec = null }) {
  const errors = [];
  let health;
  try { health = JSON.parse(stripBom(healthText)); } catch { errors.push('health: not a JSON health body (missing or 401 fails closed)'); }
  if (health) {
    if (health.ok !== true) errors.push('health: ok is not true');
    const c = health.concurrency;
    if (!c || c.live !== 0) errors.push('health: concurrency.live is not exactly 0');
    if (!c || c.live_with_unexpired_lease !== 0) errors.push('health: concurrency.live_with_unexpired_lease is not exactly 0');
    if (!health.admission || health.admission.halted !== true) errors.push('health: admissions are not halted');
    if (!health.admission || health.admission.control_present !== true) errors.push('health: admission control row not present (an unreadable halt is not a halt)');
    if (!health.admission || health.admission.halt_reason !== 'operator_pause') errors.push('health: halt_reason is not operator_pause');
    if (!health.window || health.window.ist_date !== istDate(nowMs)) errors.push("health: window.ist_date is not today's IST date (stale health body)");
  }
  if (inputAgesSec) {
    for (const [label, age] of Object.entries(inputAgesSec)) {
      if (!(typeof age === 'number' && age >= 0 && age <= GATE_MAX_INPUT_AGE_SEC)) {
        errors.push(`${label}: saved more than ${GATE_MAX_INPUT_AGE_SEC / 60} minutes ago (re-read it now)`);
      }
    }
  }
  for (const [label, text] of [['project-hello-phone-voice', phoneMachinesText], ['project-hello-voice', voiceMachinesText]]) {
    let machines;
    try { machines = JSON.parse(stripBom(text)); } catch { errors.push(`${label}: not a machines JSON list`); continue; }
    if (!Array.isArray(machines) || machines.length === 0) { errors.push(`${label}: no machines listed`); continue; }
    const running = machines.filter((m) => !m || m.state !== 'stopped').length;
    if (running) errors.push(`${label}: ${running} machine(s) not stopped`);
  }
  if (assessmentsIdle !== 'yes') errors.push('assessments: queued and in-flight assessment jobs not attested idle (--assessments-idle yes)');
  return { ok: errors.length === 0, errors };
}

/** Exact Fly commands for a target, both apps. Secrets override the manifests'
 * [env] "off" pins; staging then one deploy per app avoids a half-applied app. */
export function flyCommands(target, contract) {
  const profiles = targetProfiles(target, contract);
  const commands = [];
  for (const app of ['voice', 'api']) {
    const flyApp = appContract(contract, app).flyApp;
    const pairs = [...profiles[app]].map(([name, value]) => `${name}=${value}`).join(' ');
    commands.push(`fly secrets set --stage ${pairs} -a ${flyApp}`);
    commands.push(`fly secrets deploy -a ${flyApp}`);
  }
  return commands;
}

/** S12 simulator target arms (voice only): baseline, the complete bundle,
 * master OFF with every child ON, and every SUPPORTED surgical-OFF state (the
 * simulator's own --surgical-off turns one child off alone, which for S01, S02
 * and S06 is not a supported state). */
export function simulatorProfiles(contract) {
  const voice = appContract(contract, 'voice').children.map((c) => c.name);
  const arms = {
    off: { [contract.master]: 'off' },
    on: Object.fromEntries(targetProfiles('all-on', contract).voice),
    'master-off-children-on': { [contract.master]: 'off', ...Object.fromEntries(voice.map((n) => [n, 'on'])) },
  };
  for (const name of voice) {
    arms[`surgical-off-${name.toLowerCase().replace(/_/g, '-')}`] =
      Object.fromEntries(targetProfiles(`surgical-off:${name}`, contract).voice);
  }
  return arms;
}

/** Config-value rollback arms (voice only): the complete bundle with one
 * configuration value at its rollback value. Kept apart from
 * `simulatorProfiles`, whose arms are on/off switches only. */
export function simulatorRollbackProfiles(contract) {
  const arms = {};
  for (const name of Object.keys(appContract(contract, 'voice').configRollback ?? {})) {
    arms[`rollback-${name.toLowerCase().replace(/_/g, '-')}`] =
      Object.fromEntries(targetProfiles(`rollback:${name}`, contract).voice);
  }
  return arms;
}

/** Every tabled state names only its own app's children (M036 S24 + S25). */
export function tabledStateErrors(contract) {
  const errors = [];
  for (const [name, state] of Object.entries(contract.tabledStates ?? {})) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) errors.push(`tabled state ${name}: bad name`);
    for (const app of ['voice', 'api']) {
      const known = new Set(appContract(contract, app).children.map((c) => c.name));
      for (const child of state[app] ?? []) {
        if (!known.has(child)) errors.push(`tabled state ${name}: ${child} is not a ${app} child`);
      }
    }
  }
  return errors;
}

/** Every `configRollback` name must be one of the app's configuration values. */
export function configRollbackErrors(contract) {
  const errors = [];
  for (const app of ['voice', 'api']) {
    const config = appContract(contract, app);
    for (const name of Object.keys(config.configRollback ?? {})) {
      if (!Object.hasOwn(config.config ?? {}, name)) errors.push(`${app}: configRollback ${name} is not a config value`);
    }
  }
  return errors;
}

/** Repository self-check: the contract matches the schema, examples and manifests. */
export function checkRepo(root = ROOT) {
  const contract = loadContract(root);
  const schema = JSON.parse(readFileSync(path.join(root, 'config/environment.schema.json'), 'utf8'));
  const read = (relative) => readFileSync(path.join(root, relative), 'utf8');
  const errors = [];
  const components = { voice: 'voice-livekit', api: 'api' };
  const examples = { voice: 'app/voice-livekit/.env.example', api: 'app/api/.env.example' };
  for (const app of ['voice', 'api']) {
    const config = appContract(contract, app);
    const declared = schema.components[components[app]].variables;
    const example = read(examples[app]);
    const manifest = read(config.manifest);
    for (const name of [contract.master, ...config.children.map((c) => c.name)]) {
      if (!declared[name]) errors.push(`${app}: ${name} not declared in the schema`);
      if ((example.match(new RegExp(`^${name}=off$`, 'gm')) ?? []).length !== 1) errors.push(`${app}: ${name}=off not once in ${examples[app]}`);
      const pinned = (manifest.match(new RegExp(`^\\s*${name}\\s*=\\s*"off"\\s*$`, 'gm')) ?? []).length;
      if (app === 'voice' && pinned !== 1) errors.push(`voice: ${name} not pinned "off" once in ${config.manifest}`);
      if (app === 'api' && new RegExp(`\\b${name}\\s*=`).test(manifest)) errors.push(`api: ${name} must stay out of ${config.manifest} (code default off)`);
    }
    for (const [name, value] of Object.entries(config.config ?? {})) {
      if (!declared[name]) errors.push(`${app}: ${name} not declared in the schema`);
      if ((manifest.match(new RegExp(`^\\s*${name}\\s*=\\s*"${value}"\\s*$`, 'gm')) ?? []).length !== 1) errors.push(`${app}: ${name} not pinned "${value}" in ${config.manifest}`);
    }
  }
  const browser = read('app/voice-livekit/fly.toml');
  for (const name of [contract.master, ...contract.apps.voice.children.map((c) => c.name)]) {
    if (browser.includes(name)) errors.push(`browser manifest app/voice-livekit/fly.toml names ${name}`);
  }
  errors.push(...configRollbackErrors(contract));
  errors.push(...tabledStateErrors(contract));
  const voiceSchema = schema.components['voice-livekit'].variables;
  for (const child of contract.apps.api.children) {
    if (!contract.apps.voice.children.some((c) => c.name === child.name) && voiceSchema[child.name]) {
      errors.push(`voice: API-only ${child.name} declared in the voice schema`);
    }
  }
  return { ok: errors.length === 0, errors };
}

function table(contract) {
  const rows = ['| App | Child | Slice | Requires (in code) | Requires (profile) |', '|---|---|---|---|---|'];
  for (const app of ['voice', 'api']) {
    for (const c of contract.apps[app].children) {
      rows.push(`| ${app} | ${c.name} | ${c.slice} | ${c.requires.join(', ') || '-'} | ${c.profileRequires.join(', ') || '-'} |`);
    }
  }
  for (const pair of contract.crossApp ?? []) rows.push(`| both | ${pair.voice} <-> ${pair.api} | pair | - | ${pair.rule} |`);
  return rows.join('\n');
}

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${argv[i]} needs a value`);
      out[argv[i].slice(2)] = value;
      i += 1;
    } else out._.push(argv[i]);
  }
  return out;
}

export function main(argv, { stdout = process.stdout, root = ROOT } = {}) {
  const opts = args(argv);
  const contract = loadContract(root);
  const print = (value) => stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`);
  const need = (...names) => { for (const n of names) if (!opts[n]) throw new UsageError(`--${n} is required`); };
  switch (opts._[0]) {
    case 'table': print(table(contract)); return 0;
    case 'check-repo': { const r = checkRepo(root); print(r); return r.ok ? 0 : 1; }
    case 'generate': {
      need('app', 'target');
      const text = renderProfile(targetProfiles(opts.target, contract)[opts.app] ?? (() => { throw new UsageError('app must be voice or api'); })());
      if (opts.out) {
        mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
        writeFileSync(opts.out, text, 'utf8');
        print({ written: path.resolve(opts.out), fingerprint: fingerprint(parseProfile(text, { app: opts.app, contract }).values, { app: opts.app, contract }) });
      } else stdout.write(text);
      return 0;
    }
    case 'fingerprint': {
      need('app', 'profile');
      const parsed = parseProfile(readFileSync(opts.profile, 'utf8'), { app: opts.app, contract });
      if (parsed.errors.length) { print({ ok: false, errors: parsed.errors }); return 1; }
      print({ ok: true, app: opts.app, fingerprint: fingerprint(parsed.values, { app: opts.app, contract }) });
      return 0;
    }
    case 'validate': {
      need('voice', 'api');
      const r = validatePair(readFileSync(opts.voice, 'utf8'), readFileSync(opts.api, 'utf8'), { contract, expect: opts.expect ?? 'supported' });
      print({ ok: r.ok, errors: r.errors,
        voice: { fingerprint: r.voice.fingerprint, master: r.voice.master, effective: r.voice.effective },
        api: { fingerprint: r.api.fingerprint, master: r.api.master, effective: r.api.effective } });
      return r.ok ? 0 : 1;
    }
    case 'gate': {
      need('health', 'phone-machines', 'voice-machines');
      const readOrEmpty = (file) => { try { return readFileSync(file, 'utf8'); } catch { return ''; } };
      const ageOf = (file) => { try { return (Date.now() - statSync(file).mtimeMs) / 1000; } catch { return null; } };
      const r = gateCheck({ healthText: readOrEmpty(opts.health), phoneMachinesText: readOrEmpty(opts['phone-machines']),
        voiceMachinesText: readOrEmpty(opts['voice-machines']), assessmentsIdle: opts['assessments-idle'],
        inputAgesSec: { health: ageOf(opts.health), 'phone-machines': ageOf(opts['phone-machines']),
          'voice-machines': ageOf(opts['voice-machines']) } });
      print(r);
      return r.ok ? 0 : 1;
    }
    case 'commands': need('target'); print(flyCommands(opts.target, contract).join('\n')); return 0;
    case 'sim-profiles': {
      need('out');
      const arms = simulatorProfiles(contract);
      mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
      writeFileSync(opts.out, `${JSON.stringify(arms, null, 2)}\n`, 'utf8');
      print({ written: path.resolve(opts.out), arms: Object.keys(arms).length });
      return 0;
    }
    case 'sim-rollback-profiles': {
      need('out');
      const arms = simulatorRollbackProfiles(contract);
      mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
      writeFileSync(opts.out, `${JSON.stringify(arms, null, 2)}\n`, 'utf8');
      print({ written: path.resolve(opts.out), arms: Object.keys(arms).length });
      return 0;
    }
    default: throw new UsageError('command must be table, check-repo, generate, fingerprint, validate, gate, commands, sim-profiles or sim-rollback-profiles');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    if (error instanceof UsageError) { process.stderr.write(`usage: ${error.message}\n`); process.exitCode = 2; }
    else throw error;
  }
}
