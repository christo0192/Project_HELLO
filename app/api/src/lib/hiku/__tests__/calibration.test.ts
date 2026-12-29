/**
 * Ask Hiku, calibration slice 1: one reply per question (item 4), clickable choices (item 5) and the
 * job pipeline read (item 3). Scripted driver only; no model call, no database, no network.
 */

import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  answerCard,
  answerText,
  choicesCard,
  choicesState,
  CHOICES_OTHER_LABEL,
  HIKU_CHOICES_INPUT,
  parseChoices,
  parseChoicesCard,
  resolveAnswer,
  resolveChoicesAnswer,
} from '../choices.js';
import { parseEnvelope } from '../envelope.js';
import { callbackOwed, classifyInProcess, createSupabasePipelineReader, dialsFromRows, NEXT_TRY_WORDS, phoneDigest, windowOpenAtOrAfter, type HikuPipelineDial, type HikuPipelineFacts, type HikuPipelinePerson } from '../pipeline-store.js';
import { createPipelineTools, matchJobs, shapeJobPipeline, wordStem } from '../tools/pipeline-tools.js';
import { HikuToolRegistry, executeToolCall, HikuTurnToolLimits, type HikuToolRecorder } from '../tools/registry.js';
import { hikuTestConfig } from './helpers.js';
import { reply, setup } from './helpers.js';
import type { HikuStatus } from '../events.js';

const FENCE = '```';
const block = (json: unknown) => `${FENCE}hiku-actions\n${JSON.stringify(json)}\n${FENCE}\n`;

const JOB_CHOICES = {
  questions: [
    {
      header: 'Which job',
      question: 'Which job do you mean?',
      multi_select: false,
      options: [
        { label: 'Customer Success Associate', description: 'The live Christy job' },
        { label: 'Data Analyst', description: 'Paused since last week' },
      ],
    },
    {
      header: 'Who',
      question: 'Which people should I look at?',
      multi_select: true,
      options: [
        { label: 'In process', description: 'Not scored yet' },
        { label: 'Selects', description: 'Christy said Select' },
        { label: 'No response', description: 'Never picked up' },
      ],
    },
  ],
};

describe('choices: one strict schema', () => {
  it('takes 1 to 3 questions of 2 to 4 options, tidies spaces, and converts to JSON Schema for a native tool', () => {
    expect(parseChoices(JOB_CHOICES)).toEqual(JOB_CHOICES);
    expect(parseChoices({ questions: [{ ...JOB_CHOICES.questions[0], header: '  Which   job ' }] })?.questions[0].header).toBe('Which job');
    const json = z.toJSONSchema(HIKU_CHOICES_INPUT) as Record<string, unknown>;
    expect(JSON.stringify(json)).toContain('multi_select');
  });

  it('refuses what the app cannot draw or would draw wrongly', () => {
    const q = JOB_CHOICES.questions[0];
    const bad: unknown[] = [
      { questions: [] },
      { questions: [q, q, q, q] },
      { questions: [{ ...q, options: [q.options[0]] }] },
      { questions: [{ ...q, options: [...q.options, ...q.options, q.options[0]] }] },
      { questions: [{ ...q, options: [q.options[0], { ...q.options[0], label: 'customer  success associate' }] }] },
      { questions: [{ ...q, options: [q.options[0], { label: CHOICES_OTHER_LABEL, description: 'x' }] }] },
      { questions: [{ ...q, header: 'x'.repeat(31) }] },
      { questions: [{ ...q, question: 'two\nlines' }] },
      { questions: [{ ...q, extra: true }] },
      { questions: [q, { ...q }] },
      { questions: [{ ...q, multi_select: 'yes' }] },
      { questions: [{ ...q, options: [q.options[0], { label: `mail${String.fromCharCode(64)}x`, description: 'y' }] }] },
    ];
    for (const b of bad) expect(parseChoices(b), JSON.stringify(b).slice(0, 80)).toBeNull();
  });

  it('the envelope carries choices only at the end of a reply: never beside tool calls or ask', () => {
    const ok = parseEnvelope(`Which one?\n\n${block({ choices: JOB_CHOICES, end_turn: true })}`);
    expect(ok.ok && ok.actions.choices).toEqual(JOB_CHOICES);
    expect(parseEnvelope(`x\n${block({ choices: JOB_CHOICES, tool_calls: [{ tool: 'agents.list', args: {} }], end_turn: false })}`)).toEqual({ ok: false, reason: 'choices' });
    expect(parseEnvelope(`x\n${block({ choices: JOB_CHOICES, ask: ['Which?'], end_turn: true })}`)).toEqual({ ok: false, reason: 'choices' });
    expect(parseEnvelope(`x\n${block({ choices: { questions: 'no' }, end_turn: true })}`)).toEqual({ ok: false, reason: 'choices' });
  });

  it('an answer is checked against the card and written in plain words', () => {
    const card = parseChoices(JOB_CHOICES)!;
    const good = resolveAnswer(card, { message_id: 'x', answers: [{ picked: [0] }, { picked: [2, 0], other: '  the  US ones ' }] });
    expect(good).toEqual({
      ok: true,
      answers: [
        { header: 'Which job', question: 'Which job do you mean?', picked: ['Customer Success Associate'], other: null },
        { header: 'Who', question: 'Which people should I look at?', picked: ['In process', 'No response'], other: 'the US ones' },
      ],
    });
    expect(good.ok && answerText(good.answers)).toBe('Which job: Customer Success Associate\nWho: In process, No response, something else: the US ones');
    // Single select takes exactly one; every question needs an answer; indexes must exist; no duplicates.
    expect(resolveAnswer(card, { message_id: 'x', answers: [{ picked: [0, 1] }, { picked: [0] }] })).toEqual({ ok: false, code: 'answer_mismatch' });
    expect(resolveAnswer(card, { message_id: 'x', answers: [{ picked: [0], other: 'also this' }, { picked: [0] }] })).toEqual({ ok: false, code: 'answer_mismatch' });
    expect(resolveAnswer(card, { message_id: 'x', answers: [{ picked: [] }, { picked: [0] }] })).toEqual({ ok: false, code: 'answer_incomplete' });
    expect(resolveAnswer(card, { message_id: 'x', answers: [{ picked: [3] }, { picked: [0] }] })).toEqual({ ok: false, code: 'answer_mismatch' });
    expect(resolveAnswer(card, { message_id: 'x', answers: [{ picked: [0] }] })).toEqual({ ok: false, code: 'answer_mismatch' });
    expect(resolveAnswer(card, { message_id: 'x', answers: [{ picked: [0] }, { picked: [1, 1] }] })).toEqual({ ok: false, code: 'answer_mismatch' });
  });

  it('a card is open until one answer or any typed message; a newer choices card settles the older', () => {
    const answer = { author: 'user', card: answerCard('m1', 3, []) };
    expect(choicesState('m1', [])).toBe('open');
    expect(choicesState('m1', [{ author: 'hiku', card: null }])).toBe('open');
    expect(choicesState('m1', [answer])).toBe('answered');
    expect(choicesState('m1', [{ author: 'user', card: null }])).toBe('settled');
    expect(choicesState('m1', [{ author: 'hiku', card: choicesCard(parseChoices(JOB_CHOICES)!) }])).toBe('settled');
  });

  it('resolveChoicesAnswer: only the newest open card of the chat, and only once', async () => {
    const card = choicesCard(parseChoices(JOB_CHOICES)!);
    const messages = [
      { id: 'm1', seq: 1, author: 'user', card: null },
      { id: 'm2', seq: 2, author: 'hiku', card },
    ];
    const store = { listRecentMessages: async () => messages };
    const answers = [{ picked: [1] }, { picked: [1] }];
    const ok = await resolveChoicesAnswer(store, 'c', { message_id: 'M2', answers });
    expect(ok).toEqual({ ok: true, body: 'Which job: Data Analyst\nWho: Selects', card: answerCard('m2', 2, [{ header: 'Which job', question: '', picked: ['Data Analyst'], other: null }, { header: 'Who', question: '', picked: ['Selects'], other: null }]) });
    messages.push({ id: 'm3', seq: 3, author: 'user', card: ok.ok ? ok.card : null });
    expect(await resolveChoicesAnswer(store, 'c', { message_id: 'm2', answers })).toEqual({ ok: false, code: 'choices_settled' });
    expect(await resolveChoicesAnswer(store, 'c', { message_id: 'm1', answers })).toEqual({ ok: false, code: 'choices_not_found' });
    expect(parseChoicesCard({ ...card, v: 2 })).toBeNull();
  });
});

describe('engine: one reply per question, and choices (items 4 and 5)', () => {
  it('text beside tool calls goes to the status line only; the model reads it back; the final text is the one message', async () => {
    const t = setup({
      outcomes: [
        reply('Checking the agents.', { tool_calls: [{ tool: 'test.read_agents', args: {} }] }),
        (input) => {
          expect(input.transcript).toContain('<hiku_interim>Checking the agents.</hiku_interim>');
          return reply('Still checking.', { tool_calls: [{ tool: 'test.read_agents', args: {} }] });
        },
        reply('You have one agent: Data Analyst.'),
      ],
    });
    const statuses: HikuStatus[] = [];
    t.events.subscribe(t.conversation.id, () => {
      const s = t.events.latestStatus(t.conversation.id);
      if (s) statuses.push(s);
    });
    const outcome = await t.send('what agents do I have?');
    expect(outcome.state).toBe('done');
    expect(t.hikuMessages().map((m) => [m.kind, m.body])).toEqual([['text', 'You have one agent: Data Analyst.']]);
    expect(statuses).toEqual(expect.arrayContaining([{ kind: 'tool', label: expect.any(String), note: 'Checking the agents.' }, { kind: 'tool', label: expect.any(String), note: 'Still checking.' }]));
  });

  it('an interim line that fails a guard is never shown (no repair is spent on it)', async () => {
    const t = setup({
      outcomes: [
        reply('There are 4,812 agents, checking.', { tool_calls: [{ tool: 'test.read_agents', args: {} }] }),
        reply('You have one agent: Data Analyst.'),
      ],
    });
    const notes: Array<string | undefined> = [];
    t.events.subscribe(t.conversation.id, () => {
      const s = t.events.latestStatus(t.conversation.id);
      if (s?.kind === 'tool') notes.push(s.note);
    });
    const outcome = await t.send('agents?');
    expect(outcome).toMatchObject({ state: 'done', errorCode: null, steps: 2 });
    expect(notes.every((n) => n === undefined)).toBe(true);
    expect(t.hikuMessages().map((m) => m.body)).toEqual(['You have one agent: Data Analyst.']);
  });

  it('a reply ending in choices stores them as a card on the text message; the answer reaches the model tied to its question', async () => {
    const t = setup({
      outcomes: [
        `Two jobs could fit.\n\n${block({ choices: JOB_CHOICES, end_turn: true })}`,
        (input) => {
          expect(input.transcript).toContain('[choices you offered, as buttons: 1. Which job: Which job do you mean? (one of: Customer Success Associate = The live Christy job; Data Analyst = Paused since last week; or something else in their own words)');
          expect(input.transcript).toMatch(/<user seq=\d+ answers_choices_of=2>Which job: Data Analyst\nWho: Selects<\/user>/);
          return reply('Data Analyst: no Selects yet.');
        },
      ],
    });
    await t.send('how is the job doing?');
    const msgs = t.hikuMessages();
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ kind: 'text', body: 'Two jobs could fit.', card: { type: 'choices', v: 1 } });
    const resolved = await resolveChoicesAnswer(t.store, t.conversation.id, { message_id: msgs[0].id, answers: [{ picked: [1] }, { picked: [1] }] });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    await t.store.appendMessage({ conversationId: t.conversation.id, author: 'user', kind: 'text', body: resolved.body, card: resolved.card, clientMessageId: crypto.randomUUID() });
    const queued = await t.engine.enqueue({ conversationId: t.conversation.id, userId: t.user.id, trigger: 'message' });
    if (queued.status !== 'queued') throw new Error('not queued');
    expect((await t.engine.runTurn({ turnId: queued.turnId, user: t.user })).state).toBe('done');
  });

  it('choices whose words fail the numbers guard twice are dropped whole, the reply stays', async () => {
    const bad = { questions: [{ header: 'Window', question: 'Which window?', multi_select: false, options: [{ label: 'The 4,812 people', description: 'Everyone' }, { label: 'This week', description: 'Monday on' }] }] };
    const t = setup({ outcomes: [`Which one?\n\n${block({ choices: bad, end_turn: true })}`, `Which one?\n\n${block({ choices: bad, end_turn: true })}`] });
    const outcome = await t.send('how many?');
    expect(outcome.state).toBe('done');
    const msgs = t.hikuMessages();
    expect(msgs[0]).toMatchObject({ kind: 'text', body: 'Which one?', card: null });
  });
});

// ── job.pipeline ────────────────────────────────────────────────────────

const JOB = 'ffffffff-6666-4666-8666-000000000003';
const person = (n: number, over: Partial<HikuPipelinePerson>): HikuPipelinePerson => ({
  candidateId: `bbbbbbbb-3333-4333-8333-${String(n).padStart(12, '0')}`,
  name: `Person ${String.fromCharCode(64 + n)} Example`,
  engagement: { state: 'awaiting_retry', reason: null, nextEligibleAt: '2026-12-18T04:30:00.000Z', noAnswerAttempts: 1 },
  lastAttempt: { outcome: 'no_answer', answered: false },
  callbackAt: null,
  doNotCall: false,
  archivedInAshby: false,
  ...over,
});

describe('job.pipeline: the plain reasons (pure)', () => {
  const live = { live: true, halted: false };
  it('each phone situation gets its reason, next call and whether HIKU will call without anyone acting', () => {
    const cases: Array<[Partial<HikuPipelinePerson>, string, boolean | null]> = [
      [{}, 'no_answer_retry_due', true],
      [{ lastAttempt: { outcome: 'abandoned_pre_disclosure', answered: true } }, 'hung_up_retry_due', true],
      [{ callbackAt: '2026-12-18T09:30:00.000Z', engagement: { state: 'scheduled', reason: null, nextEligibleAt: null, noAnswerAttempts: 0 } }, 'callback_booked', true],
      [{ lastAttempt: null, engagement: { state: 'eligible', reason: null, nextEligibleAt: '2026-12-18T03:45:00.000Z', noAnswerAttempts: 0 } }, 'first_call_due', true],
      [{ engagement: { state: 'pending_prereqs', reason: 'phone_invalid', nextEligibleAt: null, noAnswerAttempts: 0 } }, 'no_usable_number', false],
      [{ engagement: { state: 'pending_prereqs', reason: 'duplicate_application', nextEligibleAt: null, noAnswerAttempts: 0 } }, 'duplicate', false],
      [{ doNotCall: true }, 'do_not_call', false],
      [{ archivedInAshby: true }, 'archived', false],
      [{ engagement: null, lastAttempt: null }, 'not_queued', false],
      [{ engagement: { state: 'dialing', reason: null, nextEligibleAt: null, noAnswerAttempts: 0 } }, 'on_a_call', false],
      [{ engagement: { state: 'completed', reason: null, nextEligibleAt: null, noAnswerAttempts: 0 }, lastAttempt: { outcome: 'completed', answered: true } }, 'awaiting_score', false],
      // Slice 1 review, checked against production states:
      // eligible / appointment_missed, last dial disconnected after an answer: a missed callback, not a hang-up.
      [{ engagement: { state: 'eligible', reason: 'appointment_missed', nextEligibleAt: '2026-12-18T06:00:00.000Z', noAnswerAttempts: 1 }, lastAttempt: { outcome: 'disconnected', answered: true } }, 'missed_callback_retry_due', true],
      // Dial budgets used up: plain words, never "other".
      [{ engagement: { state: 'failed', reason: 'reconnect_budget_exhausted', nextEligibleAt: null, noAnswerAttempts: 0 } }, 'attempts_used_up', false],
      [{ engagement: { state: 'abandoned_no_answer', reason: 'no_answer_budget_exhausted', nextEligibleAt: null, noAnswerAttempts: 3 } }, 'attempts_used_up', false],
      // An exhausted completed / same_day_retry_due cycle whose last dial was busy is not waiting for a score.
      [{ engagement: { state: 'completed', reason: 'same_day_retry_due', nextEligibleAt: null, noAnswerAttempts: 3 }, lastAttempt: { outcome: 'busy', answered: false } }, 'attempts_used_up', false],
      [{ engagement: { state: 'pending_prereqs', reason: 'consent_expired', nextEligibleAt: null, noAnswerAttempts: 0 } }, 'other', false],
      // They got in touch after their calls were over (0256, 0268): nothing dials the round until they ask for a call.
      [{ engagement: { state: 'eligible', reason: 'inbound_waiting', nextEligibleAt: null, noAnswerAttempts: 0 }, lastAttempt: null }, 'other', false],
    ];
    for (const [over, reason, will] of cases) {
      const v = classifyInProcess(person(1, over), live);
      expect({ reason: v.reason, will: v.willBeCalled }, reason).toEqual({ reason, will });
    }
    expect(classifyInProcess(person(1, { engagement: { state: 'pending_prereqs', reason: 'consent_expired', nextEligibleAt: null, noAnswerAttempts: 0 } }), live).codes).toBe('pending_prereqs/consent_expired');
  });

  it('a paused job or a halt holds every due call; an unreadable halt is "not known", never "yes"', () => {
    expect(classifyInProcess(person(1, {}), { live: false, halted: false })).toMatchObject({ willBeCalled: false, heldBy: 'job_paused' });
    expect(classifyInProcess(person(1, {}), { live: true, halted: true })).toMatchObject({ willBeCalled: false, heldBy: 'calling_halted' });
    expect(classifyInProcess(person(1, {}), { live: true, halted: null })).toMatchObject({ willBeCalled: null, heldBy: null });
  });

  // Calibration slice 3: the next try from the dialler's own rules (pipeline-store.ts nextTryOf).
  const dial = (at: string, over: Partial<HikuPipelineDial> = {}): HikuPipelineDial => ({
    at, istDate: new Date(Date.parse(at) + 330 * 60_000).toISOString().slice(0, 10), kind: 'no_answer_retry', outcome: 'no_answer', answered: false, reached: true, dayCounted: true, ...over,
  });
  const eng = (state: string, nextEligibleAt: string | null, over: Partial<NonNullable<HikuPipelinePerson['engagement']>> = {}) => ({ state, reason: null, nextEligibleAt, noAnswerAttempts: 1, sessionBound: false, ...over });
  const at = (iso: string) => Date.parse(iso);

  it('the owner\'s case: tried twice last evening, asked at night with next_eligible_at before the dials: the calling hours, with the last dial', () => {
    // Asked 01:45 IST on the 18th; dialled 18:30 and 20:50 IST on the 17th; the day rolled, so eligible.
    const p = person(1, { engagement: eng('eligible', '2026-12-17T07:00:00.000Z'), dials: [dial('2026-12-17T15:20:00.000Z'), dial('2026-12-17T13:00:00.000Z', { kind: 'initial' })], callbackOwed: false });
    const v = classifyInProcess(p, { ...live, now: at('2026-12-17T20:15:00.000Z') });
    expect(v).toMatchObject({
      reason: 'no_answer_retry_due', willBeCalled: true, nextTry: 'calling_hours', nextCallAt: '2026-12-18T03:30:00.000Z',
      lastDial: { at: '2026-12-17T15:20:00.000Z', outcome: 'no_answer', answered: false }, dialsThisCycle: 2, dialsTodayIst: 0,
    });
    // The same row in the calling hours: due now, and no time is made up.
    expect(classifyInProcess(p, { ...live, now: at('2026-12-18T05:00:00.000Z') })).toMatchObject({ nextTry: 'due_now', nextCallAt: null });
  });

  it('two tries today is the most: the next calling day, from 09:00 IST (0208 daily_attempt_exists)', () => {
    const p = person(1, { engagement: eng('awaiting_retry', '2026-12-17T03:30:00.000Z'), dials: [dial('2026-12-17T10:00:00.000Z'), dial('2026-12-17T03:40:00.000Z', { kind: 'initial' })], callbackOwed: false });
    expect(classifyInProcess(p, { ...live, now: at('2026-12-17T15:00:00.000Z') })).toMatchObject({ nextTry: 'next_calling_day', nextCallAt: '2026-12-18T03:30:00.000Z', dialsTodayIst: 2 });
  });

  it('one try today: a second no sooner than 5 hours after it (0095), or tomorrow when that is past 21:00 IST', () => {
    const morning = person(1, { engagement: eng('awaiting_retry', null), dials: [dial('2026-12-17T04:00:00.000Z', { kind: 'initial' })], callbackOwed: false });
    expect(classifyInProcess(morning, { ...live, now: at('2026-12-17T06:00:00.000Z') })).toMatchObject({ nextTry: 'same_day_retry', nextCallAt: '2026-12-17T09:00:00.000Z', dialsTodayIst: 1 });
    const evening = person(1, { engagement: eng('awaiting_retry', null), dials: [dial('2026-12-17T12:00:00.000Z', { kind: 'initial' })], callbackOwed: false });
    expect(classifyInProcess(evening, { ...live, now: at('2026-12-17T13:00:00.000Z') })).toMatchObject({ nextTry: 'next_calling_day', nextCallAt: '2026-12-18T03:30:00.000Z' });
    // Released after the 5 hours (eligible / same_day_retry_due): due now.
    const released = person(1, { engagement: eng('eligible', '2026-12-17T03:00:00.000Z', { reason: 'same_day_retry_due' }), dials: [dial('2026-12-17T04:00:00.000Z', { kind: 'initial' })], callbackOwed: false });
    expect(classifyInProcess(released, { ...live, now: at('2026-12-17T10:00:00.000Z') })).toMatchObject({ nextTry: 'due_now', nextCallAt: null, dialsTodayIst: 1 });
  });

  it('three dials that reached the phone: closed instead of called (0199), unless consent was given or a callback is owed', () => {
    const three = [dial('2026-12-17T04:00:00.000Z'), dial('2026-12-16T09:00:00.000Z'), dial('2026-12-15T09:00:00.000Z', { kind: 'initial' })];
    const p = person(1, { engagement: eng('eligible', '2026-12-17T03:00:00.000Z'), dials: three, callbackOwed: false });
    expect(classifyInProcess(p, { ...live, now: at('2026-12-17T10:00:00.000Z') })).toMatchObject({ reason: 'attempts_used_up', willBeCalled: false, nextTry: 'dial_limit', nextCallAt: null, dialsThisCycle: 3 });
    expect(classifyInProcess({ ...p, engagement: eng('eligible', null, { sessionBound: true }) }, { ...live, now: at('2026-12-17T10:00:00.000Z') }).reason).toBe('no_answer_retry_due');
    expect(classifyInProcess({ ...p, callbackOwed: true }, { ...live, now: at('2026-12-17T10:00:00.000Z') }).reason).toBe('no_answer_retry_due');
    // Unknown exemptions (not read) never close it on our word.
    expect(classifyInProcess({ ...p, callbackOwed: undefined }, { ...live, now: at('2026-12-17T10:00:00.000Z') }).reason).toBe('no_answer_retry_due');
  });

  it('a future next_eligible_at holds the try; outside the calling hours it moves to 09:00 IST; dials not read are "not known"', () => {
    const future = person(1, { engagement: eng('eligible', '2026-12-17T17:00:00.000Z'), dials: [dial('2026-12-16T10:00:00.000Z')], callbackOwed: false });
    expect(classifyInProcess(future, { ...live, now: at('2026-12-17T06:00:00.000Z') })).toMatchObject({ nextTry: 'calling_hours', nextCallAt: '2026-12-18T03:30:00.000Z' });
    const later = person(1, { engagement: eng('eligible', '2026-12-17T08:00:00.000Z'), lastAttempt: null, dials: [], callbackOwed: false });
    expect(classifyInProcess(later, { ...live, now: at('2026-12-17T06:00:00.000Z') })).toMatchObject({ reason: 'first_call_due', nextTry: 'not_before_next_eligible', nextCallAt: '2026-12-17T08:00:00.000Z' });
    const unread = person(1, { engagement: eng('eligible', '2026-12-17T03:00:00.000Z') });
    expect(classifyInProcess(unread, { ...live, now: at('2026-12-17T06:00:00.000Z') })).toMatchObject({ nextTry: 'not_known', nextCallAt: null, dialsThisCycle: null, dialsTodayIst: null });
    const booked = person(1, { callbackAt: '2026-12-18T09:30:00.000Z', engagement: eng('scheduled', null) });
    expect(classifyInProcess(booked, { ...live, now: at('2026-12-17T06:00:00.000Z') })).toMatchObject({ reason: 'callback_booked', nextTry: 'callback_time', nextCallAt: '2026-12-18T09:30:00.000Z' });
    // Without `now` the answer is exactly the slice 1 one.
    expect(classifyInProcess(unread, live)).toEqual({ reason: 'no_answer_retry_due', codes: null, nextCallAt: '2026-12-17T03:00:00.000Z', willBeCalled: true, heldBy: null });
  });

  it('review: due now and not dialled is "not known if called"; a time ahead keeps "will be called"; nothing past is "next"', () => {
    const p = person(1, { engagement: eng('eligible', '2026-12-17T03:00:00.000Z'), dials: [dial('2026-12-16T13:00:00.000Z')], callbackOwed: false });
    expect(classifyInProcess(p, { ...live, now: at('2026-12-17T06:00:00.000Z') })).toMatchObject({ nextTry: 'due_now', willBeCalled: null, nextCallAt: null });
    expect(classifyInProcess(p, { ...live, now: at('2026-12-17T20:00:00.000Z') })).toMatchObject({ nextTry: 'calling_hours', willBeCalled: true });
    // A booked slot already started: never shown as the next call.
    const slot = person(1, { callbackAt: '2026-12-17T05:00:00.000Z', engagement: eng('scheduled', null) });
    expect(classifyInProcess(slot, { ...live, now: at('2026-12-17T06:00:00.000Z') })).toMatchObject({ reason: 'callback_booked', nextTry: 'callback_time_passed', nextCallAt: null, willBeCalled: null });
    // A move between New Lead and Hello Christy (0208 stage_conflict) and a used no-answer budget: never called.
    expect(classifyInProcess({ ...p, routingBlocked: true }, { ...live, now: at('2026-12-17T06:00:00.000Z') })).toMatchObject({ nextTry: 'moved_between_lanes', nextCallAt: null, willBeCalled: false });
    expect(classifyInProcess({ ...p, engagement: eng('eligible', null, { noAnswerAttempts: 3, noAnswerLimit: 3 }) }, { ...live, now: at('2026-12-17T06:00:00.000Z') })).toMatchObject({ nextTry: 'no_answer_budget', nextCallAt: null, willBeCalled: false });
    // The words: the gap runs from the last try; "due now" names what the reads cannot see.
    expect(NEXT_TRY_WORDS.same_day_retry).toContain('after the last try');
    expect(NEXT_TRY_WORDS.due_now).toMatch(/routing lane.*WhatsApp.*consent.*resume.*another application/);
  });

  it('the dials are counted as the dialler counts them (0199 reached, 0208 per day) and a spent slot is owed a dial (0199)', () => {
    const rows = [
      { attempt_seq: 1, kind: 'initial', state: 'ended', outcome_class: 'no_answer', answered_at: null, admitted_at: '2026-12-17T04:00:00.000Z', ist_date: '2026-12-17' },
      { attempt_seq: 3, kind: 'no_answer_retry', state: 'abandoned', abandon_reason: 'infra_deferred', outcome_class: null, answered_at: null, admitted_at: '2026-12-17T09:00:00.000Z', ist_date: '2026-12-17' },
      { attempt_seq: 2, kind: 'no_answer_retry', state: 'ended', outcome_class: 'provider_error', answered_at: null, admitted_at: '2026-12-17T08:00:00.000Z', ist_date: '2026-12-17' },
    ];
    const d = dialsFromRows(rows);
    expect(d.map((x) => [x.at, x.reached, x.dayCounted])).toEqual([
      ['2026-12-17T09:00:00.000Z', false, false],
      ['2026-12-17T08:00:00.000Z', false, true],
      ['2026-12-17T04:00:00.000Z', true, true],
    ]);
    expect(callbackOwed(['2026-12-17T07:00:00.000Z'], rows)).toBe(true);
    expect(callbackOwed(['2026-12-17T03:00:00.000Z'], rows)).toBe(false);
    expect(callbackOwed([], rows)).toBe(false);
    expect(new Date(windowOpenAtOrAfter(at('2026-12-17T16:00:00.000Z'))).toISOString()).toBe('2026-12-18T03:30:00.000Z');
    expect(new Date(windowOpenAtOrAfter(at('2026-12-17T02:00:00.000Z'))).toISOString()).toBe('2026-12-17T03:30:00.000Z');
    expect(windowOpenAtOrAfter(at('2026-12-17T03:30:00.000Z'))).toBe(at('2026-12-17T03:30:00.000Z'));
    expect(new Date(windowOpenAtOrAfter(at('2026-12-17T15:30:00.000Z'))).toISOString()).toBe('2026-12-18T03:30:00.000Z');
  });

  it('the reader reads every dial of the chosen row, the spent slots and whether the row is bound to a session (one batch per table)', async () => {
    const tables: Record<string, Array<Record<string, unknown>>> = {
      ashby_job_mappings: [{ id: JOB, status: 'enabled', archived_at: null }],
      candidate_list_facts: [{ candidate_id: 'c1', ashby_job_mapping_id: JOB, candidate_group: 'in_process' }],
      candidates: [{ id: 'c1', name: 'Person A Example', owner_id: 'o1', phone_e164: null }],
      phone_engagements: [{ id: 'e1', candidate_id: 'c1', application_link_id: 'l1', state: 'eligible', state_reason: null, next_eligible_at: '2026-12-17T03:00:00.000Z', no_answer_attempts: 2, cycle_number: 1, session_id: null, created_at: '2026-12-15T00:00:00.000Z' }],
      ashby_application_links: [{ id: 'l1', job_mapping_id: JOB, terminal_state: null }],
      phone_call_attempts: [
        { engagement_id: 'e1', attempt_seq: 1, kind: 'initial', state: 'ended', abandon_reason: null, outcome_class: 'no_answer', answered_at: null, admitted_at: '2026-12-17T13:00:00.000Z', created_at: '2026-12-17T13:00:00.000Z', ist_date: '2026-12-17' },
        { engagement_id: 'e1', attempt_seq: 2, kind: 'no_answer_retry', state: 'ended', abandon_reason: null, outcome_class: 'busy', answered_at: null, admitted_at: '2026-12-17T15:20:00.000Z', created_at: '2026-12-17T15:20:00.000Z', ist_date: '2026-12-17' },
      ],
      phone_appointments: [{ engagement_id: 'e1', starts_at: '2026-12-17T10:00:00.000Z', status: 'missed' }],
      ashby_application_progress: [],
      phone_suppressions: [],
    };
    const selects: Record<string, string> = {};
    const client = {
      from(table: string) {
        let rows = [...(tables[table] ?? [])];
        const q = {
          select(cols: string) { selects[table] = cols; return q; },
          eq(col: string, v: unknown) { rows = rows.filter((r) => r[col] === v); return q; },
          in(col: string, vs: unknown[]) { rows = rows.filter((r) => vs.includes(r[col])); return q; },
          order() { return q; },
          limit() { return q; },
          then(resolve: (v: { data: unknown; error: null }) => unknown) { return Promise.resolve({ data: rows, error: null }).then(resolve); },
        };
        return q;
      },
    };
    const facts = await createSupabasePipelineReader(client as never)({ jobId: JOB, ownerId: null });
    expect(selects.phone_call_attempts).toContain('ist_date');
    expect(selects.phone_engagements).toContain('session_id');
    const p = facts.inProcess[0];
    expect(p.engagement).toMatchObject({ state: 'eligible', sessionBound: false });
    expect(p.dials?.map((d) => [d.at, d.outcome, d.reached, d.dayCounted])).toEqual([
      ['2026-12-17T15:20:00.000Z', 'busy', true, true],
      ['2026-12-17T13:00:00.000Z', 'no_answer', true, true],
    ]);
    // The missed slot at 15:30 IST was followed by a dial at 18:30 IST: no dial is owed to it.
    expect(p.callbackOwed).toBe(false);
    expect(p.callbackAt).toBeNull();
  });

  it('review: a batch of dials that comes back at the data API cap is "not read", never a short count', async () => {
    const many = Array.from({ length: 1_000 }, (_, i) => ({ engagement_id: 'e1', attempt_seq: 1_000 - i, kind: 'no_answer_retry', state: 'ended', abandon_reason: null, outcome_class: 'no_answer', answered_at: null, admitted_at: '2026-12-17T13:00:00.000Z', created_at: '2026-12-17T13:00:00.000Z', ist_date: '2026-12-17' }));
    const tables: Record<string, Array<Record<string, unknown>>> = {
      ashby_job_mappings: [{ id: JOB, status: 'enabled', archived_at: null }],
      candidate_list_facts: [{ candidate_id: 'c1', ashby_job_mapping_id: JOB, candidate_group: 'in_process' }],
      candidates: [{ id: 'c1', name: 'Person A Example', owner_id: 'o1', phone_e164: null }],
      phone_engagements: [{ id: 'e1', candidate_id: 'c1', application_link_id: 'l1', state: 'eligible', state_reason: null, next_eligible_at: null, no_answer_attempts: 1, no_answer_limit: 3, cycle_number: 1, session_id: null, created_at: '2026-12-15T00:00:00.000Z' }],
      ashby_application_links: [{ id: 'l1', job_mapping_id: JOB, terminal_state: null, routing_block: 'stage_conflict' }],
      phone_call_attempts: many,
      phone_appointments: [], ashby_application_progress: [], phone_suppressions: [],
    };
    const client = {
      from(table: string) {
        let rows = [...(tables[table] ?? [])];
        const q = {
          select() { return q; },
          eq(col: string, v: unknown) { rows = rows.filter((r) => r[col] === v); return q; },
          in(col: string, vs: unknown[]) { rows = rows.filter((r) => vs.includes(r[col])); return q; },
          order() { return q; },
          limit(n: number) { rows = rows.slice(0, n); return q; },
          then(resolve: (v: { data: unknown; error: null }) => unknown) { return Promise.resolve({ data: rows, error: null }).then(resolve); },
        };
        return q;
      },
    };
    const p = (await createSupabasePipelineReader(client as never)({ jobId: JOB, ownerId: null })).inProcess[0];
    expect(p.dials).toBeUndefined();
    expect(p.callbackOwed).toBeUndefined();
    expect(p.routingBlocked).toBe(true);
    expect(p.engagement).toMatchObject({ noAnswerLimit: 3 });
    expect(classifyInProcess({ ...p, routingBlocked: false }, { ...live, now: at('2026-12-17T06:00:00.000Z') })).toMatchObject({ nextTry: 'not_known', dialsThisCycle: null, willBeCalled: null });
  });

  it('the do-not-call digest is the register\'s (hex sha-256 of the number as text)', () => {
    expect(phoneDigest('+910000011111')).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('job.pipeline: the tool', () => {
  const facets = {
    total: 9, group_total: 9, group_pending: 0, facts_as_of: '2026-12-17T06:00:00.000Z',
    group: { in_process: 3, select: 3, borderline: 0, reject: 1, no_response: 0, disconnected: 1, advanced: 1, hired: 0 },
    group_sub: { abandoned_hung_up: 1 },
    recommendation: { advance: 3, reject: 1 },
    ta_decision: { advance: { accepted: 1, rejected: 1, pending: 1, untracked: 0 }, hold: { accepted: 0, rejected: 0, pending: 0, untracked: 0 }, reject: { accepted: 0, rejected: 0, pending: 0, untracked: 1 } },
  };
  const facts: HikuPipelineFacts = {
    mapping: { status: 'enabled', archived: false },
    inProcess: [person(1, {}), person(2, { doNotCall: true }), person(3, { lastAttempt: null, engagement: { state: 'eligible', reason: null, nextEligibleAt: '2026-12-18T03:45:00.000Z', noAnswerAttempts: 0 } })],
    truncated: false,
  };

  function harness(routes: Record<string, { status: number; body: unknown }>, read = async () => facts) {
    const seen: Array<{ method: string; path: string; body: unknown }> = [];
    const call = async (method: string, path: string, _params: unknown, body: unknown) => {
      seen.push({ method, path, body });
      const r = routes[`${method} ${path}`];
      if (!r) return { status: 'failed' as const, code: 'not_found', httpStatus: 404 };
      if (r.status === 404) return { status: 'failed' as const, code: 'not_found', httpStatus: 404 };
      return { status: 'ok' as const, raw: r.body, httpStatus: r.status };
    };
    const tools = createPipelineTools({ routes: { call } as never, facts: read, clock: () => Date.parse('2026-12-17T06:00:00.000Z') });
    return { seen, registry: new HikuToolRegistry(tools) };
  }

  async function run(registry: HikuToolRegistry, args: Record<string, unknown>, role: 'admin' | 'interviewer' = 'admin') {
    const rows: unknown[] = [];
    const recorder: HikuToolRecorder = {
      insertToolCall: async (row) => {
        rows.push(row);
        return { inserted: true, row: { ...row, state: 'executing', startedAt: '', finishedAt: null, httpStatus: null, resultSummary: null, refusalCode: null } as never };
      },
      setToolCallVerification: async () => true,
      finishToolCall: async (f) => {
        rows.push(f);
        return true;
      },
    };
    const config = hikuTestConfig({});
    const outcome = await executeToolCall({
      registry,
      limits: new HikuTurnToolLimits(config.limits),
      recorder,
      access: { role, capabilities: config.capabilities },
      call: { tool: 'job.pipeline', args },
      ctx: { userId: 'u1', role, conversationId: 'c1', turnId: 't1', step: 1, idx: 0, signal: new AbortController().signal },
      newId: () => crypto.randomUUID(),
      timeoutMs: 5_000,
    });
    return { outcome, rows };
  }

  it('whole-job groups from the list, reasons for In process, verdicts by Ashby decision, what is not known', async () => {
    const { seen, registry } = harness({
      'POST /api/candidates/facets': { status: 200, body: facets },
      'GET /api/phone/halt-state': { status: 200, body: { admission: { halted: false } } },
      'GET /api/candidates/ashby-jobs': { status: 200, body: { jobs: [{ id: JOB, name: 'Customer Success Associate' }] } },
      'POST /api/candidates/page': { status: 200, body: { total: 3, rows: facts.inProcess.map((p) => ({ id: p.candidateId, name: p.name, latest_recommendation: null, ta_decision: null })) } },
    });
    const { outcome } = await run(registry, { job_id: JOB, group: 'in_process' });
    expect(outcome.kind).toBe('ok');
    expect(seen[0]).toEqual({ method: 'POST', path: '/api/candidates/facets', body: { job: JOB, rubric_group: '0' } });
    expect(seen.find((s) => s.path === '/api/candidates/page')?.body).toEqual({ job: JOB, group: 'in_process', page: '1', size: '50' });
    const data = (outcome as unknown as { result: { data: Record<string, unknown> } }).result.data;
    expect(data).toMatchObject({
      job: 'Customer Success Associate', job_status: 'live', scope: 'everyone in this job', everyone_in_this_job: 9, calling_halted: false,
      groups: expect.arrayContaining([{ group: 'In process', count: 3 }, { group: 'Select', count: 3 }]),
      disconnected_by: [{ as: 'Hung up', count: 1 }],
      scored_by_ashby_decision: expect.arrayContaining([{ verdict: 'Select', total: 3, accepted: 1, rejected: 1, pending: 1, unknown: 0 }]),
    });
    const ip = data.in_process as { by_reason: Array<Record<string, unknown>>; examined: number };
    expect(ip.examined).toBe(3);
    expect(ip.by_reason).toEqual([
      expect.objectContaining({ reason: 'first_call_due', count: 1, will_be_called_without_anyone_acting: 1, next_call_ist_earliest: '2026-12-18 09:15' }),
      expect.objectContaining({ reason: 'no_answer_retry_due', count: 1, will_be_called_without_anyone_acting: 1, next_call_ist_earliest: '2026-12-18 10:00' }),
      expect.objectContaining({ reason: 'do_not_call', count: 1, will_be_called_without_anyone_acting: 0 }),
    ]);
    expect((data.group_list as { people: Array<Record<string, unknown>> }).people[0]).toMatchObject({ name: 'Person A Example', reason: 'No answer, retry due', next_call_ist: '2026-12-18 10:00', will_be_called_without_anyone_acting: true });
    // Slice 1 review: the standing limits are in cannot_tell (said only when the question turns on them);
    // not_derived holds only what could not be read this time.
    expect(data.not_derived).toBeUndefined();
    expect(JSON.stringify(data.cannot_tell)).toMatch(/archived/);
    // Stored: counts and codes, never a name.
    expect(JSON.stringify((outcome as unknown as { result: { summary: unknown } }).result.summary)).not.toMatch(/Person A Example/);
  });

  it('calibration slice 3: overdue retries carry the last dial and the next try, never a past time as "next"', async () => {
    const overdue: HikuPipelineFacts = {
      mapping: { status: 'enabled', archived: false },
      inProcess: [1, 2].map((n) => person(n, {
        engagement: { state: 'eligible', reason: null, nextEligibleAt: '2026-12-17T03:00:00.000Z', noAnswerAttempts: 2, sessionBound: false },
        dials: [
          { at: `2026-12-17T15:${10 * n}:00.000Z`, istDate: '2026-12-17', kind: 'no_answer_retry', outcome: n === 1 ? 'no_answer' : 'busy', answered: false, reached: true, dayCounted: true },
          { at: '2026-12-17T09:00:00.000Z', istDate: '2026-12-17', kind: 'initial', outcome: 'no_answer', answered: false, reached: true, dayCounted: true },
        ],
        callbackOwed: false,
      })),
      truncated: false,
    };
    const routes = {
      'POST /api/candidates/facets': { status: 200, body: { ...facets, group: { ...facets.group, in_process: 2 } } },
      'GET /api/phone/halt-state': { status: 200, body: { admission: { halted: false } } },
      'GET /api/candidates/ashby-jobs': { status: 200, body: { jobs: [{ id: JOB, name: 'Customer Success Associate' }] } },
      'POST /api/candidates/page': { status: 200, body: { total: 2, rows: overdue.inProcess.map((p) => ({ id: p.candidateId, name: p.name, latest_recommendation: null, ta_decision: null })) } },
    };
    const seen: unknown[] = [];
    const call = async (method: string, path: string) => {
      seen.push(path);
      const r = routes[`${method} ${path}` as keyof typeof routes];
      return r ? { status: 'ok' as const, raw: r.body, httpStatus: 200 } : { status: 'failed' as const, code: 'not_found', httpStatus: 404 };
    };
    // Asked at 01:45 IST on the 18th, as the owner did.
    const registry = new HikuToolRegistry(createPipelineTools({ routes: { call } as never, facts: async () => overdue, clock: () => Date.parse('2026-12-17T20:15:00.000Z') }));
    const { outcome } = await run(registry, { job_id: JOB, group: 'in_process' });
    const data = (outcome as unknown as { result: { data: Record<string, unknown> } }).result.data;
    const bucket = (data.in_process as { by_reason: Array<Record<string, unknown>> }).by_reason[0];
    expect(bucket).toMatchObject({
      reason: 'no_answer_retry_due', count: 2, next_call_ist_earliest: '2026-12-18 09:00', next_call_ist_latest: '2026-12-18 09:00',
      last_dial_ist_earliest: '2026-12-17 20:40', last_dial_ist_latest: '2026-12-17 20:50', dialled_today_ist: 0,
      next_try: [{ rule: 'calling_hours', words: expect.stringContaining('09:00 to 21:00 IST'), count: 2 }],
    });
    expect((data.group_list as { people: Array<Record<string, unknown>> }).people[1]).toMatchObject({
      last_dial_ist: '2026-12-17 20:50', last_dial_outcome: 'busy', dials_this_cycle: 2, dials_today_ist: 0, next_call_ist: '2026-12-18 09:00',
    });
    expect(String(data.next_call_is)).toMatch(/EARLIEST/);
    // The stale 08:30 IST next_eligible_at of the 17th is shown nowhere.
    expect(JSON.stringify(data)).not.toContain('2026-12-17 08:30');
  });

  it('the list off is list_unavailable and nothing else is read; unreadable phone facts are said, never zeros', async () => {
    const off = harness({});
    const r = await run(off.registry, { job_id: JOB });
    expect(r.outcome).toMatchObject({ kind: 'failed', code: 'list_unavailable' });
    expect(off.seen).toHaveLength(1);
    const down = harness({ 'POST /api/candidates/facets': { status: 200, body: facets } }, async () => {
      throw new Error('down');
    });
    const d = await run(down.registry, { job_id: JOB });
    const data = (d.outcome as unknown as { result: { data: Record<string, unknown> } }).result.data;
    expect(data.in_process).toBeNull();
    expect(data.calling_halted).toBeNull();
    expect((data.not_derived as string[]).join(' ')).toMatch(/phone records could not be read/);
    expect((data.not_derived as string[]).join(' ')).toMatch(/halt state could not be read/);
  });

  it('a job by name: one match is used, several or none come back as matches; exactly one of name and id', async () => {
    const jobs = { jobs: [
      { id: JOB, name: 'Customer Success Associate', status: 'enabled' },
      { id: 'ffffffff-6666-4666-8666-000000000001', name: 'Sales Program Advisor US', status: 'enabled' },
      { id: 'ffffffff-6666-4666-8666-000000000004', name: 'Sales Program Advisor US: Lexy mock call', status: 'enabled' },
    ] };
    const base = {
      'POST /api/candidates/facets': { status: 200, body: facets },
      'GET /api/phone/halt-state': { status: 200, body: { admission: { halted: false } } },
      'GET /api/candidates/ashby-jobs': { status: 200, body: jobs },
    };
    const one = harness(base);
    const r1 = await run(one.registry, { job_name: '  customer success associate ' });
    expect(r1.outcome.kind).toBe('ok');
    expect(one.seen[0]).toMatchObject({ path: '/api/candidates/ashby-jobs' });
    expect(one.seen.find((s) => s.path === '/api/candidates/facets')?.body).toEqual({ job: JOB, rubric_group: '0' });
    // The jobs list is read once, not again for the job's name.
    expect(one.seen.filter((s) => s.path === '/api/candidates/ashby-jobs')).toHaveLength(1);
    expect((r1.outcome as unknown as { result: { data: Record<string, unknown> } }).result.data.job).toBe('Customer Success Associate');
    // An exact name wins alone even when a longer name holds it.
    const exact = harness(base);
    expect(((await run(exact.registry, { job_name: 'Sales Program Advisor US' })).outcome as unknown as { result: { data: Record<string, unknown> } }).result.data.job).toBe('Sales Program Advisor US');
    const several = harness(base);
    const r2 = await run(several.registry, { job_name: 'advisor' });
    const d2 = (r2.outcome as unknown as { result: { data: Record<string, unknown> } }).result.data;
    expect(d2).toMatchObject({ job_resolved: false, matches: [expect.objectContaining({ name: 'Sales Program Advisor US' }), expect.objectContaining({ name: 'Sales Program Advisor US: Lexy mock call' })] });
    expect(several.seen.map((s) => s.path)).toEqual(['/api/candidates/ashby-jobs']);
    const none = harness(base);
    expect(((await run(none.registry, { job_name: 'Data Engineer' })).outcome as unknown as { result: { data: Record<string, unknown> } }).result.data).toMatchObject({ job_resolved: false, matches: [] });
    for (const args of [{}, { job_id: JOB, job_name: 'Customer Success Associate' }, { job_name: 'x' }]) {
      expect((await run(none.registry, args)).outcome, JSON.stringify(args)).toMatchObject({ kind: 'refused', code: 'invalid_args' });
    }
  });

  it('the owner\'s own wording finds the job, a sibling that differs by one word gives choices, near matches are offered', () => {
    const job = (id: string, name: string) => ({ id: `ffffffff-6666-4666-8666-00000000000${id}`, name, status: 'enabled' });
    const us = job('5', 'Program Advisor - US (AI Programs)');
    const india = job('6', 'Program Advisor - India (AI Programs)');
    const nonAi = job('7', 'Program Advisor - US (Non-AI Programs)');
    const other = job('3', 'Customer Success Associate');
    const names = (jobs: unknown[], asked: string) => matchJobs({ jobs }, asked).map((m) => `${m.name}${m.near ? ' (near)' : ''}`);
    for (const asked of ['us program advisors ai programs role', 'program advisors us ai program role']) {
      // Sibling absent, then present (India lacks "us"): the US job alone, so it resolves.
      expect(names([us, other], asked), asked).toEqual(['Program Advisor - US (AI Programs)']);
      expect(names([us, india, other], asked), asked).toEqual(['Program Advisor - US (AI Programs)']);
      // A sibling holding every word too (US Non-AI): both, never a silent pick.
      expect(names([us, nonAi, other], asked), asked).toEqual(['Program Advisor - US (AI Programs)', 'Program Advisor - US (Non-AI Programs)']);
    }
    // No "us" or "india": both siblings.
    expect(names([us, india], 'program advisor ai role')).toEqual(['Program Advisor - US (AI Programs)', 'Program Advisor - India (AI Programs)']);
    // No job holds every word: the closest by shared words, marked near, never "no such job".
    expect(names([us, india, other], 'us program advisors sales')).toEqual(['Program Advisor - US (AI Programs) (near)', 'Program Advisor - India (AI Programs) (near)']);
    expect(names([other], 'data engineer role')).toEqual([]);
    expect(wordStem('programs')).toBe('program');
    expect(wordStem('us')).toBe('us');
    expect(wordStem('class')).toBe('class');
  });

  it('a near match is never taken as the job; a resolved name is named in the answer', async () => {
    const jobs = { jobs: [{ id: JOB, name: 'Program Advisor - US (AI Programs)', status: 'enabled' }] };
    const base = { 'POST /api/candidates/facets': { status: 200, body: facets }, 'GET /api/candidates/ashby-jobs': { status: 200, body: jobs } };
    const near = harness(base);
    const d1 = ((await run(near.registry, { job_name: 'us program advisor sales' })).outcome as unknown as { result: { data: Record<string, unknown> } }).result.data;
    expect(d1).toMatchObject({ job_resolved: false, matches: [expect.objectContaining({ near: true })] });
    expect(String(d1.next)).toMatch(/never say the job does not exist/);
    expect(near.seen.map((s) => s.path)).toEqual(['/api/candidates/ashby-jobs']);
    const hit = harness(base);
    const d2 = ((await run(hit.registry, { job_name: 'us program advisors ai programs role' })).outcome as unknown as { result: { data: Record<string, unknown> } }).result.data;
    expect(d2).toMatchObject({ job: 'Program Advisor - US (AI Programs)', job_found_from_your_words: 'us program advisors ai programs role' });
  });

  it('truncated comes from the list\'s own count: a read capped at 1,000 rows with more on the list', () => {
    const many: HikuPipelineFacts = { mapping: { status: 'enabled', archived: false }, inProcess: Array.from({ length: 1_000 }, (_, i) => person(1 + (i % 20), {})), truncated: true };
    const shape = (inProcessOnList: number) => shapeJobPipeline({ job_id: JOB, group: null, role: 'admin', facets: { ...facets, group: { ...facets.group, in_process: inProcessOnList } }, halt: null, jobs: null, list: null, facts: many }).data.in_process as Record<string, unknown>;
    expect(shape(1_250).truncated).toBe(true);
    expect(shape(1_000).truncated).toBeUndefined();
  });

  it('an unknown job is job_not_found; a bad group or extra key is refused before any read', async () => {
    const { registry, seen } = harness({ 'POST /api/candidates/facets': { status: 200, body: facets } }, async () => ({ mapping: null, inProcess: [], truncated: false }));
    expect((await run(registry, { job_id: JOB })).outcome).toMatchObject({ kind: 'failed', code: 'job_not_found' });
    seen.length = 0;
    for (const args of [{ job_id: JOB, group: 'in_progress' }, { job_id: JOB, page: 2 }, { job_id: 'x' }]) {
      expect((await run(registry, args)).outcome, JSON.stringify(args)).toMatchObject({ kind: 'refused', code: 'invalid_args' });
    }
    expect(seen).toHaveLength(0);
  });

  it('an interviewer gets the whole job, word for word what an admin gets (M056)', () => {
    const as = (role: string) => shapeJobPipeline({ job_id: JOB, group: null, role, facets, halt: null, jobs: null, list: null, facts });
    expect(as('interviewer')).toEqual(as('admin'));
    expect(as('interviewer').data).toMatchObject({ scope: 'everyone in this job', everyone_in_this_job: 9 });
    expect(as('interviewer').data).not.toHaveProperty('your_candidates_in_this_job');
  });

  it('whoever is limited to their own records is told so', () => {
    const shaped = shapeJobPipeline({ job_id: JOB, group: null, role: 'no such role', facets, halt: null, jobs: null, list: null, facts });
    expect(shaped.data.scope).toMatch(/your own candidates/);
    // Slice 1 review (q18): the scope is in the total's own name; there is no bare total to drop it from.
    expect(shaped.data.your_candidates_in_this_job).toBe(9);
    expect(shaped.data).not.toHaveProperty('total');
    expect(shaped.data).not.toHaveProperty('everyone_in_this_job');
    expect(String(shaped.data.counted_over)).toMatch(/other people's candidates are not counted/);
  });
});
