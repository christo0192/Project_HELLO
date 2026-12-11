/**
 * M045 S9: the display status key is ONE implementation in two byte-identical copies (the API and
 * the web build separately). This test fails the moment the copies differ by one byte, and runs the
 * cases the web tests too (status-key.cases.json, in the web folder) against the API's copy.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { candidateStatusKeyOf, isInFlightShellOf, waitingSinceOf } from '../lib/candidate-facts/status-key.js';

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
    expect(candidateStatusKeyOf({ ...c, phone_state_reason: null })).toBe(c.viewer_key);
  });

  it('waiting since: created_at while the key waits, null otherwise', () => {
    for (const key of ['new', 'queued', 'screening', 'screened']) expect(waitingSinceOf(key, '2026-11-20T00:00:00Z')).toBe('2026-11-20T00:00:00Z');
    for (const key of ['advanced', 'rejected', 'consent_declined', 'abandoned_no_answer', 'phone_failed', 'screening_abandoned']) {
      expect(waitingSinceOf(key, '2026-11-20T00:00:00Z')).toBeNull();
    }
    expect(waitingSinceOf('new', 'not a date')).toBeNull();
  });

  it('arriving shell: no name and a resume in progress or a phone intake', () => {
    expect(isInFlightShellOf({ name: null, resume_review: 'processing', intake_type: 'resume_parsing' })).toBe(true);
    expect(isInFlightShellOf({ name: ' ', resume_review: null, intake_type: 'phone_parsing' })).toBe(true);
    expect(isInFlightShellOf({ name: 'A', resume_review: 'processing', intake_type: 'phone_parsing' })).toBe(false);
    expect(isInFlightShellOf({ name: null, resume_review: 'ready', intake_type: 'resume_parsing' })).toBe(false);
  });
});
