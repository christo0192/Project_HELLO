/**
 * Ask Hiku writes to Ashby (owner ruling R71: "write to ashby only after you click confirm and make sure to add
 * logs of these important changes came from which account"). The ONLY module of Hiku that may call an Ashby
 * write, and only two: a plain-text note on a candidate (`candidate.createNote`) and a stage move
 * (`application.changeStage`). Both are reached only through the two live tools (tools/ashby-write-tools.ts),
 * which the registry runs only from a confirmed card (confirm.ts); a test holds that closed.
 *
 * Each write has three steps, each its own request:
 *   preview    reads Ashby and HIKU's own records and builds the card (server text only): who, what, before
 *              and after, and for a stage move what HIKU will do because of it (worked out per case);
 *   execute    re-reads what the card depends on, then writes once (a mutation is never retried);
 *   read-back  says whether the write is there (a note by its ref marker, a move by the current stage), so an
 *              unclear outcome is settled by reading, never by writing again.
 * Refused: a confidential job (as the Live Jobs directory: only a job Ashby marks `confidential: false`), a
 * target stage of type Archived, Hired or Offer ("Do that one in Ashby."), the stage it is already in, a
 * stage outside the job's plan, and a move while Christy is on a call with the candidate.
 */

import { createHash } from 'node:crypto';
import { AshbyError } from '../../../integrations/ashby/errors.js';
import { probeJobDirectory, probeJobStages, sanitizeTitle } from '../../../integrations/ashby/probe.js';
import { runInAshbyLane } from '../../../integrations/ashby/request-lane.js';
import type { AshbyClient } from '../../../integrations/ashby/client.js';
import { mapAshbyError } from '../reads/ashby-reader.js';

/** The client methods this module uses: the two writes and the reads they need. */
export type HikuAshbyWriteClient = Pick<AshbyClient,
  'candidateCreateNote' | 'applicationChangeStage' | 'candidateInfo' | 'applicationInfo' | 'candidateListNotes'
  | 'jobList' | 'jobInterviewPlanInfo' | 'candidateSearchByNameOrEmail'>;

/** The two Ashby writes Hiku may make (a test holds this list closed). */
export const HIKU_ASHBY_WRITE_ENDPOINTS = Object.freeze(['candidate.createNote', 'application.changeStage'] as const);

export const HIKU_ASHBY_WRITE_LIMITS = Object.freeze({
  noteMax: 2_000,
  /** Writes per account per IST day (counted from the change log). */
  perAccountDay: 20,
  deadlineMs: 12_000,
  directoryTtlMs: 10 * 60_000,
});

/** Stage types Hiku never moves to: "Do that one in Ashby." */
export const HIKU_REFUSED_STAGE_TYPES: ReadonlySet<string> = new Set(['archived', 'hired', 'offer']);

/** HIKU's own facts for a move, read by the route with the service role. */
export interface HikuMoveFacts {
  /** The HIKU mapping of the job, if any (phone or Lexy). */
  mapping: { status: string; kind: string; christyStageId: string | null; mode: string | null } | null;
  /** HIKU imported this application before. */
  imported: boolean;
  /** The latest phone engagement's state for this application (null: none). */
  engagementState: string | null;
}

export interface HikuAshbyWriterOptions {
  client: HikuAshbyWriteClient;
  /** Reads HIKU's own facts for a move (null when they cannot be read: the card then says so). */
  moveFacts: (q: { applicationId: string; jobId: string }) => Promise<HikuMoveFacts | null>;
  now?: () => number;
}

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : null);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idOf = (v: unknown): string | null => (typeof v === 'string' && UUID_RE.test(v) ? v.toLowerCase() : null);

/**
 * A short, readable reference for a note ("7K2Q9"-like): from the chat, the candidate and the text, so the
 * card, the write and the read-back agree without storing anything, and the same note asked twice in one
 * chat is found as already there instead of being written again.
 */
export function hikuWriteRef(conversationId: string, candidateId: string, text: string): string {
  return createHash('sha256').update(`${conversationId}|${candidateId.toLowerCase()}|${text.trim()}`).digest('hex').slice(0, 5).toUpperCase();
}

/** Lines that look like Hiku's own marker are removed from a note's text: only the server writes the marker. */
const FAKE_MARKER = /^[^\S\n]*added by\b[^\n]*\bvia hiku\b[^\n]*$/gim;
export function stripFakeMarker(text: string): string {
  return text.replace(FAKE_MARKER, '').replace(/\n{3,}/g, '\n\n').trim();
}

/** The note as it is written: the user's text, then who added it and the ref Hiku finds it by. */
export function hikuNoteText(text: string, email: string | null, ref: string): string {
  return `${stripFakeMarker(text)}\n\nAdded by ${email ?? 'an admin'} via HIKU (ref ${ref})`;
}

/** The SHA-256 of a note's full text, as the card stores it. */
export function noteSha256(note: string): string {
  return createHash('sha256').update(note).digest('hex');
}

/** What tells two people with the same name apart, as the admin page shows it: e-mail's first letters, phone's last four. */
function contactHint(c: Rec): string | null {
  const email = typeof rec(c.primaryEmailAddress)?.value === 'string' ? String(rec(c.primaryEmailAddress)?.value) : null;
  const phone = typeof rec(c.primaryPhoneNumber)?.value === 'string' ? String(rec(c.primaryPhoneNumber)?.value).replace(/\D/g, '') : '';
  const parts = [email ? `e-mail ${email.slice(0, 3)}…` : null, phone.length >= 4 ? `phone …${phone.slice(-4)}` : null].filter((p): p is string => p !== null);
  return parts.length > 0 ? parts.join(', ') : null;
}

/** The card's first line for a stage move: what HIKU does because of it, worked out per case (R71 ruling 3). */
export const HIKU_MOVE_LINES = Object.freeze({
  starts: (name: string) => `This starts Christy's screening: she will phone ${name} in calling hours.`,
  startsInvite: (name: string) => `This starts Christy's screening: HIKU makes an interview invitation for ${name} (a browser interview, not a phone call).`,
  paused: (name: string) => `Nothing starts now, because this job is paused. If the job goes live later, Christy will call ${name}.`,
  pausedInvite: (name: string) => `Nothing starts now, because this job is paused. If the job goes live later, HIKU will make an interview invitation for ${name}.`,
  untyped: 'That stage has no type in Ashby, so I cannot tell what it does. Do that one in Ashby.',
  namesake: (name: string) => `More than one candidate in Ashby is named ${name}: check the job and contact details above.`,
  notAgain: 'Christy will not call again because of this move.',
  nothing: 'HIKU starts nothing for this stage. Ashby may run its own automations for it.',
  unknown: 'I could not check what HIKU does when someone enters this stage, so a call may start.',
  leavesChristy: (name: string) => `Calls Christy already has queued for ${name} are not stopped by this move; a call in progress carries on.`,
  onCall: (name: string) => `${name} is on a call with Christy right now. Try again when it ends.`,
  refusedType: 'Do that one in Ashby.',
});

export type HikuWriteOutcome =
  | { ok: true; card: Rec; material: Rec }
  | { ok: false; code: string; notice?: string; done?: boolean };

export class HikuAshbyWriter {
  readonly #client: HikuAshbyWriteClient;
  readonly #facts: HikuAshbyWriterOptions['moveFacts'];
  readonly #now: () => number;
  #directory: { at: number; visible: Set<string> } | null = null;

  constructor(options: HikuAshbyWriterOptions) {
    this.#client = options.client;
    this.#facts = options.moveFacts;
    this.#now = options.now ?? Date.now;
  }

  async #visibleJobs(): Promise<Set<string>> {
    if (this.#directory && this.#now() - this.#directory.at < HIKU_ASHBY_WRITE_LIMITS.directoryTtlMs) return this.#directory.visible;
    const dir = await probeJobDirectory(this.#client, { maxPages: 5, deadlineAt: this.#now() + HIKU_ASHBY_WRITE_LIMITS.deadlineMs });
    const visible = new Set(dir.jobs.map((j) => j.id.toLowerCase()));
    if (!dir.timedOut) this.#directory = { at: this.#now(), visible };
    return visible;
  }

  /**
   * An e-mail draft card (nothing is sent: Hiku cannot send e-mail): the candidate's name and the Ashby
   * profile link when the candidate is visible. The draft text is the user's, shown as a draft.
   */
  async emailDraftFacts(candidateId: string): Promise<{ ok: true; name: string; profileUrl: string | null } | { ok: false; code: string }> {
    const out = await this.#guard(async () => {
      const who = await this.#visibleCandidate(candidateId);
      if (!who) return { ok: false as const, code: 'not_available' };
      return { ok: true as const, name: who.name, profileUrl: who.profileUrl };
    });
    return out as { ok: true; name: string; profileUrl: string | null } | { ok: false; code: string };
  }

  /** A candidate's name, when at least one application is on a visible job (else null: not available). */
  async #visibleCandidate(candidateId: string): Promise<{ name: string; profileUrl: string | null; job: string | null; contact: string | null } | null> {
    const res = await this.#client.candidateInfo(candidateId, undefined, { deadlineAt: this.#now() + HIKU_ASHBY_WRITE_LIMITS.deadlineMs });
    const c = rec(res.results);
    if (!c) return null;
    const visible = await this.#visibleJobs();
    const apps = (Array.isArray(c.applicationIds) ? c.applicationIds : []).map(idOf).filter((x): x is string => x !== null).slice(0, 5);
    for (const id of apps) {
      const a = rec((await this.#client.applicationInfo(id)).results);
      const job = idOf(rec(a?.job)?.id);
      if (job && visible.has(job)) {
        return { name: sanitizeTitle(c.name) ?? 'the candidate', profileUrl: ashbyProfileUrl(c.profileUrl), job: sanitizeTitle(rec(a?.job)?.title), contact: contactHint(c) };
      }
    }
    return null;
  }

  /**
   * Whether Ashby has more than one candidate with exactly this name (one search read, up to 5 results); null
   * when it cannot tell. Ashby's search is not per job, so the card says "in Ashby", not "on this job".
   */
  async #namesake(name: string): Promise<boolean | null> {
    if (name.length < 2) return null;
    try {
      const res = await this.#client.candidateSearchByNameOrEmail({ name, limit: 5 }, { deadlineAt: this.#now() + HIKU_ASHBY_WRITE_LIMITS.deadlineMs });
      const same = (Array.isArray(res.results) ? res.results : []).filter((c) => (sanitizeTitle(rec(c)?.name) ?? '').toLowerCase() === name.toLowerCase());
      return same.length > 1;
    } catch {
      return null;
    }
  }

  async #guard<T>(fn: () => Promise<T>): Promise<T | HikuWriteOutcome> {
    try {
      return await runInAshbyLane('interactive', fn);
    } catch (err) {
      const mapped = mapAshbyError(err);
      return mapped.ok ? { ok: false, code: 'ashby_error' } : { ok: false, code: mapped.code, ...(mapped.permission ? { notice: `Ashby doesn't allow HIKU's key to do that (${mapped.permission}).` } : {}) };
    }
  }

  // ── a note ──

  async previewNote(args: { candidate_id: string; text: string; notify: boolean }, actor: { email: string | null }, ref: string): Promise<HikuWriteOutcome> {
    const text = stripFakeMarker(args.text);
    if (text.length === 0 || text.length > HIKU_ASHBY_WRITE_LIMITS.noteMax) return { ok: false, code: 'invalid_args' };
    const out = await this.#guard(async (): Promise<HikuWriteOutcome> => {
      const who = await this.#visibleCandidate(args.candidate_id);
      if (!who) return { ok: false, code: 'not_available', notice: 'That candidate is not available to Hiku.' };
      // Never write the same note twice: our marker already on the profile means it is there.
      const there = await this.readBackNote(args, ref);
      if (there === true) return { ok: false, code: 'already_done', notice: `That note is already on ${who.name}'s profile in Ashby.`, done: true };
      const note = hikuNoteText(text, actor.email, ref);
      const material = { candidate_id: args.candidate_id.toLowerCase(), note_sha256: noteSha256(note), notify: args.notify, ref };
      return {
        ok: true,
        material,
        card: {
          title: 'Add a note in Ashby',
          facts: [
            { label: 'Candidate', value: who.name },
            ...(who.job ? [{ label: 'Job', value: who.job }] : []),
            ...(who.contact ? [{ label: 'Contact', value: who.contact }] : []),
            { label: 'Note', value: note },
            { label: 'Notify people who follow this candidate', value: args.notify ? 'Yes' : 'No' },
            { label: 'Private', value: 'No' },
          ],
          note_text: note,
          lines: [
            ...((await this.#namesake(who.name)) === true ? [HIKU_MOVE_LINES.namesake(who.name)] : []),
            'The note goes into Ashby as written above. Ashby shows HIKU\'s key as its author, so the last line names you.',
          ],
          ...material,
          change_log: { target_kind: 'candidate', target_id: args.candidate_id.toLowerCase(), target_name: who.name, ashby_candidate_id: args.candidate_id.toLowerCase(), after: 'Note added', detail: text.slice(0, 200) },
        },
      };
    });
    return out as HikuWriteOutcome;
  }

  /**
   * The note, exactly as the confirmed card showed it (`note` is the STORED card's text; the route checked its
   * hash): one request, never retried (the writer's client makes one attempt).
   */
  async executeNote(args: { candidate_id: string; note: string; notify: boolean }): Promise<{ ok: true; note_id: string | null } | WriteFailure> {
    try {
      const res = await runInAshbyLane('interactive', () => this.#client.candidateCreateNote({
        candidateId: args.candidate_id,
        text: args.note,
        sendNotifications: args.notify === true,
      }, { deadlineAt: this.#now() + HIKU_ASHBY_WRITE_LIMITS.deadlineMs }));
      return { ok: true, note_id: idOf(rec(res.results)?.id) };
    } catch (err) {
      return writeFailure(err);
    }
  }

  /**
   * Whether our note (found by its ref) is on the candidate: true / false; null when it cannot be read, or
   * when 10 pages were read without the end (then it is unclear, never "not there").
   */
  async readBackNote(args: { candidate_id: string }, ref: string): Promise<boolean | null> {
    const marker = `via HIKU (ref ${ref})`;
    const deadlineAt = this.#now() + HIKU_ASHBY_WRITE_LIMITS.deadlineMs;
    try {
      let cursor: string | undefined;
      for (let page = 0; page < 10; page += 1) {
        const res = await runInAshbyLane('interactive', () => this.#client.candidateListNotes({ candidateId: args.candidate_id, limit: 50, ...(cursor ? { cursor } : {}) }, { deadlineAt }));
        if ((Array.isArray(res.results) ? res.results : []).some((n) => typeof rec(n)?.content === 'string' && (rec(n)?.content as string).includes(marker))) return true;
        const next = (res as { nextCursor?: unknown }).nextCursor;
        if ((res as { moreDataAvailable?: unknown }).moreDataAvailable !== true) return false;
        if (typeof next !== 'string' || next.length === 0) return null;
        cursor = next;
      }
      return null;
    } catch {
      return null;
    }
  }

  // ── a stage move ──

  async previewMove(args: { application_id: string; stage_id: string }): Promise<HikuWriteOutcome> {
    const out = await this.#guard(async (): Promise<HikuWriteOutcome> => {
      const app = rec((await this.#client.applicationInfo(args.application_id)).results);
      const jobId = idOf(rec(app?.job)?.id);
      if (!app || !jobId) return { ok: false, code: 'not_found' };
      if (!(await this.#visibleJobs()).has(jobId)) return { ok: false, code: 'not_available', notice: 'That application is not available to Hiku.' };
      const name = sanitizeTitle(rec(app.candidate)?.name) ?? 'the candidate';
      const current = rec(app.currentInterviewStage);
      const currentId = idOf(current?.id);
      const { stages } = await probeJobStages(jobId, this.#client);
      const target = stages.find((s) => s.id.toLowerCase() === args.stage_id.toLowerCase());
      if (!target) return { ok: false, code: 'stage_not_in_plan', notice: 'That stage is not in this job\'s plan.' };
      if (!target.type) return { ok: false, code: 'stage_type_unknown', notice: HIKU_MOVE_LINES.untyped };
      if (HIKU_REFUSED_STAGE_TYPES.has(target.type.toLowerCase())) return { ok: false, code: 'stage_type_refused', notice: HIKU_MOVE_LINES.refusedType };
      // Never OUT of Archived, Hired or Offer either (from the plan, or the stage Ashby reports).
      const from = stages.find((s) => s.id.toLowerCase() === currentId);
      const fromType = (from?.type ?? (typeof current?.type === 'string' ? current.type : '')).toLowerCase();
      if (HIKU_REFUSED_STAGE_TYPES.has(fromType)) return { ok: false, code: 'stage_type_refused', notice: HIKU_MOVE_LINES.refusedType };
      if (currentId === target.id.toLowerCase()) return { ok: false, code: 'already_in_stage', notice: `${name} is already in that stage.`, done: true };
      let facts: HikuMoveFacts | null = null;
      try {
        facts = await this.#facts({ applicationId: args.application_id.toLowerCase(), jobId });
      } catch {
        facts = null;
      }
      if (facts?.engagementState === 'dialing' || facts?.engagementState === 'in_call' || facts?.engagementState === 'reconnecting') {
        return { ok: false, code: 'on_call', notice: HIKU_MOVE_LINES.onCall(name) };
      }
      const lines: string[] = [];
      const phone = facts?.mapping && facts.mapping.kind !== 'r1_interview' ? facts.mapping : null;
      const christy = phone?.christyStageId?.toLowerCase() ?? null;
      let effect: string;
      if (!facts) effect = 'unknown';
      else if (phone && christy === target.id.toLowerCase()) {
        effect = facts.imported ? 'not_again' : phone.status === 'enabled' ? 'starts' : 'paused';
      } else effect = 'nothing';
      // The mapping's real mode (S6): phone_primary = Christy phones; browser_primary = an invitation is made.
      if (phone && phone.mode !== 'phone_primary' && (effect === 'starts' || effect === 'paused')) effect = `${effect}_invite`;
      lines.push(effect === 'unknown' ? HIKU_MOVE_LINES.unknown
        : effect === 'starts' ? HIKU_MOVE_LINES.starts(name)
          : effect === 'starts_invite' ? HIKU_MOVE_LINES.startsInvite(name)
            : effect === 'paused' ? HIKU_MOVE_LINES.paused(name)
              : effect === 'paused_invite' ? HIKU_MOVE_LINES.pausedInvite(name)
                : effect === 'not_again' ? HIKU_MOVE_LINES.notAgain : HIKU_MOVE_LINES.nothing);
      const terminal = new Set(['completed', 'abandoned_no_answer', 'opted_out', 'wrong_number', 'failed', 'cancelled']);
      if (christy && currentId === christy && facts?.engagementState && !terminal.has(facts.engagementState)) lines.push(HIKU_MOVE_LINES.leavesChristy(name));
      if (effect !== 'nothing' && effect !== 'unknown') lines.push('Ashby may run its own automations for this stage too.');
      const material = { application_id: args.application_id.toLowerCase(), stage_now_id: currentId, stage_after_id: target.id.toLowerCase(), effect };
      // Two people with the same name (review): the contact hint, as on the note card, and a line when Ashby has
      // more than one candidate of that name. Moving the wrong one can start a call.
      const candidateId = idOf(rec(app.candidate)?.id);
      let contact: string | null = null;
      if (candidateId) {
        try {
          contact = contactHint(rec((await this.#client.candidateInfo(candidateId, undefined, { deadlineAt: this.#now() + HIKU_ASHBY_WRITE_LIMITS.deadlineMs })).results) ?? {});
        } catch {
          contact = null;
        }
      }
      // After the effect line: the card's first line stays what HIKU does because of the move.
      if ((await this.#namesake(name)) === true) lines.splice(1, 0, HIKU_MOVE_LINES.namesake(name));
      const stageNow = sanitizeTitle(current?.title) ?? 'unknown';
      return {
        ok: true,
        material,
        card: {
          title: 'Move in Ashby',
          facts: [
            { label: 'Candidate', value: name },
            ...(contact ? [{ label: 'Contact', value: contact }] : []),
            { label: 'Job', value: sanitizeTitle(rec(app.job)?.title) ?? 'the job' },
            { label: 'Stage now', value: stageNow },
            { label: 'Stage after', value: target.title ?? 'the stage' },
          ],
          lines,
          ...material,
          change_log: {
            target_kind: 'application', target_id: args.application_id.toLowerCase(), target_name: name,
            ashby_candidate_id: idOf(rec(app.candidate)?.id), ashby_application_id: args.application_id.toLowerCase(), ashby_job_id: jobId,
            before: stageNow, after: target.title ?? 'the stage',
          },
        },
      };
    });
    return out as HikuWriteOutcome;
  }

  /**
   * The move, at click time: every check of the card again (job visible, stage type, on a call, the stage it
   * is in now as `stage_now_id` says), then one write. Any refusal is definite: nothing was sent.
   */
  async executeMove(
    args: { application_id: string; stage_id: string },
    /** What the confirmed card showed (its STORED material): the stage now, the stage after, the effect line. */
    card: { stage_now_id: unknown; stage_after_id: unknown; effect: unknown },
  ): Promise<{ ok: true } | WriteFailure> {
    const again = await this.previewMove(args);
    if (!again.ok) return { ok: false, code: again.code, definite: true };
    // Right before the write (review M1b): anything the card said that is no longer so is superseded, no write.
    if (again.material.stage_now_id !== card.stage_now_id || again.material.stage_after_id !== card.stage_after_id || again.material.effect !== card.effect) {
      return { ok: false, code: 'superseded', definite: true };
    }
    try {
      await runInAshbyLane('interactive', () => this.#client.applicationChangeStage(args.application_id, args.stage_id));
      return { ok: true };
    } catch (err) {
      return writeFailure(err);
    }
  }

  /** The application's current stage: 'after' (moved), 'before' (not moved), 'other', or null (cannot read). */
  async readBackMove(args: { application_id: string; stage_id: string; stage_now_id?: string | null }): Promise<'after' | 'before' | 'other' | null> {
    try {
      const app = rec((await runInAshbyLane('interactive', () => this.#client.applicationInfo(args.application_id))).results);
      const currentId = idOf(rec(app?.currentInterviewStage)?.id);
      if (currentId === args.stage_id.toLowerCase()) return 'after';
      if (args.stage_now_id !== undefined && currentId === args.stage_now_id) return 'before';
      return 'other';
    } catch {
      return null;
    }
  }
}

/** Ashby's own profile link, only on Ashby's app host (anything else is dropped). */
export function ashbyProfileUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 500) return null;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && u.hostname === 'app.ashbyhq.com' && u.username === '' && u.password === '' ? u.toString() : null;
  } catch {
    return null;
  }
}

export interface WriteFailure {
  ok: false;
  code: string;
  /** The request may have been taken (a timeout, a network error, a 5xx): settled by reading back. */
  unknown?: boolean;
  /** Nothing was changed (refused before sending, or refused by Ashby). */
  definite?: boolean;
  /** The Ashby key permission a 403 named. */
  permission?: string;
}

/** A failed write: definite only when Ashby refused it (4xx, a logical failure, a check before sending). */
function writeFailure(err: unknown): WriteFailure {
  if (err instanceof AshbyError) {
    if (err.category === 'invalid_request') return { ok: false, code: 'invalid_args', definite: true };
    if (err.category === 'http_client_error' && err.httpStatus === 403 && err.endpointCodes.includes('missing_endpoint_permission')) {
      // Both writes need the key's candidatesWrite permission (the reads' map names the read ones).
      return { ok: false, code: 'ashby_permission', definite: true, permission: 'candidatesWrite' };
    }
    if (err.category === 'http_client_error' || err.category === 'logical_failure') {
      const mapped = mapAshbyError(err);
      if (mapped.ok) return { ok: false, code: 'ashby_refused', definite: true };
      return { ok: false, code: mapped.code, definite: true, ...(mapped.permission ? { permission: mapped.permission } : {}) };
    }
  }
  // A timeout, a network error or a 5xx: the write may have happened. Unknown; settled by reading back.
  return { ok: false, code: 'outcome_unknown', unknown: true };
}
