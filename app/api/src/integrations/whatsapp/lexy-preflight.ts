/**
 * whatsapp/lexy-preflight.ts: the Ashby check before Lexy's template goes out (M052, design 4.6).
 *
 * The same /book decision on this one application, so Lexy never invites someone the booking page would
 * turn away:
 *   1. application.info: which person it belongs to, its job, stage and status;
 *   2. candidate.info: do-not-contact, fraud flag, an email on file (decideR1PublicCandidateFlags);
 *   3. our link and mapping, and the stage catalogue when the R1-stage rule is on
 *      (createR1PublicMatchFactsStore), then decideR1PublicApplications on that one fact.
 * Both deciders are pure. Ashby or the database not answering is `unavailable` (the sender queues the
 * message again; nothing is sent). A record Ashby says is not there is `not_active`.
 *
 * Never throws. Answers codes only: no id, name, email or number leaves this module, and it logs
 * nothing (the sender logs the code under `whatsapp_lexy_preflight`, never the R1 public alerts).
 */
import type { AshbyClient } from '../ashby/client.js';
import { AshbyError } from '../ashby/errors.js';
import { extractApplicationInfo } from '../ashby/extractors.js';
import { extractAshbyApplicationStatus } from '../ashby/candidate-profile.js';
import type { R1PublicApplicationView } from '../../lib/r1/meet/public/match-facts-store.js';
import {
  decideR1PublicApplications,
  decideR1PublicCandidateFlags,
  readR1PublicAshbyCandidate,
  resolveR1PublicOnFileEmail,
  type R1PublicApplicationFacts,
} from '../../lib/r1/meet/public/match.js';

export type LexyPreflightResult =
  | { ok: true }
  | { ok: false; kind: 'refused'; code: string }
  | { ok: false; kind: 'unavailable'; code: string };

export interface LexyPreflightDeps {
  ashby: Pick<AshbyClient, 'applicationInfo' | 'candidateInfo'>;
  /** createR1PublicMatchFactsStore(db).facts */
  facts: (views: readonly R1PublicApplicationView[], requireR1Stage: boolean) => Promise<readonly R1PublicApplicationFacts[]>;
  requireR1Stage: boolean;
}

/** Ashby errors that mean "this record is not there" (a merged-away id), not "Ashby is down". */
const GONE: ReadonlySet<string> = new Set(['logical_failure', 'http_client_error']);
const ASHBY_ID = /^[A-Za-z0-9_.:-]{1,256}$/;

/** /book refusal reasons as Lexy refusal codes (texts the staff page shows). */
const REASON_CODE: Readonly<Record<string, string>> = Object.freeze({
  unmapped_job: 'job_not_mapped',
  no_bookable_application: 'application_closed',
  not_active: 'not_active',
  stage_not_r1: 'stage_not_r1',
  do_not_contact: 'do_not_contact',
  fraud_flag: 'fraud_flag',
  no_on_file_email: 'no_on_file_email',
});

const refused = (code: string): LexyPreflightResult => ({ ok: false, kind: 'refused', code });
const unavailable = (code: string): LexyPreflightResult => ({ ok: false, kind: 'unavailable', code });

function ashbyFailure(error: unknown): LexyPreflightResult {
  if (error instanceof AshbyError && GONE.has(error.category)) return refused('not_active');
  return unavailable('ashby_unavailable');
}

export async function runLexyPreflight(deps: LexyPreflightDeps, ashbyApplicationId: unknown): Promise<LexyPreflightResult> {
  if (typeof ashbyApplicationId !== 'string' || !ASHBY_ID.test(ashbyApplicationId)) return refused('not_found');
  try {
    // 1. The application, fresh.
    let appResults: unknown;
    try {
      appResults = (await deps.ashby.applicationInfo(ashbyApplicationId)).results;
    } catch (error) {
      return ashbyFailure(error);
    }
    const info = extractApplicationInfo(appResults);
    if (!info.applicationId || !info.candidateId || info.applicationId.toLowerCase() !== ashbyApplicationId.toLowerCase()) {
      return unavailable('ashby_unreadable');
    }
    const view: R1PublicApplicationView = {
      applicationId: info.applicationId,
      candidateId: info.candidateId,
      jobId: info.jobId ?? null,
      stageId: info.currentStageId ?? null,
      status: extractAshbyApplicationStatus(appResults),
    };

    // 2. The person's flags and an email on file (the invite goes to it after booking).
    let candResults: unknown;
    try {
      candResults = (await deps.ashby.candidateInfo(info.candidateId)).results;
    } catch (error) {
      return ashbyFailure(error);
    }
    const hit = readR1PublicAshbyCandidate(candResults);
    if (hit === null) return unavailable('ashby_unreadable');
    const flags = decideR1PublicCandidateFlags({
      doNotContact: hit.doNotContact,
      fraudStatus: hit.fraudStatus,
      onFileEmail: resolveR1PublicOnFileEmail(candResults, null),
    });
    if (!flags.ok) return refused(REASON_CODE[flags.reason] ?? flags.reason);

    // 3. Our link, mapping and stage, then /book's own decision on this one application.
    let facts: readonly R1PublicApplicationFacts[];
    try {
      facts = await deps.facts([view], deps.requireR1Stage);
    } catch {
      return unavailable('db_unavailable');
    }
    const decision = decideR1PublicApplications(facts, { requireR1Stage: deps.requireR1Stage });
    if (decision.kind === 'book' || decision.kind === 'import') return { ok: true };
    if (decision.kind === 'choose') return unavailable('ambiguous');
    if (decision.reason === 'ambiguous') return unavailable('ambiguous');
    return refused(REASON_CODE[decision.reason] ?? decision.reason);
  } catch {
    return unavailable('preflight_error');
  }
}
