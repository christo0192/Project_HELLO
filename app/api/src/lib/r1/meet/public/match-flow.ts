/**
 * The public booking match (S04 rules, S06 orchestration, S12 import; rewritten by the duplicates
 * release, migration 0151). All form identity stays in memory.
 *
 * THE PERSON is found by the typed EMAIL (owner, 2026-12-01: "Email decides"; duplicates never
 * block). In order (match.ts has the pure rules):
 *   1. the local rows of the typed email ONLY (`findR1PublicLocalRows` with no phone): a hold or a
 *      decision block on any of them refuses; their Ashby candidate ids and application ids are
 *      hints (an old or paused application is never a refusal);
 *   2. `candidate.search` on the typed email, ALWAYS: every record that carries exactly the email;
 *   3. the pool = those records + the email rows' Ashby ids (at most 100); when there is neither (an
 *      email row whose link has no Ashby person id, an email Ashby no longer lists), the owners of
 *      the email rows' applications by `application.info`;
 *   4. only when the email named nobody: the local rows of the typed PHONE only, and exactly one
 *      distinct Ashby person behind them, or not_found.
 * Then every pooled record is read (the search entry, or `candidate.info` for an id known only
 * locally; a record Ashby no longer has after a merge is dropped, its holds stay in the SQL person
 * checks), a do-not-contact or fraud flag on ANY record refuses, and the applications are the union
 * over the pool (at most 200), each read fresh with `application.info`, whose candidate decides the
 * person (a merge is never a refusal). Since 0153 the reads run at most
 * {@link R1_PUBLIC_READ_CONCURRENCY} (8) at a time (bounded-reads.ts), each under `check()` and the
 * request deadline; any failure is 503 and the results keep the order of the sorted ids. Facts and `decideR1PublicApplications` give one application
 * (book or import), several (the candidate CHOOSES: opaque options, tokens.ts), or a refusal.
 *
 * The chosen application is read again with its owner record after any import, and must still be
 * the one booking for the same candidate. The invite address is never decided here (calendar-sync
 * sends to the on-file address); `no_on_file_email` is checked on the owner record.
 *
 * PERSON FIRST (0154). Right after the flags, and before any application is read or any role is
 * offered, `r1_meet_public_person_state` answers for the whole person: dsar_hold,
 * candidate_ineligible, already_booked or r1_completed refuse there (logged `person_<code>`), so a
 * person who cannot book is never shown a choice. Every later check stays.
 *
 * LOGS. Every refusal logs ONE line: `error_category` = its alert (`r1_meet_public_ambiguous_match`,
 * `r1_meet_public_unmapped_job`) or `r1_meet_public_refused` (warn), and `error_type` = the closed
 * refusal code. A read we cannot trust or bound answers `unavailable` with
 * `r1_meet_public_match_limit` and a closed `error_type`. An offered choice logs
 * `r1_meet_public_choice_offered` with `error_type` = `options_<n>`. Once the applications are
 * read, ONE info line `r1_meet_public_pool` with `error_type` = `records_<n>_applications_<m>` (the
 * records read and the applications of the person: counts only, 0153). Never an id, email, phone or
 * title.
 */
import type { AshbyClient } from '../../../../integrations/ashby/client.js';
import { AshbyError } from '../../../../integrations/ashby/errors.js';
import { extractApplicationInfo } from '../../../../integrations/ashby/extractors.js';
import { extractAshbyApplicationStatus } from '../../../../integrations/ashby/candidate-profile.js';
import type { supabase } from '../../../supabase.js';
import type { R1MeetLog } from '../recall-actions.js';
import { createR1MeetCalendarStore } from './calendar-store.js';
import { importR1PublicApplication, r1PublicImportAlert } from './import.js';
import { findR1PublicLocalRows } from './match-store.js';
import { createR1PublicMatchFactsStore, R1PublicFactsAmbiguous, sanitizeR1PublicTitle,
  type R1PublicApplicationView } from './match-facts-store.js';
import { decideR1PublicEmailRows, decideR1PublicPhoneRows, readR1PublicAshbyCandidate, readR1PublicAshbySearch,
  pickR1PublicAshbyPool, buildR1PublicPool, decideR1PublicPoolFlags, decideR1PublicApplications,
  decideR1PublicCandidateFlags, resolveR1PublicOnFileEmail, r1PublicMatchAlert, R1_PUBLIC_MATCH_LIMIT_ALERT,
  R1_PUBLIC_MAX_POOL, R1_PUBLIC_MAX_POOL_APPLICATIONS, R1_PUBLIC_MAX_PERSON_IDS, R1_PUBLIC_READ_CONCURRENCY,
  type R1PublicMatchRefusal, type R1PublicMatchUnavailable,
  type R1PublicAshbyCandidateHit } from './match.js';
import { matchR1MeetChoiceOption, mintR1MeetChoiceOption } from './tokens.js';
import { readR1PublicPersonState } from './person-state-store.js';
import { readBounded } from './bounded-reads.js';

export interface R1PublicMatchFlowDeps {
  readonly db: typeof supabase;
  /** Production caller constructs a one-attempt, 5000ms Ashby client. */
  readonly ashby: Pick<AshbyClient, 'applicationInfo' | 'candidateInfo' | 'candidateSearch'>;
  readonly now: () => number; readonly monotonicNow: () => number; readonly deadlineAt: number;
  readonly check: () => void; readonly active: () => boolean; readonly requireR1Stage: boolean; readonly log: R1MeetLog;
  /** The key source of the choice options (process.env when omitted). */
  readonly source?: NodeJS.ProcessEnv;
}
/** One offered application: an opaque option and a title (never an Ashby id). */
export interface R1PublicChoiceOption { readonly option: string; readonly title: string }
export type R1PublicMatchFlowAnswer =
  | { readonly status: 'selected'; readonly candidateId: string; readonly applicationId: string;
    /** Every Ashby record of the person (UUID-shaped), for the SQL person check. */
    readonly ashbyCandidateIds: readonly string[] }
  | { readonly status: 'choose'; readonly options: readonly R1PublicChoiceOption[] }
  | { readonly status: 'not_found' | 'unavailable' }
  /** The person-wide gate (0154) found a live booking of the person: book.ts answers 409. */
  | { readonly status: 'already_booked' };
const unavailable = Object.freeze({ status: 'unavailable' as const });
const notFound = Object.freeze({ status: 'not_found' as const });
const alreadyBooked = Object.freeze({ status: 'already_booked' as const });
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Ashby errors that mean "this record is not there" (a merged-away id), not "Ashby is down". */
const GONE: ReadonlySet<string> = new Set(['logical_failure', 'http_client_error']);

interface PoolRecord { readonly hit: R1PublicAshbyCandidateHit; readonly raw: unknown }

export async function matchR1PublicBooking(deps: R1PublicMatchFlowDeps, input: {
  readonly email: string | null; readonly phone: string | null; readonly option?: string | null;
}): Promise<R1PublicMatchFlowAnswer> {
  const refuse = (reason: R1PublicMatchRefusal): R1PublicMatchFlowAnswer => {
    const category = r1PublicMatchAlert(reason);
    if (category) deps.log.error({ error_category: category, error_type: reason });
    else deps.log.warn({ error_category: 'r1_meet_public_refused', error_type: reason });
    return notFound;
  };
  const limit = (reason: R1PublicMatchUnavailable): R1PublicMatchFlowAnswer => {
    deps.log.error({ error_category: R1_PUBLIC_MATCH_LIMIT_ALERT, error_type: reason });
    return unavailable;
  };
  const ashbyUnavailable = () => { deps.log.error({ error_category: 'r1_meet_public_ashby_unavailable' }); return unavailable; };
  // Carry the remaining monotonic budget into the client's epoch-based deadline at EVERY call.
  const timing = () => { deps.check(); return { deadlineAt: deps.now() + Math.min(5000, deps.deadlineAt - deps.monotonicNow()), failFastPastDeadline: true }; };
  const ashby: R1PublicMatchFlowDeps['ashby'] = {
    applicationInfo: async <T>(id: string) => { const result = await deps.ashby.applicationInfo<T>(id, undefined, timing()); deps.check(); return result; },
    candidateInfo: async <T>(id: string) => { const result = await deps.ashby.candidateInfo<T>(id, undefined, timing()); deps.check(); return result; },
    candidateSearch: async <T>(email: string) => { const result = await deps.ashby.candidateSearch<T>(email, timing()); deps.check(); return result; },
  };
  /** application.info, trusted for which person the application belongs to. */
  const application = async (id: string): Promise<R1PublicApplicationView> => {
    const result = (await ashby.applicationInfo(id)).results;
    const view = extractApplicationInfo(result);
    if (!view.applicationId || !view.candidateId || !same(view.applicationId, id)) throw new Error('r1_public_application_unreadable');
    const app = typeof result === 'object' && result !== null ? (result as Record<string, unknown>) : {};
    const nested = typeof app.application === 'object' && app.application !== null ? (app.application as Record<string, unknown>) : app;
    const job = typeof nested.job === 'object' && nested.job !== null ? (nested.job as Record<string, unknown>) : {};
    return Object.freeze({ applicationId: view.applicationId, candidateId: view.candidateId,
      jobId: view.jobId ?? null, stageId: view.currentStageId ?? null, status: extractAshbyApplicationStatus(result),
      title: sanitizeR1PublicTitle(job.title) });
  };
  const candidate = async (id: string): Promise<PoolRecord> => {
    const raw = (await ashby.candidateInfo(id)).results;
    const hit = readR1PublicAshbyCandidate(raw);
    if (!hit) throw new Error('r1_public_candidate_unreadable');
    return { raw, hit };
  };
  const calendar = createR1MeetCalendarStore(deps.db);
  const facts = createR1PublicMatchFactsStore(deps.db);
  try {
    deps.check();
    // 1. The rows of the typed email only.
    const emailRows = input.email === null
      ? Object.freeze({ kind: 'ok' as const, matched: false, ashbyCandidateIds: [] as readonly string[], applicationIds: [] as readonly string[] })
      : decideR1PublicEmailRows(await findR1PublicLocalRows(deps.db, { email: input.email, phone: null }));
    if (emailRows.kind === 'not_found') return refuse(emailRows.reason);
    if (emailRows.kind === 'unavailable') return limit(emailRows.reason);

    // 2-4. The pool: every exact Ashby record of the email + the email rows' records; else the phone.
    const records = new Map<string, PoolRecord>();
    let poolIds: readonly string[];
    try {
      let exact: readonly string[] = [];
      if (input.email !== null) {
        const response = await ashby.candidateSearch(input.email);
        const page = readR1PublicAshbySearch(response, { email: input.email });
        if (!page.ok) return page.reason === 'malformed' ? ashbyUnavailable() : limit(page.reason);
        const picked = pickR1PublicAshbyPool(input.email, page.hits);
        if (picked.kind === 'unavailable') return limit(picked.reason);
        exact = picked.ids;
        const rawResults = Array.isArray(response.results) ? (response.results as unknown[]) : [];
        for (const hit of page.hits) {
          if (!exact.some((id) => same(id, hit.id)) || records.has(hit.id.toLowerCase())) continue;
          // The raw entry carries the primary address the on-file check needs.
          const raw = rawResults.find((entry) => typeof entry === 'object' && entry !== null
            && typeof (entry as Record<string, unknown>).id === 'string' && same((entry as Record<string, string>).id, hit.id));
          records.set(hit.id.toLowerCase(), { hit, raw });
        }
      }
      if (exact.length === 0 && !emailRows.matched) {
        // The fallback: the typed email is unknown everywhere.
        if (input.phone === null) return refuse('no_match');
        deps.check();
        const phone = decideR1PublicPhoneRows(await findR1PublicLocalRows(deps.db, { email: null, phone: input.phone }));
        if (phone.kind === 'not_found') return refuse(phone.reason);
        if (phone.kind === 'unavailable') return limit(phone.reason);
        poolIds = Object.freeze([phone.ashbyCandidateId]);
      } else {
        let localIds = emailRows.ashbyCandidateIds;
        // An email row whose link carries no Ashby person id (some older imports), and an email Ashby
        // no longer lists: application.info of the row's applications names the person.
        if (exact.length === 0 && localIds.length === 0) {
          localIds = (await readBounded(emailRows.applicationIds.slice(0, R1_PUBLIC_MAX_POOL), R1_PUBLIC_READ_CONCURRENCY,
            async (id) => (await application(id)).candidateId, deps.check));
        }
        const pool = buildR1PublicPool(exact, localIds);
        if (pool.kind === 'unavailable') return limit(pool.reason);
        poolIds = pool.ids;
      }
      if (poolIds.length === 0) return refuse('no_match');
      // Every pooled record not read yet: candidate.info. A record Ashby no longer has (a merged-away
      // id) is dropped; Ashby being down is 503.
      const unread = poolIds.filter((id) => !records.has(id.toLowerCase()));
      const read = await readBounded(unread, R1_PUBLIC_READ_CONCURRENCY, async (id) => {
        try { return await candidate(id); } catch (error) {
          if (error instanceof AshbyError && GONE.has(error.category) && error.httpStatus !== 429) return null;
          throw error;
        }
      }, deps.check);
      // In the order of the sorted pool, whatever order the reads finished in.
      for (const [index, record] of read.entries()) {
        if (record === null) continue;
        records.set(unread[index]!.toLowerCase(), record);
        // A merged-away id may answer with the surviving record: pooled under its own id too.
        if (!records.has(record.hit.id.toLowerCase())) records.set(record.hit.id.toLowerCase(), record);
      }
    } catch { return ashbyUnavailable(); }
    const people = [...new Map([...records.values()].map((r) => [r.hit.id.toLowerCase(), r])).values()];
    if (people.length === 0) return refuse('no_match');
    // The person's ids: every pooled id and every record actually read (merged-away ids included,
    // so the SQL person checks see the local rows that still name them).
    const personIds = Object.freeze([...new Map([...poolIds, ...people.map((p) => p.hit.id)]
      .filter((id) => UUID.test(id)).map((id) => [id.toLowerCase(), id])).values()].sort());
    if (personIds.length === 0 || personIds.length > R1_PUBLIC_MAX_PERSON_IDS) return limit('pool_limit');
    const flags = decideR1PublicPoolFlags(people.map((p) => p.hit));
    if (!flags.ok) return refuse(flags.reason);

    // The person-wide gate (0154): a DSAR hold, a decision block, a live booking or one R1 per person
    // refuses HERE, before any application is read or any role is offered. The later steps (the
    // import, the person check, the precheck, the create) keep every check; 0154 refuses only where
    // they would refuse too, so this changes when the refusal comes, never whether.
    deps.check();
    const state = await readR1PublicPersonState(deps.db, { ashbyCandidateIds: personIds, nowIso: new Date(deps.now()).toISOString() });
    deps.check();
    if (state.status === 'invalid_request') {
      deps.log.error({ error_category: 'r1_meet_public_setup_error', error_type: 'person_state_invalid' });
      return unavailable;
    }
    if (state.status === 'refused') {
      deps.log.warn({ error_category: 'r1_meet_public_refused', error_type: `person_${state.code}` });
      // As book.ts answers the person check today: a live booking is 409 (after its replay re-read).
      return state.code === 'already_booked' ? alreadyBooked : notFound;
    }

    // The union of applications over the pool, plus the email rows' applications (hints).
    const applicationIds = [...new Map([...people.flatMap((p) => p.hit.applicationIds), ...emailRows.applicationIds]
      .map((id) => [id.toLowerCase(), id])).values()].sort();
    if (applicationIds.length > R1_PUBLIC_MAX_POOL_APPLICATIONS) return limit('pool_applications_limit');
    const personKeys = new Set(people.map((p) => p.hit.id.toLowerCase()));
    for (const id of poolIds) personKeys.add(id.toLowerCase());
    let views: R1PublicApplicationView[];
    try {
      // Ashby is the truth: an application that now belongs to someone else is not this person's.
      views = (await readBounded(applicationIds, R1_PUBLIC_READ_CONCURRENCY, (id) => application(id), deps.check))
        .filter((view) => personKeys.has(view.candidateId.toLowerCase()));
    } catch { return ashbyUnavailable(); }
    deps.log.info({ error_category: 'r1_meet_public_pool', error_type: `records_${people.length}_applications_${views.length}` });
    deps.check();
    const all = await facts.facts(views, deps.requireR1Stage);
    let decision = decideR1PublicApplications(all, { requireR1Stage: deps.requireR1Stage });
    if (decision.kind === 'not_found') return refuse(decision.reason);
    if (decision.kind === 'choose') {
      const offered = decision.applicationIds;
      const picked = matchR1MeetChoiceOption(input.option, { applicationIds: offered, email: input.email, nowMs: deps.now() }, deps.source);
      if (picked === null) {
        const options: R1PublicChoiceOption[] = [];
        for (const [index, id] of offered.entries()) {
          const option = mintR1MeetChoiceOption({ applicationId: id, email: input.email, nowMs: deps.now() }, deps.source);
          if (option === null) return limit('malformed');
          const fact = all.find((f) => same(f.applicationId, id));
          options.push(Object.freeze({ option, title: fact?.title ?? `Application ${index + 1}` }));
        }
        deps.log.info({ error_category: 'r1_meet_public_choice_offered', error_type: `options_${options.length}` });
        return Object.freeze({ status: 'choose' as const, options: Object.freeze(options) });
      }
      decision = decideR1PublicApplications(all.filter((f) => same(f.applicationId, picked)), { requireR1Stage: deps.requireR1Stage });
      if (decision.kind !== 'book' && decision.kind !== 'import') return refuse(decision.kind === 'not_found' ? decision.reason : 'ambiguous');
    }
    const chosen = decision.applicationId;
    const ownerId = views.find((v) => same(v.applicationId, chosen))!.candidateId;
    const owner = people.find((p) => same(p.hit.id, ownerId)) ?? null;
    const onFile = async (raw: unknown, candidateId: string | null) => {
      deps.check();
      const local = candidateId === null ? null : await calendar.candidateEmail(candidateId);
      deps.check();
      return resolveR1PublicOnFileEmail(raw, local);
    };
    const initialEmail = await onFile(owner?.raw ?? null, decision.kind === 'book' ? decision.candidateId : null);
    const initialFlags = decideR1PublicCandidateFlags({ doNotContact: owner?.hit.doNotContact ?? false,
      fraudStatus: owner?.hit.fraudStatus ?? null, onFileEmail: initialEmail });
    if (!initialFlags.ok) return refuse(initialFlags.reason);
    let candidateId: string;
    if (decision.kind === 'import') {
      deps.check();
      if (!deps.active()) return unavailable;
      const result = await importR1PublicApplication({ db: deps.db, ashby, now: deps.now, log: deps.log },
        { applicationId: chosen, ashbyCandidateId: ownerId, ashbyCandidateIds: personIds });
      deps.check();
      const alert = r1PublicImportAlert(result);
      if (alert) deps.log.error({ error_category: alert, error_type: 'mapping_unavailable' });
      if (result.status === 'refused') {
        if (result.reason === 'ashby_unavailable') return ashbyUnavailable();
        if (result.reason === 'invalid') return unavailable;
        if (!alert) deps.log.warn({ error_category: 'r1_meet_public_refused', error_type: `import_${result.reason}` });
        return notFound;
      }
      candidateId = result.candidateId;
    } else candidateId = decision.candidateId;
    // Fresh chosen application AND its owner record, even after import/exists. Never trust a hit.
    let freshApplication: R1PublicApplicationView, fresh: PoolRecord;
    try {
      freshApplication = await application(chosen);
      if (!same(freshApplication.candidateId, ownerId)) return refuse('ambiguous');
      fresh = await candidate(ownerId);
    } catch { return ashbyUnavailable(); }
    if (!same(fresh.hit.id, ownerId) || !fresh.hit.applicationIds.some((id) => same(id, chosen))) return refuse('ambiguous');
    const freshDecision = decideR1PublicApplications(await facts.facts([freshApplication], deps.requireR1Stage), { requireR1Stage: deps.requireR1Stage });
    if (freshDecision.kind === 'not_found') return refuse(freshDecision.reason);
    if (freshDecision.kind !== 'book' || freshDecision.candidateId !== candidateId) return refuse('ambiguous');
    const freshFlags = decideR1PublicCandidateFlags({ doNotContact: fresh.hit.doNotContact, fraudStatus: fresh.hit.fraudStatus,
      onFileEmail: await onFile(fresh.raw, candidateId) });
    if (!freshFlags.ok) return refuse(freshFlags.reason);
    deps.check();
    return Object.freeze({ status: 'selected', candidateId, applicationId: freshApplication.applicationId, ashbyCandidateIds: personIds });
  } catch (error) {
    if (error instanceof R1PublicFactsAmbiguous) return refuse('ambiguous');
    return unavailable;
  }
}
