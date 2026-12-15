/**
 * Ask Hiku: dialler control, slice S10 (design 2.6; rulings R4, R33, R36, R45, R46, R59).
 *
 *   dialler.pause_all  POST /api/phone/halt        live  admin  HIKU_DIALLER_CONTROL_ENABLED (off)
 *   dialler.resume     POST /api/phone/halt/clear  live  admin  HIKU_DIALLER_RESUME_ENABLED (off; recommended to stay off)
 *
 * Both run only from a confirmed card, through the existing routes as the confirming admin (whose id
 * the halt rows record: `set_phone_halt` / `clear_phone_halt` take the actor, and a clear without one
 * is refused, 0114 C10b). One route call per handler; read-back of the halt state.
 *
 * WHAT A CLICK DOES (R59), checked in the code:
 *  - One switch for everything: the single `phone_control` row (`PHONE_CONTROL_KEY = 'default'`,
 *    lib/phone-screening/vocabulary.ts) is read by every admission (`admit_phone_attempt`, newest body
 *    0130 section 3, halt read at :418; 0114 :3361-3371), for every kind ('initial',
 *    'no_answer_retry', 'reconnect', 'scheduled', 0114 :3210): a halt stops new calls for EVERY job.
 *  - A call in progress is not cut: the attempt heartbeat (`heartbeat_phone_attempt_by_epoch`, 0045
 *    :125) and the voice worker (app/voice-livekit/phone.py) never read `phone_control`.
 *  - Retries and first calls are refused at admission while halted and stay where they are (no state
 *    change); the due pass offers them again after the clear. A reconnect is refused too, and the
 *    partial-finalize sweep (0125 section 4, `v_reconnect_hold` = 30 min) closes and scores a dropped
 *    call whose reconnect is still pending 30 minutes after its leg ended (S10 review, traced).
 *  - A booked callback whose slot passes while halted is HELD by `expire_phone_appointments` (0114
 *    :2788-2860, "a slot passed during an operator halt was not the candidate's miss"), run by the
 *    runtime's `phone-maintain` loop (lib/phone-runtime/runtime.ts :1393-1400, default grace 900 s):
 *    after the lift it gets one grace to be admitted; once 21:00 IST passes on its own day it is
 *    marked missed and the engagement goes back to `eligible` for an ordinary call (0114 :2915-2925).
 *  - Clearing wakes the due pass at once (`wake('phone:due')`, routes/phone.ts after the clear); the
 *    pass runs every 15 s by default (`PHONE_RUNTIME_DUE_MS`, lib/phone-runtime/config.ts :120), at
 *    most 10 calls at a time (`phone_max_concurrent`, 0170 header) within the daily dial cap
 *    (`phone_max_daily_dials`, 0170), inside the IST window (admission's window check).
 *  - Lexy (R1) never reads `phone_control` (no reference under lib/r1 or the r1 routes).
 *
 * WHICH HALTS MAY BE CLEARED: nothing in the code raises a phone halt automatically (the only
 * writers are POST /halt and its compensating re-halt in routes/phone.ts); every halt is a person's
 * choice of reason. Only `operator_pause` (the everyday pause, the one Mission Control's own Resume
 * offers, 0110 header) may be cleared here. `provider_incident`, `cost_control`, `legal_hold` and
 * `emergency_stop` are safety halts: refused with a fixed sentence that points to Mission Control. A
 * missing control row reads as halted (`halt_unreadable`) and is never cleared.
 *
 * Counts (R59): /api/phone/health gives fleet-wide `engagements_by_state` and `concurrency.live`.
 * The resume card shows the people waiting (eligible + awaiting_retry + scheduled + reconnecting,
 * across all jobs: some may be on paused jobs or not due yet, which the card says); the pause card
 * shows the calls in progress. The halt's ONLY material fact is the reason asked for (S10 review M1,
 * R63): nothing read can supersede an emergency stop. The resume's queue is material as a BAND (0,
 * 1-5, 6-20, 21-50, 51-100, 101-250, 251-500, 501-1000, more): the queue drains and fills all the
 * time, so an exact count would supersede nearly every card, while a card that said 3 never executes
 * against 300.
 *
 * The halt's decision audit fails open (registry `auditFailOpen`, confirm.ts): `set_phone_halt` writes
 * its own audit_events row in the same transaction as the halt (0114 :4733-4745, override
 * `phone_admission_halt_set`), and the route's request audit never undoes a halt (routes/phone.ts).
 *
 * Owner test gate (S10 review S2, lib/phone-runtime/due-loop.ts :575-583): a gate dials only while
 * the halt in force is `operator_pause`; with the halt cleared and a gate still active the due pass
 * answers `halted` and dials nobody, the gate included, until the gate expires (10 minutes, set by
 * the test-gate route in routes/candidates.ts).
 *
 * Claims (S10): `dialler.pause_all` claims `pause` (calling as a whole), `dialler.resume` claims
 * `resume`; a sentence that names a job is `job_pause` / `live` (guards/claims.ts), so neither a halt
 * nor a single job's pause unlocks the other. An unresolved halt never blocks another halt
 * (`unresolvedBlocks: false`: halting is idempotent and the safe direction, 0110 escalates).
 */

import { z } from 'zod';
import {
  HIKU_DIALLER_CARD,
  HIKU_DIALLER_FACT as F,
  HIKU_DIALLER_LABELS,
  HIKU_DIALLER_LINES as L,
  HIKU_DIALLER_TEXT as T,
  HIKU_DIALLER_VALUE as V,
  HIKU_HALT_OUTCOME as HALT,
  HIKU_HALT_REASON_LABELS,
  HIKU_RESUME_OUTCOME as RESUME,
  HIKU_STOP_AGAIN_NOTE,
} from '../dialler-messages.js';
import { fillTemplate } from '../messages.js';
import { HIKU_READ_ROUTES, type HikuRouteClient, type HikuRouteSpec } from '../route-client.js';
import type { HikuVerifyCheckResult, HikuVerifySpec } from '../verify.js';
import type { HikuHandlerResult, HikuLivePreview, HikuPreviewRefusal, HikuToolContext, HikuToolDefinition } from './registry.js';
import { obj } from './setup-shapers.js';

export const HIKU_DIALLER_ROUTES = Object.freeze({
  halt: { method: 'POST', template: '/api/phone/halt', params: {} },
  haltClear: { method: 'POST', template: '/api/phone/halt/clear', params: {} },
} as const satisfies Record<string, HikuRouteSpec>);

export const HIKU_DIALLER_ROUTE_LIST: readonly HikuRouteSpec[] = Object.freeze(Object.values(HIKU_DIALLER_ROUTES));

export interface HikuDiallerToolDeps {
  routes: Pick<HikuRouteClient, 'call'>;
  clock?: () => number;
}

/**
 * 0110's total order (0110 header "THE RULE", and the array inlined in its `set_phone_halt`): a
 * stronger reason escalates a halt in force, a weaker or equal one changes nothing.
 */
export const HALT_PRECEDENCE = ['operator_pause', 'cost_control', 'provider_incident', 'legal_hold', 'emergency_stop'] as const;

/**
 * The phone domain's closed list of halt reasons, kept here as words: only the files enumerated in
 * phone-screening-structural.test.ts may import that module, and these tools go through the phone routes.
 * hiku-dialler-halt-reasons.test.ts fails if this list and the domain's ever differ.
 */
export const HALT_REASONS = HALT_PRECEDENCE;
export type HaltReason = (typeof HALT_REASONS)[number];
/** The only halt Hiku may clear. */
export const CLEARABLE_HALT: HaltReason = 'operator_pause';
/** S10 review S1: a resume card lives two minutes (the default card life is longer). */
export const RESUME_CARD_SECONDS = 120;
/** S10 review M1 / R63: the halt preview's own read waits at most this long (below the smallest tool timeout, 1 s), then the card shows Unknown. */
export const HALT_PREVIEW_READ_MS = 800;

const reasonEnum = z.enum(HALT_REASONS);
export const pauseAllInput = z.object({ reason: reasonEnum }).strict();
/** The halt in force must be named (routes/phone.ts /halt/clear, `phoneHaltClearSchema`). */
export const resumeInput = z.object({ halt_reason: reasonEnum }).strict();
type PauseArgs = z.infer<typeof pauseAllInput>;
type ResumeArgs = z.infer<typeof resumeInput>;

type Failed = HikuPreviewRefusal;

function refuse(code: string, notice: string, done = false): Failed {
  return done ? { status: 'failed', code, notice, done: true } : { status: 'failed', code, notice };
}

const BANDS: ReadonlyArray<[number, string]> = [[0, '0'], [5, '1-5'], [20, '6-20'], [50, '21-50'], [100, '51-100'], [250, '101-250'], [500, '251-500'], [1000, '501-1000']];

/** The material band of a count (the resume card's queue); null when it could not be read. */
export function countBand(n: number | null): string | null {
  if (n === null) return null;
  for (const [max, band] of BANDS) if (n <= max) return band;
  return 'over_1000';
}

/** The rank of a halt reason in 0110's order; -1 for anything else (an unreadable or unknown reason). */
export function haltRank(reason: unknown): number {
  return typeof reason === 'string' ? HALT_PRECEDENCE.indexOf(reason as HaltReason) : -1;
}

export interface DiallerState {
  /** Phone screening switched on, as the server that answered reads it (process-local). */
  enabled: boolean | null;
  halted: boolean | null;
  /** The reason in force (0110: the most restrictive raised), or null. */
  reason: HaltReason | 'halt_unreadable' | null;
  inProgress: number | null;
  waiting: number | null;
  windowOpen: boolean | null;
  openIst: string | null;
  closeIst: string | null;
}

const HHMM = /^\d{2}:\d{2}$/;
const WAITING_STATES = ['eligible', 'awaiting_retry', 'scheduled', 'reconnecting'] as const;

function count(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null;
}

/** GET /api/phone/health (or /halt-state, which carries only the switch) as the cards need it. */
export function diallerFrom(raw: unknown): DiallerState {
  const r = obj(raw) ?? {};
  const a = obj(r.admission);
  const w = obj(r.window);
  const c = obj(r.concurrency);
  const states = obj(r.engagements_by_state);
  let waiting: number | null = null;
  if (states) {
    waiting = 0;
    for (const s of WAITING_STATES) {
      const n = states[s] === undefined ? 0 : count(states[s]);
      if (n === null) {
        waiting = null;
        break;
      }
      waiting += n;
    }
  }
  const rawReason = a?.halt_reason;
  const reason = rawReason === 'halt_unreadable' || (typeof rawReason === 'string' && (HALT_REASONS as readonly string[]).includes(rawReason))
    ? (rawReason as DiallerState['reason'])
    : null;
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : null,
    halted: a && typeof a.halted === 'boolean' ? a.halted : null,
    reason,
    inProgress: c ? count(c.live) : null,
    waiting,
    windowOpen: w && typeof w.open_now === 'boolean' ? w.open_now : null,
    openIst: w && typeof w.open_ist === 'string' && HHMM.test(w.open_ist) ? w.open_ist : null,
    closeIst: w && typeof w.close_ist === 'string' && HHMM.test(w.close_ist) ? w.close_ist : null,
  };
}

export const UNKNOWN_STATE: DiallerState = Object.freeze({ enabled: null, halted: null, reason: null, inProgress: null, waiting: null, windowOpen: null, openIst: null, closeIst: null });

/** A per-turn limit is passed up as its code for the resume (the engine words it). */
class DiallerReadLimit extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** Any read failure, limit or slow answer becomes the unknown state (the halt's preview: R63). */
function readOrUnknown(work: Promise<DiallerState>, ms: number): Promise<DiallerState> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(UNKNOWN_STATE), ms);
    (timer as { unref?: () => void }).unref?.();
    work.then(
      (s) => {
        clearTimeout(timer);
        resolve(s);
      },
      () => {
        clearTimeout(timer);
        resolve(UNKNOWN_STATE);
      },
    );
  });
}

async function readHealth(deps: HikuDiallerToolDeps, ctx: HikuToolContext, options: { noBlock?: boolean } = {}): Promise<DiallerState> {
  const read = await deps.routes.call('GET', HIKU_READ_ROUTES.phoneHealth.template, {}, undefined, ctx, undefined, options);
  if (read.status === 'rate_limited') throw new DiallerReadLimit('rate_limited');
  if (read.status === 'failed' && read.code === 'loopback_limit') throw new DiallerReadLimit('loopback_limit');
  return read.status === 'ok' ? diallerFrom(read.raw) : UNKNOWN_STATE;
}

const IST_TIME = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function queueValue(n: number | null, nowMs: number): string {
  return n === null ? V.unknown : fillTemplate(V.about, { count: String(n), time: IST_TIME.format(new Date(nowMs)) });
}

function label(n: number | null): string {
  return n === null ? V.unknown : String(n);
}

function windowValue(s: DiallerState): string {
  if (s.windowOpen === true && s.openIst && s.closeIst) return fillTemplate(V.windowOpen, { open: s.openIst, close: s.closeIst });
  if (s.windowOpen === false && s.openIst) return fillTemplate(V.windowClosed, { open: s.openIst });
  return V.unknown;
}

export function createDiallerTools(deps: HikuDiallerToolDeps): HikuToolDefinition[] {
  const clock = deps.clock ?? Date.now;
  const post = (spec: HikuRouteSpec, reason: HaltReason, ctx: HikuToolContext, essential = false): Promise<HikuHandlerResult> => {
    // The body the route's own schema takes (`phoneHaltSchema` / `phoneHaltClearSchema`), checked here too.
    if (!(HALT_REASONS as readonly string[]).includes(reason)) return Promise.resolve({ status: 'failed', code: 'invalid_route_body' });
    return deps.routes.call('POST', spec.template, {}, { reason }, ctx, undefined, { essential });
  };
  const haltState = async (ctx: HikuToolContext): Promise<DiallerState | null> => {
    const read = await deps.routes.call('GET', HIKU_READ_ROUTES.phoneHaltState.template, {}, undefined, ctx);
    const s = read.status === 'ok' ? diallerFrom(read.raw) : null;
    return s && s.halted !== null ? s : null;
  };

  /**
   * The halt's read-back (S10 review M2, R63): verified only when calling is halted AND the reason in
   * force ranks at least as high as the one asked for (0110's order); the same in reconcile.
   */
  const haltReadBack: HikuVerifySpec<PauseArgs> = {
    name: 'the halt read-back',
    reads: 1,
    mismatchTemplate: HALT.mismatch,
    unavailableTemplate: HALT.unavailable,
    async run({ args, ctx }) {
      const s = await haltState(ctx);
      if (!s) return [{ name: 'the halt read-back', outcome: 'unavailable' }];
      const asked = haltRank(args.reason);
      const ok = s.halted === true && asked >= 0 && haltRank(s.reason) >= asked;
      if (!ok) return [{ name: 'halt', outcome: 'different', field: 'the calling halt', facts: { halted: s.halted } }];
      const inForce = s.reason && s.reason !== 'halt_unreadable' ? HIKU_HALT_REASON_LABELS[s.reason] : null;
      return [{ name: 'halt', outcome: 'ok', facts: { halted: true }, ...(inForce ? { notice: fillTemplate(HALT.verified, { reason: inForce }) } : {}) }];
    },
  };

  const resumeReadBack: HikuVerifySpec<ResumeArgs> = {
    name: 'the halt read-back',
    reads: 1,
    mismatchTemplate: RESUME.mismatch,
    unavailableTemplate: RESUME.unavailable,
    async run({ ctx }) {
      const s = await haltState(ctx);
      if (!s) return [{ name: 'the halt read-back', outcome: 'unavailable' }];
      const check: HikuVerifyCheckResult = s.halted === false
        ? { name: 'halt', outcome: 'ok', facts: { halted: false } }
        : { name: 'halt', outcome: 'different', field: 'the calling halt', facts: { halted: true } };
      return [check];
    },
  };

  /**
   * The halt's preview (S10 review M1 / S5, R63): it never refuses because of a read. A failed, slow,
   * rate-limited or capped /health read gives a card with Unknown facts. It refuses only when the
   * server that answered reads phone screening as off (its halt route answers 503 there too), and
   * answers "already done" when a halt at least as strong is in force.
   */
  async function previewPause(args: PauseArgs, ctx: HikuToolContext): Promise<HikuLivePreview | Failed> {
    const s = await readOrUnknown(readHealth(deps, ctx, { noBlock: true }), HALT_PREVIEW_READ_MS);
    if (s.enabled === false) return refuse('phone_screening_off', HALT.phoneOff);
    const escalate = s.halted === true && haltRank(args.reason) > haltRank(s.reason);
    if (s.halted === true && !escalate) return refuse('already_halted', HALT.alreadyHalted, true);
    const lines: string[] = [L.pauseEveryJob, L.pauseInProgress, L.pauseReconnect, L.pauseCallbacks];
    if (args.reason === 'operator_pause') lines.push(L.pauseOwnerTest);
    lines.push(L.pauseClear);
    if (escalate) lines.unshift(L.pauseEscalate);
    // M1: the one material fact is what the admin asked for (from the args, so it never changes);
    // halted, the reason in force and the counts are display facts.
    const material = { requested_reason: args.reason };
    return {
      preview: {
        title: HIKU_DIALLER_CARD.pauseTitle,
        facts: [
          { label: F.reason, value: HIKU_HALT_REASON_LABELS[args.reason] },
          { label: F.callingNow, value: s.halted === true ? V.halted : s.halted === false ? V.running : V.unknown },
          { label: F.afterConfirm, value: escalate ? fillTemplate(V.escalated, { reason: HIKU_HALT_REASON_LABELS[args.reason] }) : V.halted },
          { label: F.inProgress, value: label(s.inProgress) },
          { label: F.waiting, value: queueValue(s.waiting, clock()) },
        ],
        lines,
        ...material,
      },
      material,
    };
  }

  async function previewResume(args: ResumeArgs, ctx: HikuToolContext): Promise<HikuLivePreview | Failed> {
    let s: DiallerState;
    try {
      s = await readHealth(deps, ctx);
    } catch (err) {
      if (err instanceof DiallerReadLimit) return { status: 'failed', code: err.code };
      throw err;
    }
    if (s.enabled === false) return refuse('phone_screening_off', T.phoneOff);
    if (s.halted === null || s.reason === 'halt_unreadable') return refuse('check_unavailable', T.stateUnavailable);
    if (s.halted === false) return refuse('not_halted', T.notHalted, true);
    if (s.reason === null) return refuse('check_unavailable', T.stateUnavailable);
    if (s.reason !== CLEARABLE_HALT) return refuse('safety_halt', fillTemplate(T.safetyHalt, { reason: HIKU_HALT_REASON_LABELS[s.reason].toLowerCase() }));
    if (args.halt_reason !== s.reason) return refuse('halt_reason_mismatch', T.reasonMismatch);
    // The resume is the unsafe direction: the queue band is material (a card that said 3 never runs against 300).
    const material = { halted: true, halt_reason_in_force: s.reason, waiting_band: countBand(s.waiting) };
    const lines: string[] = [L.resumeEveryJob, L.resumeWho, L.resumeOwnerTest];
    if (s.windowOpen === false) lines.push(fillTemplate(L.windowClosed, { open: s.openIst ?? V.unknown }));
    else if (s.windowOpen === null) lines.push(L.windowUnknown);
    return {
      preview: {
        title: HIKU_DIALLER_CARD.resumeTitle,
        facts: [
          { label: F.reasonInForce, value: HIKU_HALT_REASON_LABELS[s.reason] },
          { label: F.callingNow, value: V.halted },
          { label: F.afterConfirm, value: V.running },
          { label: F.waiting, value: queueValue(s.waiting, clock()) },
          { label: F.inProgress, value: label(s.inProgress) },
          { label: F.window, value: windowValue(s) },
        ],
        lines,
        ...material,
      },
      material,
    };
  }

  const shapeHalt = (raw: unknown): { data: Record<string, unknown> } => {
    const r = obj(raw) ?? {};
    const reason = typeof r.reason === 'string' && (HALT_REASONS as readonly string[]).includes(r.reason) ? r.reason : null;
    return { data: { halted: true, reason_in_force: reason } };
  };

  return [
    {
      name: 'dialler.pause_all',
      class: 'live',
      roles: ['admin'],
      capability: 'dialler_control',
      description:
        "Halts ALL of Christy's calling, for every job at once (not one job: that is ashby.pause_mapping). reason is one of operator_pause, provider_incident, cost_control, legal_hold, emergency_stop. A call in progress carries on; first calls, retries and booked callbacks wait until an admin clears the halt. Lexy is not affected. Needs the user to confirm a card the server builds; you get awaiting_confirmation and must stop. Never say calling is halted unless the result says executed and verified. Admins only.",
      input: pauseAllInput,
      label: 'Halting all calling',
      materialFields: ['requested_reason'],
      confirmLabel: HIKU_DIALLER_LABELS.pause,
      claimKinds: ['pause'],
      watchKinds: ['pause', 'job_pause'],
      checkWhere: 'Mission Control',
      previewFailedNotice: HALT.previewFailed,
      unknownNotice: HALT.unknown,
      failedNotice: HALT.failed,
      stopAgainNote: HIKU_STOP_AGAIN_NOTE.halt,
      expiredNotice: HALT.expired,
      refusedNotice: HALT.refused,
      // R63: halting is idempotent and the safe direction (0110 escalates): an unknown earlier halt
      // never blocks another, and its decision audit fails open (the route audits in SQL).
      unresolvedBlocks: false,
      auditFailOpen: true,
      preview: previewPause,
      // R63: Hiku's own limiter, the turn's cap and an earlier 429 never stop the halt itself.
      handler: (args: PauseArgs, ctx) => post(HIKU_DIALLER_ROUTES.halt, args.reason, ctx, true),
      shaper: (raw) => shapeHalt(raw),
      verify: haltReadBack,
    },
    {
      name: 'dialler.resume',
      class: 'live',
      roles: ['admin'],
      capability: 'dialler_resume',
      description:
        "Clears an operator pause of Christy's calling, so she calls again for every live job: everyone already due (first calls, retries, reconnects, booked callbacks), a few at a time. halt_reason must name the halt in force. A halt for any other reason (provider incident, cost control, legal hold, emergency stop) is never cleared here nor in Mission Control: it is cleared through the phone halt runbook (cleared_by in phone.halt_state). Needs the user to confirm a card the server builds, which lasts two minutes; you get awaiting_confirmation and must stop. Admins only.",
      input: resumeInput,
      label: 'Resuming calling',
      materialFields: ['halted', 'halt_reason_in_force', 'waiting_band'],
      confirmLabel: HIKU_DIALLER_LABELS.resume,
      claimKinds: ['resume'],
      checkWhere: 'Mission Control',
      previewFailedNotice: T.checkUnavailable,
      unknownNotice: RESUME.unknown,
      failedNotice: RESUME.failed,
      expiredNotice: RESUME.expired,
      pendingTtlSeconds: RESUME_CARD_SECONDS,
      preview: previewResume,
      // S10 review S1 (R63): the exact state again, immediately before the request. /halt-state says
      // only halted and the reason (no start time), so a halt cleared and raised again with the same
      // reason cannot be told apart: the two-minute card life bounds that window.
      handler: async (args: ResumeArgs, ctx) => {
        const s = await haltState(ctx);
        if (!s) return { status: 'failed', code: 'state_unreadable' };
        if (s.halted !== true || s.reason !== CLEARABLE_HALT || s.reason !== args.halt_reason) return { status: 'failed', code: 'state_changed' };
        return post(HIKU_DIALLER_ROUTES.haltClear, args.halt_reason, ctx);
      },
      shaper: () => ({ data: { halted: false } }),
      verify: resumeReadBack,
    },
  ];
}
