import { describe, expect, it } from 'vitest';
import {
  LEXY_INVITE_TEXT,
  LEXY_STATES,
  QUESTION_TOPICS,
  SWITCH_COPY,
  answerTextProblem,
  deliveryLabel,
  fromLabel,
  laneLabel,
  lexyInvitePreview,
  lexyRefusalLabel,
  lexyStateLabel,
  parseCandidateWhatsapp,
  parseWhatsappThreads,
  stateLabel,
  threadStateLabel,
  topicLabel,
} from './whatsapp';

const AT = '2026-12-16T10:00:00.000Z';

describe('parseWhatsappThreads (W15 body, parsed closed)', () => {
  it('keeps a well-formed thread and orders messages oldest first', () => {
    const out = parseWhatsappThreads({
      threads: [{
        id: 't', job_title: '  Made Up Role ', lane: 'cold', state: 'yes', needs_team: true,
        messages: [
          { id: 'b', at: '2026-12-16T10:05:00.000Z', from: 'candidate', kind: 'text', text: 'later', status: null },
          { id: 'a', at: AT, from: 'christy', kind: 'template', text: 'first', status: 'read' },
        ],
      }],
    });
    expect(out).toEqual([{
      id: 't', job_title: 'Made Up Role', lane: 'cold', state: 'yes', needs_team: true,
      messages: [
        { id: 'a', at: AT, from: 'christy', kind: 'template', text: 'first', status: 'read' },
        { id: 'b', at: '2026-12-16T10:05:00.000Z', from: 'candidate', kind: 'text', text: 'later', status: null },
      ],
    }]);
  });

  it('anything that does not fit is dropped or made safe, never shown raw', () => {
    const out = parseWhatsappThreads({
      threads: [
        null,
        { id: 'x', lane: 'hot', messages: [] },
        { id: '', lane: 'warm', messages: [] },
        {
          id: 'ok', lane: 'warm', state: 'DROP TABLE', needs_team: 'yes', job_title: 42,
          messages: [
            { id: 'm1', at: 'not a date', from: 'christy', text: 'x' },
            { id: 'm2', at: AT, from: 'someone', text: 'x' },
            { id: 'm3', at: AT, from: 'candidate', kind: 'sticker', text: 7, status: '<b>' },
          ],
        },
      ],
    });
    expect(out).toEqual([{
      id: 'ok', job_title: '', lane: 'warm', state: 'unknown', needs_team: false,
      messages: [{ id: 'm3', at: AT, from: 'candidate', kind: 'text', text: '', status: null }],
    }]);
  });

  it('a body without threads is an empty list', () => {
    for (const body of [null, undefined, 'x', 1, {}, { threads: 'x' }, []]) expect(parseWhatsappThreads(body)).toEqual([]);
  });

  it('cuts very long text to 4,096 characters', () => {
    const out = parseWhatsappThreads({ threads: [{ id: 't', lane: 'cold', messages: [{ id: 'm', at: AT, from: 'candidate', text: 'y'.repeat(9000) }] }] });
    expect(out[0].messages[0].text).toHaveLength(4096);
  });
});

describe('labels', () => {
  it('lanes use the pipeline names', () => {
    expect(laneLabel('warm')).toBe('Hello Christy');
    expect(laneLabel('cold')).toBe('New Lead');
  });

  it('every state code of design section 6 plus not_asked has a label; unknown codes are not printed', () => {
    for (const code of ['notice_sent', 'notice_failed', 'deferred', 'opted_out', 'asked', 'yes', 'no', 'no_reply', 'undeliverable', 'late_yes', 'not_asked']) {
      expect(stateLabel(code).label).not.toBe('Status not known');
    }
    expect(stateLabel('made_up_code').label).toBe('Status not known');
  });

  it('no label uses a long dash or the banned word', () => {
    const banned = new RegExp(`${String.fromCharCode(0x2013)}|${String.fromCharCode(0x2014)}|${['role', 'play'].join('-?')}`, 'i');
    const codes = ['notice_sent', 'notice_failed', 'deferred', 'opted_out', 'asked', 'yes', 'no', 'no_reply', 'undeliverable', 'late_yes', 'not_asked', 'x'];
    for (const c of codes) expect(stateLabel(c).label).not.toMatch(banned);
  });

  it('delivery', () => {
    expect(deliveryLabel('read')).toBe('Read');
    expect(deliveryLabel('failed')).toBe('Not delivered');
    expect(deliveryLabel(null)).toBeNull();
    expect(deliveryLabel('unknown')).toBeNull();
  });
});


// ── M052 ──────────────────────────────────────────────────────────────────────────────────────
describe('M052: Lexy on the staff screens', () => {
  it('the invite preview is the owner\'s final wording, word for word', () => {
    // Copied by hand from the owner's approval (2026-12-17 ~22:15 IST); the API pins the same text.
    expect(LEXY_INVITE_TEXT).toBe(
      "Hi {first name}, this is Lexy, from Interview Kickstart. You're invited to the next step for the {job title} role: an online interview on Google Meet. It is recorded so the hiring team can review it. Tap below to pick a time, or reply here with any questions.",
    );
    expect(lexyInvitePreview('Inside Sales Associate')).toContain('Hi [first name], this is Lexy');
    expect(lexyInvitePreview('Inside Sales Associate')).toContain('for the Inside Sales Associate role');
    expect(lexyInvitePreview(null)).toContain('for the [job title] role');
    expect(lexyInvitePreview('$&')).toContain('for the $& role');
  });

  it('parses Lexy threads and messages; keeps unknown shapes out', () => {
    const out = parseWhatsappThreads({
      threads: [{
        id: 'l', lane: 'lexy', state: 'booked', job_title: 'Advisor',
        messages: [
          { id: 'a', at: AT, from: 'lexy', kind: 'template', text: 'Hi', status: 'read' },
          { id: 'b', at: AT, from: 'staff', kind: 'text', text: 'x', status: 'sent' },
          { id: 'c', at: AT, from: 'robot', kind: 'text', text: 'x', status: null },
        ],
      }],
    });
    expect(out[0].lane).toBe('lexy');
    expect(out[0].messages.map((m) => m.from)).toEqual(['lexy', 'staff']);
  });

  it('parseCandidateWhatsapp: the invite button only with a real application id', () => {
    const LINK = '00000000-0000-4000-8000-0000000000aa';
    expect(parseCandidateWhatsapp({ threads: [], lexy: { can_invite: true, code: null, application_link_id: LINK } }).lexy)
      .toEqual({ can_invite: true, code: null, application_link_id: LINK, job_title: null });
    expect(parseCandidateWhatsapp({ threads: [], lexy: { can_invite: true, code: null, application_link_id: LINK, job_title: ' Inside Sales Associate ' } }).lexy?.job_title)
      .toBe('Inside Sales Associate');
    expect(parseCandidateWhatsapp({ threads: [], lexy: { can_invite: true, code: null, application_link_id: 'nope' } }).lexy?.can_invite).toBe(false);
    expect(parseCandidateWhatsapp({ threads: [], lexy: { can_invite: false, code: 'DROP TABLE', application_link_id: null } }).lexy?.code).toBeNull();
    expect(parseCandidateWhatsapp({ threads: [] }).lexy).toBeNull();
    expect(parseCandidateWhatsapp(null)).toEqual({ threads: [], lexy: null });
  });

  it('every state, refusal, topic and switch reads in words, never as a code', () => {
    const lines = [
      ...LEXY_STATES.map((s) => lexyStateLabel(s).label),
      ...['lexy_off', 'paused', 'public_booking_off', 'no_mobile', 'opted_out', 'do_not_call', 'dsar_hold', 'candidate_ineligible',
        'already_booked', 'r1_completed', 'application_closed', 'job_not_mapped', 'christy_in_progress', 'invite_exists',
        'do_not_contact', 'fraud_flag', 'no_on_file_email', 'not_active', 'stage_not_r1', 'daily_cap', 'window', 'something_new'].map(lexyRefusalLabel),
      ...QUESTION_TOPICS.map(topicLabel),
      ...Object.values(SWITCH_COPY).flatMap((c) => [c.title, c.on, c.off, c.whileOff]),
      laneLabel('lexy'), fromLabel('lexy'), fromLabel('staff'),
    ];
    for (const line of lines) {
      expect(line).not.toMatch(/_/);
      expect(line.trim()).not.toBe('');
      expect(line).not.toMatch(/[–—]/);
    }
    expect(lexyStateLabel('nonsense').label).toBe('Status not known');
    expect(threadStateLabel('lexy', 'booked').label).toBe('Interview booked');
    expect(threadStateLabel('cold', 'yes').label).toBe(stateLabel('yes').label);
  });

  it('answers may not carry a link, an email address or a phone number', () => {
    expect(answerTextProblem('No, there is no bond.')).toBeNull();
    expect(answerTextProblem('see www.example.test')).toMatch(/link/);
    expect(answerTextProblem('see example.com')).toMatch(/link/);
    expect(answerTextProblem('mail a@b.co')).toMatch(/email/);
    expect(answerTextProblem('call +91 98765 43210')).toMatch(/phone/);
    expect(answerTextProblem('Shift is 9 AM to 6 PM, 5 days')).toBeNull();
  });
});

describe('M052 fix round: words for the new state and every refusal code (F6, minor 10)', () => {
  it('a request Christy holds reads "Waiting for Christy to finish"', () => {
    expect(lexyStateLabel('waiting_christy')).toEqual({ label: 'Waiting for Christy to finish', tone: 'neutral' });
    expect(LEXY_STATES).toContain('waiting_christy');
    expect(lexyRefusalLabel('christy_in_progress')).toBe('Waiting for Christy to finish');
  });

  it.each([
    'no_application', 'number_changed', 'not_found', 'candidate_flagged', 'ashby_unreadable', 'import_refused',
    'ashby_unavailable', 'invalid_item', 'not_answered', 'application_not_found', 'before_baseline',
  ])('%s has its own words, not the catch-all line', (code) => {
    const line = lexyRefusalLabel(code);
    expect(line).not.toBe('Cannot be invited right now');
    expect(line).not.toMatch(/_/);
    expect(line).not.toMatch(/[\u2013\u2014]/);
  });
});

describe('M052 final round: an invite never sent because Christy stayed busy', () => {
  it('has its own words, never "Did not book in time"', () => {
    expect(lexyRefusalLabel('not_sent_christy_busy')).toBe('Not sent: Christy was still working with this person');
    expect(lexyRefusalLabel('not_sent_christy_busy')).not.toBe(lexyStateLabel('expired').label);
  });
});
