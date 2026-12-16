/**
 * M042 part B slice S1: the partner invitation store (store.ts, PartnerInvitationStore) against a
 * fake Supabase client.
 *
 * Proves: each method calls exactly ONE function of migration 0166 (0167 for the mail release, slice
 * S3) with exactly that function's
 * parameter names (read from the migration text), maps every closed answer to a closed
 * TypeScript answer, turns any status or code it does not know into `unexpected`, re-throws a
 * PostgREST error as one fixed message (no text, value or address of the error), and never
 * returns an address.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';
import {
  createSupabasePartnerInvitationStore,
  START_INVITATION_REFUSALS,
  type PartnerInvitationStore,
} from '../integrations/ashby-partner/store.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const MIGRATION = ['0166_hiku_partner_invitations.sql', '0167_hiku_book_start.sql']
  .map((f) => readFileSync(path.join(REPO, 'app/supabase/migrations', f), 'utf8'))
  .join('\n')
  .replace(/\r\n/g, '\n');

/** The parameter names of one function of 0166, in declaration order. */
function sqlParams(fn: string): string[] {
  const start = MIGRATION.indexOf(`create or replace function screening_v2.${fn}(`);
  expect(start, fn).toBeGreaterThan(-1);
  const head = MIGRATION.slice(start, MIGRATION.indexOf(') returns', start));
  return [...head.matchAll(/\b(p_\w+)\s+(?:uuid|text\[\]|text|timestamptz|boolean|integer)/g)].map((m) => m[1]!);
}

interface Call { fn: string; args: Record<string, unknown> }

function fakeClient(answer: unknown, error: unknown = null) {
  const calls: Call[] = [];
  const client = {
    rpc: async (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args });
      return { data: answer, error };
    },
  } as unknown as SupabaseClient;
  return { calls, store: createSupabasePartnerInvitationStore(client) };
}

const A = '7f166000-0000-4000-8000-000000000001';
const B = '7f166000-0000-4000-8000-000000000002';
const C = '7f166000-0000-4000-8000-000000000003';
const NOW = '2045-09-05T06:00:00.000Z';
const ADDRESS = 'invited.person@example.invalid';
const HEX = 'a'.repeat(64);

const START_ARGS = {
  connectionId: A,
  assessmentTypeId: B,
  applicationId: C,
  candidateExternalId: 'ashby-cand-1',
  jobId: 'job-1',
  jobName: 'Inside Sales Associate',
  requestDigest: HEX,
  candidateName: 'Test Candidate',
  candidateEmail: 'Invited.Person@example.invalid',
  inviteEmail: ADDRESS,
  suppressionHmacs: [HEX, 'b'.repeat(64)],
  inviteId: A,
  r1Enabled: true,
  now: NOW,
};

type Invocation = [string, (s: PartnerInvitationStore) => Promise<unknown>];
const INVOCATIONS: Invocation[] = [
  ['partner_start_r1_invitation', (s) => s.startR1Invitation(START_ARGS)],
  ['partner_r1_bookable', (s) => s.isR1Bookable(A, C, NOW)],
  ['partner_r1_invitation_match', (s) => s.matchInvitation(A, 1, ADDRESS, NOW)],
  ['partner_r1_person_check', (s) => s.personCheck(A, NOW)],
  ['partner_mail_claim', (s) => s.claimMail(A, NOW)],
  ['partner_mail_settle', (s) => s.settleMail({ outboxId: A, status: 'sent', failureCode: null, provider: 'fake', messageId: 'm-1', now: NOW })],
  ['partner_mail_release', (s) => s.releaseMail(A, NOW)],
  ['partner_mail_resend', (s) => s.resendMail(A, B, true, NOW)],
  ['partner_expire_invitations', (s) => s.expireInvitations(NOW, 100)],
  ['partner_reconcile_book_assessments', (s) => s.reconcileBookAssessments(NOW, 200)],
  ['partner_assessment_view', (s) => s.readAssessmentView(A, B)],
];

describe('PartnerInvitationStore: one 0166 function per method, with its exact parameters', () => {
  it.each(INVOCATIONS)('%s', async (fn, invoke) => {
    const { calls, store } = fakeClient({ status: 'invalid_request' });
    await invoke(store);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.fn).toBe(fn);
    expect(Object.keys(calls[0]!.args).sort()).toEqual(sqlParams(fn).sort());
  });

  it('passes the start through unchanged: the invitation address, both suppression keys and the link id', async () => {
    const { calls, store } = fakeClient({ status: 'invalid_request' });
    await store.startR1Invitation(START_ARGS);
    expect(calls[0]!.args).toMatchObject({
      p_invite_email: ADDRESS,
      p_candidate_email: 'Invited.Person@example.invalid',
      p_suppression_hmacs: [HEX, 'b'.repeat(64)],
      p_invite_id: A,
      p_r1_enabled: true,
      p_now: NOW,
    });
  });

  it.each(INVOCATIONS)('%s: a PostgREST error becomes one fixed message without the error text', async (_fn, invoke) => {
    const { store } = fakeClient(null, { message: `duplicate key for ${ADDRESS}`, details: ADDRESS });
    const err = await invoke(store).then(() => null, (e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toMatch(/^ashby_partner_[a-z_]+_rpc_error$/);
    expect(err!.message).not.toContain('@');
  });

  it.each(INVOCATIONS)('%s: an answer it does not know is unexpected (never passed through)', async (_fn, invoke) => {
    const { store } = fakeClient({ status: 'something_new', email: ADDRESS });
    const out = await invoke(store);
    if (typeof out === 'boolean') {
      expect(out).toBe(false);
    } else {
      expect(out).toEqual({ status: 'unexpected' });
    }
  });
});

describe('startR1Invitation', () => {
  it('maps ok, with the origin and the deadline (no mode is 0166\'s answer: hiku)', async () => {
    const { store } = fakeClient({
      status: 'ok', assessment_id: A, candidate_id: B, origin: 'home_link', outbox_id: C, invite_expires_at: NOW,
    });
    expect(await store.startR1Invitation(START_ARGS)).toEqual({
      status: 'ok', assessmentId: A, candidateId: B, origin: 'home_link', outboxId: C, inviteExpiresAt: NOW, inviteMailBy: 'hiku',
    });
  });

  it('an ok without its ids, or with an unknown origin, is unexpected', async () => {
    expect(await fakeClient({ status: 'ok', assessment_id: A }).store.startR1Invitation(START_ARGS)).toEqual({ status: 'unexpected' });
    expect(await fakeClient({
      status: 'ok', assessment_id: A, candidate_id: B, origin: 'elsewhere', outbox_id: C, invite_expires_at: NOW,
    }).store.startR1Invitation(START_ARGS)).toEqual({ status: 'unexpected' });
  });

  it('maps replay with its id', async () => {
    expect(await fakeClient({ status: 'replay', assessment_id: A }).store.startR1Invitation(START_ARGS))
      .toEqual({ status: 'replay', assessmentId: A, inviteMailBy: 'hiku' });
  });

  it.each([...START_INVITATION_REFUSALS])('maps the refusal %s', async (code) => {
    expect(await fakeClient({ status: code }).store.startR1Invitation(START_ARGS)).toEqual({ status: code });
  });

  it('every refusal code the migration writes is listed (and capacity_exhausted is not a refusal)', () => {
    const fn = MIGRATION.slice(MIGRATION.indexOf('create or replace function screening_v2.partner_start_r1_invitation('),
      MIGRATION.indexOf('comment on function screening_v2.partner_start_r1_invitation('));
    const written = new Set([...fn.matchAll(/jsonb_build_object\('status', '([a-z_]+)'/g)].map((m) => m[1]!));
    for (const code of written) {
      if (code === 'ok' || code === 'replay') continue;
      expect(START_INVITATION_REFUSALS as readonly string[], code).toContain(code);
    }
    expect(START_INVITATION_REFUSALS as readonly string[]).not.toContain('capacity_exhausted');
  });
});

describe('matchInvitation, personCheck, isR1Bookable', () => {
  it('match: ok with the candidate and application; the closed codes; nothing else', async () => {
    expect(await fakeClient({ status: 'ok', candidate_id: A, application_id: C }).store.matchInvitation(A, 1, ADDRESS, NOW))
      .toEqual({ status: 'ok', candidateId: A, applicationId: C });
    for (const status of ['already_booked', 'not_found', 'invalid_request'] as const) {
      expect(await fakeClient({ status }).store.matchInvitation(A, 1, ADDRESS, NOW)).toEqual({ status });
    }
    expect(await fakeClient({ status: 'ok' }).store.matchInvitation(A, 1, ADDRESS, NOW)).toEqual({ status: 'unexpected' });
  });

  it('person check: eligible, each refusal code, an unknown code is unexpected', async () => {
    expect(await fakeClient({ status: 'eligible' }).store.personCheck(A, NOW)).toEqual({ status: 'eligible' });
    for (const code of ['application_unknown', 'dsar_hold', 'candidate_ineligible', 'already_booked', 'r1_completed'] as const) {
      expect(await fakeClient({ status: 'refused', code }).store.personCheck(A, NOW)).toEqual({ status: 'refused', code });
    }
    expect(await fakeClient({ status: 'refused', code: 'brand_new' }).store.personCheck(A, NOW)).toEqual({ status: 'unexpected' });
    expect(await fakeClient({ status: 'invalid_request', field: 'candidate_id' }).store.personCheck(A, NOW))
      .toEqual({ status: 'invalid_request' });
  });

  it('bookable is true only for a literal true', async () => {
    expect(await fakeClient(true).store.isR1Bookable(A, C, NOW)).toBe(true);
    expect(await fakeClient(false).store.isR1Bookable(A, C, NOW)).toBe(false);
    expect(await fakeClient('true').store.isR1Bookable(A, C, NOW)).toBe(false);
    expect(await fakeClient(null).store.isR1Bookable(A, C, NOW)).toBe(false);
  });
});

describe('the mail worker and the operator', () => {
  const CLAIM_OK = {
    status: 'ok', outbox_id: A, assessment_id: B, connection_id: C, purpose: 'invite', seq: 1, attempts: 1,
    origin: 'partner', invite_generation: 1, invite_expires_at: NOW, address_sent_24h: 0, sent_today_ist: 7,
  };

  it('claim ok maps ids, codes and the two counts', async () => {
    expect(await fakeClient(CLAIM_OK).store.claimMail(A, NOW)).toEqual({
      status: 'ok', outboxId: A, assessmentId: B, connectionId: C, purpose: 'invite', seq: 1, attempts: 1,
      origin: 'partner', inviteGeneration: 1, inviteExpiresAt: NOW, addressSent24h: 0, sentTodayIst: 7,
    });
  });

  it('claim ok with a missing count is unexpected (a limit is never guessed)', async () => {
    const { sent_today_ist: _drop, ...rest } = CLAIM_OK;
    expect(await fakeClient(rest).store.claimMail(A, NOW)).toEqual({ status: 'unexpected' });
  });

  it('claim: the closed codes, and already_settled with its outbox status', async () => {
    for (const status of ['skipped', 'outcome_unknown', 'retry_exhausted', 'not_found', 'invalid_request'] as const) {
      expect(await fakeClient({ status }).store.claimMail(A, NOW)).toEqual({ status });
    }
    expect(await fakeClient({ status: 'already_settled', outbox_status: 'sent' }).store.claimMail(A, NOW))
      .toEqual({ status: 'already_settled', outboxStatus: 'sent' });
    expect(await fakeClient({ status: 'already_settled', outbox_status: 'lost' }).store.claimMail(A, NOW))
      .toEqual({ status: 'unexpected' });
  });

  it('settle: ok and not_sending with the outbox status; the closed codes', async () => {
    const args = { outboxId: A, status: 'failed' as const, failureCode: 'provider_rejected', provider: 'fake' as const, messageId: null, now: NOW };
    expect(await fakeClient({ status: 'ok', outbox_status: 'failed' }).store.settleMail(args)).toEqual({ status: 'ok', outboxStatus: 'failed' });
    expect(await fakeClient({ status: 'not_sending', outbox_status: 'sent' }).store.settleMail(args))
      .toEqual({ status: 'not_sending', outboxStatus: 'sent' });
    expect(await fakeClient({ status: 'not_found' }).store.settleMail(args)).toEqual({ status: 'not_found' });
  });

  it('release (0167): ok with the attempts given back, not_sending with the outbox status, the closed codes', async () => {
    expect(await fakeClient({ status: 'ok', outbox_status: 'pending', attempts: 0 }).store.releaseMail(A, NOW))
      .toEqual({ status: 'ok', attempts: 0 });
    expect(await fakeClient({ status: 'ok', outbox_status: 'pending' }).store.releaseMail(A, NOW)).toEqual({ status: 'unexpected' });
    expect(await fakeClient({ status: 'ok', outbox_status: 'sent', attempts: 1 }).store.releaseMail(A, NOW)).toEqual({ status: 'unexpected' });
    expect(await fakeClient({ status: 'not_sending', outbox_status: 'sent' }).store.releaseMail(A, NOW))
      .toEqual({ status: 'not_sending', outboxStatus: 'sent' });
    expect(await fakeClient({ status: 'not_sending', outbox_status: 'lost' }).store.releaseMail(A, NOW)).toEqual({ status: 'unexpected' });
    for (const status of ['not_found', 'invalid_request'] as const) {
      expect(await fakeClient({ status }).store.releaseMail(A, NOW)).toEqual({ status });
    }
  });

  it('resend: ok with the new generation; each refusal code', async () => {
    expect(await fakeClient({ status: 'ok', outbox_id: A, invite_generation: 2 }).store.resendMail(A, B, true, NOW))
      .toEqual({ status: 'ok', outboxId: A, inviteGeneration: 2 });
    for (const status of ['not_found', 'not_book', 'assessment_closed', 'mail_limit_reached', 'mail_in_flight',
      'rotate_unavailable', 'rotate_limit_reached', 'invalid_request'] as const) {
      expect(await fakeClient({ status }).store.resendMail(A, B, false, NOW)).toEqual({ status });
    }
  });

  it('expiry and reconcile: counts only', async () => {
    expect(await fakeClient({ status: 'ok', closed: 3 }).store.expireInvitations(NOW, 100)).toEqual({ status: 'ok', closed: 3 });
    expect(await fakeClient({ status: 'ok', scanned: 4, linked: 1, queued: 2 }).store.reconcileBookAssessments(NOW, 200))
      .toEqual({ status: 'ok', scanned: 4, linked: 1, queued: 2 });
    expect(await fakeClient({ status: 'ok', scanned: '4', linked: 1, queued: 2 }).store.reconcileBookAssessments(NOW, 200))
      .toEqual({ status: 'unexpected' });
  });
});

describe('readAssessmentView', () => {
  const VIEW = {
    status: 'ok',
    assessment: {
      id: A, state: 'active', cancel_code: null, product: 'r1', channel: 'book', origin: 'partner', candidate_id: B,
      invite_generation: 1, invite_expires_at: NOW, interview_round_id: C, booking_id: A,
      ashby_view_code: null, ashby_view_digest: null, ashby_sent_at: null, ashby_failed_at: null,
      created_at: NOW, updated_at: NOW,
    },
    connection: { id: C, status: 'sandbox', is_home: false, ashby_key_source: 'none', ashby_key_status: 'unset', updates_paused: false },
    mail: { seq: 1, purpose: 'invite', status: 'sent', failure_code: null, delivery_event: null, sent_at: NOW },
    booking: { id: A, status: 'pending', reason: 'eligible', start_at: NOW, end_at: NOW },
    round: { id: C, status: 'invited', attempts_counted: 0, attempts_allowed: 2, assessment_id: null, expires_at: NOW },
    verdict: null,
    decision_use_blocked_at: null,
  };

  it('maps the one read, scoped by the connection it was asked with', async () => {
    const { calls, store } = fakeClient(VIEW);
    const out = await store.readAssessmentView(C, A);
    expect(calls[0]!.args).toEqual({ p_connection_id: C, p_assessment_id: A });
    expect(out.status).toBe('ok');
    if (out.status !== 'ok') return;
    expect(out.view.assessment).toMatchObject({ id: A, channel: 'book', origin: 'partner', bookingId: A, interviewRoundId: C });
    expect(out.view.connection).toEqual({
      id: C, status: 'sandbox', isHome: false, ashbyKeySource: 'none', ashbyKeyStatus: 'unset', updatesPaused: false,
      inviteMailBy: 'hiku',
    });
    expect(out.view.assessment.inviteMailBy).toBe('hiku');
    expect(out.view.booking).toEqual({ id: A, status: 'pending', reason: 'eligible', startAt: NOW, endAt: NOW });
    expect(out.view.round).toMatchObject({ id: C, status: 'invited', attemptsCounted: 0, attemptsAllowed: 2 });
    expect(out.view.mail).toMatchObject({ seq: 1, status: 'sent', sentAt: NOW });
    expect(out.view.verdict).toBeNull();
  });

  it('keeps the verdict in the R1_SHOWN_VERDICT_COLUMNS shape', async () => {
    const verdict = { id: A, recommendation: 'advance', overall_score: 71, r1_outcome: 'scored', r1_valid: true };
    const out = await fakeClient({ ...VIEW, verdict }).store.readAssessmentView(C, A);
    expect(out.status === 'ok' && out.view.verdict).toEqual(verdict);
  });

  it('not_found and invalid_request; an ok without ids is unexpected', async () => {
    expect(await fakeClient({ status: 'not_found' }).store.readAssessmentView(C, A)).toEqual({ status: 'not_found' });
    expect(await fakeClient({ status: 'invalid_request' }).store.readAssessmentView(C, A)).toEqual({ status: 'invalid_request' });
    expect(await fakeClient({ status: 'ok', assessment: {}, connection: {} }).store.readAssessmentView(C, A))
      .toEqual({ status: 'unexpected' });
  });
});

describe('no answer carries an address', () => {
  it.each(INVOCATIONS)('%s', async (_fn, invoke) => {
    // Even if a future function leaked an address into its answer, the mapping drops unknown keys.
    const { store } = fakeClient({ status: 'ok', email: ADDRESS, invite_email: ADDRESS, candidate_id: A, application_id: C });
    const out = await invoke(store);
    expect(JSON.stringify(out)).not.toContain('@');
  });
});
