/** Ordered S04 selection and S12 shell import; all form identity remains memory-only. */
import type { AshbyClient } from '../../../../integrations/ashby/client.js';
import { extractApplicationInfo } from '../../../../integrations/ashby/extractors.js';
import { extractAshbyApplicationStatus } from '../../../../integrations/ashby/candidate-profile.js';
import type { supabase } from '../../../supabase.js';
import type { R1MeetLog } from '../recall-actions.js';
import { createR1MeetCalendarStore } from './calendar-store.js';
import { importR1PublicApplication, r1PublicImportAlert } from './import.js';
import { findR1PublicLocalRows } from './match-store.js';
import { createR1PublicMatchFactsStore, R1PublicFactsAmbiguous, type R1PublicApplicationView } from './match-facts-store.js';
import { decideR1PublicLocal, scopeR1PublicCheck, readR1PublicAshbyCandidate, readR1PublicAshbySearch,
  pickR1PublicAshbyCandidate, confirmR1PublicTypedEmail, decideR1PublicApplications,
  decideR1PublicCandidateFlags, resolveR1PublicOnFileEmail, r1PublicMatchAlert,
  type R1PublicMatchRefusal, type R1PublicAshbyCandidateHit } from './match.js';

export interface R1PublicMatchFlowDeps {
  readonly db: typeof supabase;
  /** Production caller constructs a one-attempt, 5000ms Ashby client. */
  readonly ashby: Pick<AshbyClient, 'applicationInfo' | 'candidateInfo' | 'candidateSearch'>;
  readonly now: () => number; readonly monotonicNow: () => number; readonly deadlineAt: number;
  readonly check: () => void; readonly active: () => boolean; readonly requireR1Stage: boolean; readonly log: R1MeetLog;
}
export type R1PublicMatchFlowAnswer =
  | { readonly status: 'selected'; readonly candidateId: string; readonly applicationId: string }
  | { readonly status: 'not_found' | 'unavailable' };
const unavailable = Object.freeze({ status: 'unavailable' as const });
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export async function matchR1PublicBooking(deps: R1PublicMatchFlowDeps, input: {
  readonly email: string | null; readonly phone: string | null;
}): Promise<R1PublicMatchFlowAnswer> {
  const refuse = (reason: R1PublicMatchRefusal): R1PublicMatchFlowAnswer => {
    const category = r1PublicMatchAlert(reason);
    if (category) deps.log.error({ error_category: category });
    return Object.freeze({ status: 'not_found' });
  };
  const ashbyUnavailable = () => { deps.log.error({ error_category: 'r1_meet_public_ashby_unavailable' }); return unavailable; };
  // Carry the remaining monotonic budget into the client's epoch-based deadline at EVERY call.
  const timing = () => { deps.check(); return { deadlineAt: deps.now() + Math.min(5000, deps.deadlineAt - deps.monotonicNow()), failFastPastDeadline: true }; };
  const ashby: R1PublicMatchFlowDeps['ashby'] = {
    applicationInfo: async <T>(id: string) => { const result = await deps.ashby.applicationInfo<T>(id, undefined, timing()); deps.check(); return result; },
    candidateInfo: async <T>(id: string) => { const result = await deps.ashby.candidateInfo<T>(id, undefined, timing()); deps.check(); return result; },
    candidateSearch: async <T>(email: string) => { const result = await deps.ashby.candidateSearch<T>(email, timing()); deps.check(); return result; },
  };
  const application = async (id: string, personId?: string): Promise<R1PublicApplicationView> => {
    const result = (await ashby.applicationInfo(id)).results;
    const view = extractApplicationInfo(result);
    if (!view.applicationId || !view.candidateId || !same(view.applicationId, id)
      || (personId !== undefined && !same(view.candidateId, personId))) throw new Error('r1_public_application_unreadable');
    return Object.freeze({ applicationId: view.applicationId, candidateId: view.candidateId,
      jobId: view.jobId ?? null, stageId: view.currentStageId ?? null, status: extractAshbyApplicationStatus(result) });
  };
  const candidate = async (id: string) => {
    const raw = (await ashby.candidateInfo(id)).results;
    const hit = readR1PublicAshbyCandidate(raw);
    if (!hit || !same(hit.id, id)) throw new Error('r1_public_candidate_unreadable');
    return { raw, hit };
  };
  const search = async (email: string) => {
    const response = await ashby.candidateSearch(email);
    return { page: readR1PublicAshbySearch(response, { email }), rawResults: response.results };
  };
  const calendar = createR1MeetCalendarStore(deps.db);
  const facts = createR1PublicMatchFactsStore(deps.db);
  const flags = async (hit: R1PublicAshbyCandidateHit, raw: unknown, candidateId: string | null) => {
    deps.check();
    const local = candidateId === null ? null : await calendar.candidateEmail(candidateId);
    deps.check();
    return decideR1PublicCandidateFlags({ doNotContact: hit.doNotContact, fraudStatus: hit.fraudStatus,
      onFileEmail: resolveR1PublicOnFileEmail(raw, local) });
  };
  try {
    deps.check();
    const local = decideR1PublicLocal(await findR1PublicLocalRows(deps.db, input));
    if (local.kind === 'not_found') return refuse(local.reason);
    let hit: R1PublicAshbyCandidateHit, raw: unknown, ids: readonly string[];
    try {
      if (local.kind === 'check') {
        const personId = local.ashbyCandidateId ?? (await application(local.applicationIds[0]!)).candidateId;
        ({ hit, raw } = await candidate(personId));
        const scope = scopeR1PublicCheck(local, hit);
        if (scope.kind === 'not_found') return refuse(scope.reason);
        ids = scope.applicationIds;
        if (!local.emailMatched && input.email !== null) {
          const { page } = await search(input.email);
          if (!page.ok) return page.reason === 'ambiguous' ? refuse('ambiguous') : ashbyUnavailable();
          const confirmed = confirmR1PublicTypedEmail(input.email, page.hits, hit.id);
          if (!confirmed.ok) return refuse(confirmed.reason);
        }
      } else {
        if (input.email === null) return refuse('no_match');
        const { page, rawResults } = await search(input.email);
        if (!page.ok) return page.reason === 'ambiguous' ? refuse('ambiguous') : ashbyUnavailable();
        const picked = pickR1PublicAshbyCandidate(input.email, page.hits, { phoneAshbyCandidateIds: local.phoneAshbyCandidateIds });
        if (picked.kind === 'not_found') return refuse(picked.reason);
        hit = picked.hit;
        // The raw primary address is needed for flags; the normalized address list cannot invite.
        raw = (rawResults as Record<string, unknown>[]).find((entry) => typeof entry.id === 'string' && same(entry.id, hit.id));
        ids = hit.applicationIds;
      }
    } catch { return ashbyUnavailable(); }
    const views: R1PublicApplicationView[] = [];
    try { for (const id of ids) { deps.check(); views.push(await application(id, hit.id)); } }
    catch { return ashbyUnavailable(); }
    deps.check();
    const decision = decideR1PublicApplications(await facts.facts(views, deps.requireR1Stage), { requireR1Stage: deps.requireR1Stage });
    if (decision.kind === 'not_found') return refuse(decision.reason);
    const initialFlags = await flags(hit, raw, decision.kind === 'book' ? decision.candidateId : null);
    if (!initialFlags.ok) return refuse(initialFlags.reason);
    let candidateId: string;
    if (decision.kind === 'import') {
      deps.check();
      if (!deps.active()) return unavailable;
      const result = await importR1PublicApplication({ db: deps.db, ashby, now: deps.now, log: deps.log },
        { applicationId: decision.applicationId, ashbyCandidateId: hit.id });
      deps.check();
      const alert = r1PublicImportAlert(result);
      if (alert) deps.log.error({ error_category: alert });
      if (result.status === 'refused') {
        if (result.reason === 'ashby_unavailable') return ashbyUnavailable();
        return result.reason === 'invalid' ? unavailable : Object.freeze({ status: 'not_found' });
      }
      candidateId = result.candidateId;
    } else candidateId = decision.candidateId;
    // Fresh selected application AND person, even after import/exists. Never trust a search hit.
    let freshApplication: R1PublicApplicationView, fresh: Awaited<ReturnType<typeof candidate>>;
    try {
      freshApplication = await application(decision.applicationId, hit.id);
      fresh = await candidate(hit.id);
    } catch { return ashbyUnavailable(); }
    const keySet = (list: readonly string[]) => [...list].map((s) => s.toLowerCase()).sort().join(',');
    if (fresh.hit.applicationIds.length > 10 || keySet(fresh.hit.applicationIds) !== keySet(ids)
      || !fresh.hit.applicationIds.some((id) => same(id, freshApplication.applicationId))) return refuse('ambiguous');
    const freshDecision = decideR1PublicApplications(await facts.facts([freshApplication], deps.requireR1Stage), { requireR1Stage: deps.requireR1Stage });
    if (freshDecision.kind === 'not_found') return refuse(freshDecision.reason);
    if (freshDecision.kind !== 'book' || freshDecision.candidateId !== candidateId) return refuse('ambiguous');
    const freshFlags = await flags(fresh.hit, fresh.raw, candidateId);
    if (!freshFlags.ok) return refuse(freshFlags.reason);
    deps.check();
    return Object.freeze({ status: 'selected', candidateId, applicationId: freshApplication.applicationId });
  } catch (error) {
    if (error instanceof R1PublicFactsAmbiguous) return refuse('ambiguous');
    return unavailable;
  }
}
