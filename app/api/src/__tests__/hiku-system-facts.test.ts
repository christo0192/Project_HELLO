/**
 * Ask Hiku's own copies of facts, held against where the system keeps them: the re-dial slot against
 * migration 0251, the closing reasons against the phone SQL, the outcomes and the verdict words against
 * the lists the rest of the product uses. A rule changed in one place only fails here.
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PHONE_OUTCOME_CLASSES } from '../lib/phone-screening/index.js';
import { CALL_NOW_COUNTS_MS, classifyInProcess, createSupabasePipelineReader, NEXT_TRY_WORDS, retrySlotAt, type HikuPipelineDial, type HikuPipelinePerson } from '../lib/hiku/pipeline-store.js';
import { HIKU_REPORT_ROW_LABELS } from '../lib/hiku/report-messages.js';
import { VERDICT_WORDS } from '../lib/hiku/tools/candidate-shapers.js';
import { DIAL_OUTCOME_WORDS } from '../lib/hiku/tools/pipeline-tools.js';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const MIGRATIONS = path.join(APP, 'supabase/migrations');
const sql = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()
  .map((f) => readFileSync(path.join(MIGRATIONS, f), 'utf8').replace(/\r\n/g, '\n').replace(/--[^\n]*/g, ''));

const ENG = '33333333-3333-4333-8333-333333333301';
const dial = (at: string, over: Partial<HikuPipelineDial> = {}): HikuPipelineDial => ({
  at, istDate: new Date(Date.parse(at) + 330 * 60_000).toISOString().slice(0, 10), kind: 'no_answer_retry', outcome: 'no_answer', answered: false, reached: true, dayCounted: true, ...over,
});
/** Tried once at 18:00 IST on the 17th; the day has rolled, so the row is eligible again. */
const redial = (over: Partial<HikuPipelinePerson> = {}, eng: Partial<NonNullable<HikuPipelinePerson['engagement']>> = {}): HikuPipelinePerson => ({
  candidateId: '11111111-1111-4111-8111-111111111101', name: null,
  engagement: { id: ENG, state: 'eligible', reason: null, nextEligibleAt: '2026-12-17T03:30:00.000Z', noAnswerAttempts: 1, noAnswerLimit: 3, sessionBound: false, updatedAt: '2026-12-17T18:31:00.000Z', ...eng },
  lastAttempt: { outcome: 'no_answer', answered: false }, dials: [dial('2026-12-17T12:30:00.000Z', { kind: 'initial' })],
  callbackAt: null, callbackOwed: false, doNotCall: false, archivedInAshby: false, ...over,
});
const on = (iso: string) => ({ live: true, halted: false, now: Date.parse(iso), retrySlotOn: true });
const NINE = '2026-12-18T03:31:00.000Z';

describe('the re-dial spread (0251)', () => {
  it('is the same minute as phone_retry_slot_at', () => {
    // Answers of the 0251 function itself, run on Postgres.
    const answers: Array<[string, string, string]> = [
      ['33333333-3333-4333-8333-000000000301', '2026-12-17T00:17:00.000Z', '2026-12-17T07:43:00.000Z'],
      ['33333333-3333-4333-8333-000000008220', '2026-12-18T05:17:00.000Z', '2026-12-18T12:22:00.000Z'],
      ['33333333-3333-4333-8333-000000016139', '2026-12-19T10:17:00.000Z', '2026-12-19T06:39:00.000Z'],
      ['33333333-3333-4333-8333-000000031977', '2026-12-21T20:17:00.000Z', '2026-12-22T14:15:00.000Z'],
      ['33333333-3333-4333-8333-000000047815', '2026-12-23T06:17:00.000Z', '2026-12-23T04:50:00.000Z'],
    ];
    for (const [id, now, slot] of answers) expect(new Date(retrySlotAt(id, Date.parse(now))).toISOString(), id).toBe(slot);
  });

  it('the SQL rule is still the one copied here: when this fails, bring retrySlotAt and retrySlotHolding in line', () => {
    const newest = (name: string) => sql.map((s) => new RegExp(`create or replace function screening_v2\\.${name}\\([\\s\\S]*?\\$\\$;`).exec(s)?.[0]).filter(Boolean).pop() ?? '';
    const print = (name: string) => createHash('sha256').update(newest(name).replace(/\s+/g, ' ')).digest('hex').slice(0, 16);
    expect({ at: print('phone_retry_slot_at'), holds: print('phone_retry_slot_holds') }).toEqual({ at: '4efdf00eee040407', holds: 'bfc4e7912e7f494e' });
  });

  it('a re-dial from an earlier day waits for its own time, before the calling hours and in them', () => {
    const slot = new Date(retrySlotAt(ENG, Date.parse(NINE))).toISOString();
    expect(slot > NINE).toBe(true);
    for (const now of ['2026-12-17T20:15:00.000Z', NINE]) {
      expect(classifyInProcess(redial(), on(now)), now).toMatchObject({ nextTry: 'retry_slot', nextCallAt: slot, willBeCalled: true });
    }
    // Asked the evening before, with the two tries of the day used: tomorrow's time, not 09:00.
    const used = redial({ dials: [dial('2026-12-17T12:30:00.000Z'), dial('2026-12-17T05:30:00.000Z')] }, { state: 'awaiting_retry' });
    expect(classifyInProcess(used, on('2026-12-17T15:00:00.000Z'))).toMatchObject({ nextTry: 'retry_slot', nextCallAt: slot });
    // Its time has come: due.
    expect(classifyInProcess(redial(), on(new Date(Date.parse(slot) + 60_000).toISOString()))).toMatchObject({ nextTry: 'due_now', nextCallAt: null });
    expect(NEXT_TRY_WORDS.retry_slot).toMatch(/10:00 and 20:00 IST/);
    expect(NEXT_TRY_WORDS.next_calling_day).not.toMatch(/from 09:00/);
  });

  it('never holds what the dialler does not hold, and nothing while the switch is off', () => {
    const due = { nextTry: 'due_now' };
    expect(classifyInProcess(redial(), { ...on(NINE), retrySlotOn: false })).toMatchObject(due);
    expect(classifyInProcess(redial({ dials: [], lastAttempt: null }), on(NINE))).toMatchObject(due);
    expect(classifyInProcess(redial({ callbackOwed: true }), on(NINE))).toMatchObject(due);
    // Brought forward today; a day later it is ordinary again.
    expect(classifyInProcess(redial({}, { reason: 'call_now', updatedAt: '2026-12-18T03:30:30.000Z' }), on(NINE))).toMatchObject(due);
    expect(classifyInProcess(redial({}, { reason: 'call_now', updatedAt: '2026-12-17T12:00:00.000Z' }), on(NINE))).toMatchObject({ nextTry: 'retry_slot' });
    // A second try on the same day keeps the five hours.
    const second = redial({ dials: [dial('2026-12-18T03:31:00.000Z')] }, { state: 'awaiting_retry' });
    expect(classifyInProcess(second, on('2026-12-18T04:00:00.000Z'))).toMatchObject({ nextTry: 'same_day_retry', nextCallAt: '2026-12-18T08:31:00.000Z' });
  });

  it('a row that was already due and is asked for now: only the stamp says so, for as long as the dialler counts it', () => {
    const asked = (iso: string) => classifyInProcess(redial({}, { callNowAt: iso }), on(NINE));
    expect(asked('2026-12-18T03:30:30.000Z')).toMatchObject({ nextTry: 'due_now', nextCallAt: null });
    expect(asked('2026-12-18T03:01:00.000Z')).toMatchObject({ nextTry: 'retry_slot' });
    expect(asked('2026-12-18T03:32:00.000Z')).toMatchObject({ nextTry: 'retry_slot' });
    // The same half hour as the read that offers these rows.
    const read = sql.map((s) => /create or replace function screening_v2\.list_phone_call_now_due\([\s\S]*?\$\$;/.exec(s)?.[0]).filter(Boolean).pop() ?? '';
    expect(read).toContain(`call_now_at > p_now - interval '${CALL_NOW_COUNTS_MS / 60_000} minutes'`);
    // A call back and a WhatsApp tap are not on the row, so the words never promise that nothing goes out sooner.
    expect(NEXT_TRY_WORDS.retry_slot).toMatch(/unless the person or a recruiter asks for a call now/);
    expect(NEXT_TRY_WORDS.retry_slot).not.toMatch(/sooner/);
  });

  it('the reader brings the switch and the row the time is worked out from', async () => {
    const JOB = '22222222-2222-4222-8222-222222222201';
    const tables: Record<string, Array<Record<string, unknown>>> = {
      ashby_job_mappings: [{ id: JOB, status: 'enabled', archived_at: null }],
      candidate_list_facts: [{ candidate_id: 'c1', ashby_job_mapping_id: JOB, candidate_group: 'in_process' }],
      candidates: [{ id: 'c1', name: null, owner_id: 'o1', phone_e164: null }],
      phone_engagements: [{ id: ENG, candidate_id: 'c1', application_link_id: 'l1', state: 'eligible', state_reason: 'call_now', updated_at: NINE, call_now_at: NINE }],
      phone_dial_rules: [{ id: true, retry_slot_on: true }],
    };
    const client = { from: (table: string) => {
      const q: Record<string, unknown> = { then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: tables[table] ?? [], error: null }).then(ok) };
      for (const m of ['select', 'eq', 'in', 'order', 'limit']) q[m] = () => q;
      return q;
    } };
    const facts = await createSupabasePipelineReader(client as never)({ jobId: JOB, ownerId: null });
    expect(facts.retrySlotOn).toBe(true);
    expect(facts.inProcess[0].engagement).toMatchObject({ id: ENG, reason: 'call_now', updatedAt: NINE, callNowAt: NINE });
  });
});

describe('the words', () => {
  it('every reason the phone SQL gives a cycle that ended unanswered is "attempts used up", never "other"', () => {
    const reasons = new Set<string>();
    for (const s of sql) {
      for (const m of s.matchAll(/v_new_state\s*:=\s*'abandoned_no_answer';\s*v_reason\s*:=\s*'(\w+)'/g)) reasons.add(m[1]);
      for (const m of s.matchAll(/state\s*=\s*'abandoned_no_answer',\s*state_reason\s*=\s*'(\w+)'/g)) reasons.add(m[1]);
    }
    expect([...reasons]).toEqual(expect.arrayContaining(['no_answer_budget_exhausted', 'dial_limit_reached', 'pre_consent_hangup_limit', 'rejected_twice']));
    for (const reason of reasons) {
      expect(classifyInProcess(redial({}, { state: 'abandoned_no_answer', reason }), { live: true, halted: false }).reason, reason).toBe('attempts_used_up');
    }
  });

  it('every outcome of a call has words', () => {
    expect(PHONE_OUTCOME_CLASSES.filter((o) => !Object.hasOwn(DIAL_OUTCOME_WORDS, o))).toEqual([]);
  });

  it('a report and the dashboard name the verdicts alike', () => {
    const web = readFileSync(path.join(APP, 'web/src/lib/recommendation-labels.ts'), 'utf8');
    for (const key of ['advance', 'hold', 'reject']) {
      const word = new RegExp(`^  ${key}: '(\\w+)',`, 'm').exec(web)?.[1];
      expect(word, key).toBeTruthy();
      expect(VERDICT_WORDS[key]).toBe(word);
      expect(HIKU_REPORT_ROW_LABELS[`assessed.${key}`]).toBe(`${word} (all time, all jobs you can see)`);
    }
  });
});
