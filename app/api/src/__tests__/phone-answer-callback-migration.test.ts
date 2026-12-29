/**
 * 0113 — phone answer gate and callback-leg detach (M009 / S02, PR-B), shape
 * and harness registration, asserted against the migration TEXT.
 *
 * WHY THIS EXISTS (B0): 0113 redeclares four functions whose newest bodies
 * live in 0095 (apply_phone_event, finalize_phone_partial_sessions), 0073
 * (confirm_candidate_voice_callback) and 0045 (sweep_phone_stranded_sessions).
 * If 0113 is not the FIRST entry in PHONE_MIGRATIONS, every extractor keeps
 * reading the superseded bodies and the drift tests go blind to E4/E6. And if
 * 0113 ever redeclares something outside that set, it silently reverts a body
 * another migration (PR-A's 0112 above all) owns.
 *
 * Behaviour is proven in app/supabase/tests/policy_tests.sql; text is not
 * execution.
 */
import { describe, it, expect } from 'vitest';
import { basename } from 'node:path';

import {
  MIGRATION_0073,
  MIGRATION_0112,
  MIGRATION_0113,
  MIGRATION_0113_PATH,
  PHONE_MIGRATIONS,
} from './support/phone-migration.js';

// Normalised to LF so a Windows (CRLF) checkout reads the same as CI.
const M0113 = MIGRATION_0113.replace(/\r\n/g, '\n');

/** The only functions 0113 may redeclare (plan B0/B1/B3). */
const OWNED = [
  'apply_phone_event',
  'confirm_candidate_voice_callback',
  'finalize_phone_partial_sessions',
  'sweep_phone_stranded_sessions',
] as const;

describe('0113 — harness registration', () => {
  const idx = (name: string): number => PHONE_MIGRATIONS.findIndex((m) => m.name === name);

  it('is the newest entry after 0130, 0125 and 0114, ahead of every migration whose body it lifts', () => {
    // 0114 (M009 PR-C) re-lifts apply_phone_event, finalize and sweep FROM
    // 0113, 0125 (M013 S02) re-lifts finalize from 0114, and 0130 (M017)
    // re-lifts admit and ensure from 0114, so those three sit first; 0113
    // stays directly behind them.
    // 0168 (the interest check) re-lifts apply_phone_event from 0114, and
    // 0195 (the pre-consent hang-up cap) re-lifts it again from 0168.
    // 0199 (the dial limit) re-lifts admit_phone_attempt from 0130, so it sits first.
    // 0208 (cold / warm routing) re-lifts admit and ensure from 0199 / 0130, so it sits first.
    // 0212 (one person on a new job) re-lifts ensure from 0208, so it sits first.
    // 0215 (the 1,500-character job description) re-declares get_phone_assessment_state, so it sits first.
    // 0246 (WhatsApp call booking) re-declares schedule_phone_appointment and the appointment source CHECK, so it sits first.
    // 0252 (M064, the rejection rule) re-declares apply_phone_event, so it sits first.
    // 0254 (the opt-out said before consent) re-declares apply_phone_event, so it sits third.
    // 0255 (the put-back of a booked call) re-declares abandon_phone_attempt_infra, so it sits second.
    // 0256 (a candidate calls in) re-declares eight phone bodies plus marked blocks, so it sits first.
    // 0265 and 0266 (a caller's own time) re-declare schedule_phone_appointment and confirm_candidate_voice_callback from
    // 0257 plus marked blocks, so they sit first.
    // 0268 (a call the candidate asks for on WhatsApp) re-declares admit, the due row and the re-screen with marked places, so it sits first.
    // 0269 (no call straight back after a hang-up) re-declares several of these bodies plus marked blocks, so it sits first.
    expect(PHONE_MIGRATIONS[0].name).toBe('0269');
    expect(PHONE_MIGRATIONS[1].name).toBe('0268');
    expect(PHONE_MIGRATIONS[2].name).toBe('0266');
    expect(PHONE_MIGRATIONS[3].name).toBe('0265');
    expect(PHONE_MIGRATIONS[4].name).toBe('0257');
    expect(PHONE_MIGRATIONS[5].name).toBe('0256');
    expect(PHONE_MIGRATIONS[6].name).toBe('0255');
    expect(PHONE_MIGRATIONS[7].name).toBe('0254');
    expect(PHONE_MIGRATIONS[8].name).toBe('0252');
    expect(PHONE_MIGRATIONS[9].name).toBe('0246');
    expect(PHONE_MIGRATIONS[10].name).toBe('0215');
    expect(PHONE_MIGRATIONS[11].name).toBe('0212');
    expect(PHONE_MIGRATIONS[12].name).toBe('0208');
    expect(PHONE_MIGRATIONS[13].name).toBe('0199');
    expect(PHONE_MIGRATIONS[14].name).toBe('0195');
    expect(PHONE_MIGRATIONS[15].name).toBe('0168');
    expect(PHONE_MIGRATIONS[16].name).toBe('0130');
    expect(PHONE_MIGRATIONS[17].name).toBe('0125');
    expect(PHONE_MIGRATIONS[18].name).toBe('0114');
    expect(PHONE_MIGRATIONS[19].name).toBe('0113');
    for (const older of ['0112', '0095', '0073', '0045']) {
      expect(idx(older), `${older} is not registered`).toBeGreaterThan(-1);
      expect(idx('0113'), older).toBeLessThan(idx(older));
    }
  });

  it('registers 0073, the newest confirm body before 0113, ahead of 0068', () => {
    expect(MIGRATION_0073).toContain(
      'create or replace function screening_v2.confirm_candidate_voice_callback(',
    );
    expect(idx('0073')).toBeLessThan(idx('0068'));
  });
});

describe('0113 — file shape', () => {
  it('has a CI-legal migration filename', () => {
    expect(basename(MIGRATION_0113_PATH)).toMatch(/^\d{4}_[a-z0-9_]+\.sql$/);
  });

  it('ends by reloading the PostgREST schema cache', () => {
    expect(M0113.trimEnd().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });

  it('redeclares only the four functions it owns', () => {
    const declared = [...M0113.matchAll(/create or replace function screening_v2\.(\w+)\(/gi)].map(
      (m) => m[1],
    );
    for (const name of declared) expect(OWNED, name).toContain(name);
    expect(new Set(declared).size, 'a function redeclared twice').toBe(declared.length);
  });

  it("does not take over anything PR-A's 0112 owns", () => {
    const owned0112 = [...MIGRATION_0112.matchAll(/create or replace function screening_v2\.(\w+)\(/g)].map(
      (m) => m[1],
    );
    expect(owned0112.length).toBeGreaterThan(0);
    for (const name of owned0112) {
      expect(M0113, name).not.toContain(`function screening_v2.${name}(`);
    }
    // Index shape is PR-A's (E1); 0113 must not touch it.
    expect(M0113).not.toMatch(/\b(drop|create)\s+(unique\s+)?index\b/i);
  });
});
