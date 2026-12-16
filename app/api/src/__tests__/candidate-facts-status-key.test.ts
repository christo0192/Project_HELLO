/**
 * M045 S9: the display status key is ONE implementation in two byte-identical copies (the API and
 * the web build separately). This test fails the moment the copies differ by one byte, and runs the
 * cases the web tests too (status-key.cases.json, in the web folder) against the API's copy.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  addedAtOf,
  candidateStatusKeyOf,
  isInFlightShellOf,
  VIEWER_VISIBLE_PHONE_REASONS,
  viewerPhoneStateReason,
} from '../lib/candidate-facts/status-key.js';
import { PHONE_PROGRESS_REASON_ALLOWLIST, phoneProgressFields } from '../lib/candidate-phone-progress.js';

const api = fileURLToPath(new URL('../lib/candidate-facts/status-key.ts', import.meta.url));
const web = fileURLToPath(new URL('../../../web/src/components/talent/status-key.ts', import.meta.url));
const casesFile = fileURLToPath(new URL('../../../web/src/components/talent/status-key.cases.json', import.meta.url));

describe('the two copies of status-key.ts', () => {
  it('are byte-identical', () => {
    const a = readFileSync(api);
    const b = readFileSync(web);
    expect(a.length).toBeGreaterThan(1000);
    expect(a.equals(b), 'app/api/src/lib/candidate-facts/status-key.ts and app/web/src/components/talent/status-key.ts differ: copy one over the other').toBe(true);
  });

  it('import nothing (so each compiles alone in its package)', () => {
    expect(readFileSync(api, 'utf8')).not.toMatch(/^\s*import\s/m);
  });

  it('the web page derives its key from its copy', () => {
    const status = readFileSync(fileURLToPath(new URL('../../../web/src/components/talent/status.ts', import.meta.url)), 'utf8');
    expect(status).toContain("import { candidateStatusKeyParts } from './status-key';");
    expect(status).toContain('const { key, raw, settled, phoneKey } = candidateStatusKeyParts(c);');
    expect(status).not.toMatch(/SETTLED_CANDIDATE_STATUSES|PHONE_TERMINAL_DISPLAY_KEY/);
  });
});

describe('the shared cases, against the API copy', () => {
  const { cases } = JSON.parse(readFileSync(casesFile, 'utf8')) as {
    cases: Array<{ status: string | null; phone_state: string | null; phone_state_reason: string | null; key: string; viewer_key: string }>;
  };

  it('has the cases', () => {
    expect(cases.length).toBeGreaterThanOrEqual(30);
  });

  it.each(cases.map((c) => [`${String(c.status)} / ${String(c.phone_state)} / ${String(c.phone_state_reason)}`, c] as const))('%s', (_l, c) => {
    expect(candidateStatusKeyOf(c)).toBe(c.key);
    expect(candidateStatusKeyOf({ ...c, phone_state_reason: viewerPhoneStateReason(c.phone_state_reason) })).toBe(c.viewer_key);
  });

  it('0208: a stage-conflict cycle reads stage_conflict for viewers too; no other reason reaches a viewer', () => {
    expect([...VIEWER_VISIBLE_PHONE_REASONS]).toEqual(['stage_conflict']);
    expect(viewerPhoneStateReason('stage_conflict')).toBe('stage_conflict');
    for (const r of ['pre_consent_hangup_limit', 'screening_abandoned', 'hr_cancelled', '', null, undefined, 42]) {
      expect(viewerPhoneStateReason(r)).toBeNull();
    }
    // Every viewer-visible reason is an allowlisted one, and the list's viewer redaction keeps it.
    for (const r of VIEWER_VISIBLE_PHONE_REASONS) expect(PHONE_PROGRESS_REASON_ALLOWLIST as readonly string[]).toContain(r);
    const progress = new Map([
      ['c1', { dial_count: 0, phone_state: 'cancelled' as const, phone_state_reason: 'stage_conflict', last_dialed_at: null }],
      ['c2', { dial_count: 1, phone_state: 'cancelled' as const, phone_state_reason: 'hr_cancelled', last_dialed_at: null }],
    ]);
    expect(phoneProgressFields(progress, 'c1', 'viewer').phone_state_reason).toBe('stage_conflict');
    expect(phoneProgressFields(progress, 'c1', null).phone_state_reason).toBe('stage_conflict');
    expect(phoneProgressFields(progress, 'c2', 'viewer').phone_state_reason).toBeNull();
    expect(phoneProgressFields(progress, 'c2', 'interviewer').phone_state_reason).toBe('hr_cancelled');
  });

  it('the date added: created_at as given whenever it is a time, null otherwise (no status rule)', () => {
    expect(addedAtOf('2026-11-20T00:00:00Z')).toBe('2026-11-20T00:00:00Z');
    // PostgREST sends microseconds and an offset: kept as sent, the SQL reads the same instant.
    expect(addedAtOf('2026-11-20T10:00:00.123456+00:00')).toBe('2026-11-20T10:00:00.123456+00:00');
    for (const bad of ['not a date', '', null, undefined, 1_763_600_000_000, {}]) expect(addedAtOf(bad)).toBeNull();
  });

  it('arriving shell: no name and a resume in progress or a phone intake', () => {
    expect(isInFlightShellOf({ name: null, resume_review: 'processing', intake_type: 'resume_parsing' })).toBe(true);
    expect(isInFlightShellOf({ name: ' ', resume_review: null, intake_type: 'phone_parsing' })).toBe(true);
    expect(isInFlightShellOf({ name: 'A', resume_review: 'processing', intake_type: 'phone_parsing' })).toBe(false);
    expect(isInFlightShellOf({ name: null, resume_review: 'ready', intake_type: 'resume_parsing' })).toBe(false);
  });
});
