/**
 * The match and eligibility decisions of the public booking form (M035 S04, dark; D-S04-7..D-S04-13;
 * rewritten by the duplicates release, migration 0151).
 *
 * THE RULE. "Only people already in Ashby can take it", and (owner, 2026-12-01) "there will be many
 * candidates with duplicates that doesn't mean the r1 interview should get blocked". So the TYPED
 * EMAIL decides the person and every Ashby record of that person is pooled; duplicates never refuse.
 * What still refuses: no person, no eligible application, do-not-contact, a fraud flag, no on-file
 * email, a DSAR hold or decision block, one R1 per person and a live booking of the person (the last
 * three in SQL, 0151). Every refusal is one of {@link R1_PUBLIC_MATCH_REFUSALS}; the public page
 * shows one uniform not_found for all of them, so the reason is for our logs only. A read we cannot
 * trust or bound is one of {@link R1_PUBLIC_MATCH_UNAVAILABLE}: 503 with an alert, never a 404.
 *
 * The person (S06 match-flow.ts drives it):
 *   1. decideR1PublicEmailRows(rows asked by the typed EMAIL only): a hold or block on any of them
 *      -> person_held; else their Ashby candidate ids and application ids (any state: a paused job
 *      or an old application is a hint, never a refusal). More than 100 rows -> local_rows_limit.
 *   2. candidate.search on the typed email, ALWAYS; readR1PublicAshbySearch reads the page (more
 *      than 100 results or moreDataAvailable -> search_limit; an unreadable entry that may be the
 *      person -> search_unreadable; both 503). pickR1PublicAshbyPool keeps the exact-email hits.
 *   3. buildR1PublicPool = exact hits + the email rows' Ashby ids, at most 100 (pool_limit).
 *   The bounds were 20 rows, 20 results, 5 records and 25 applications until 0153 (owner, 2026-12-02:
 *   a person with dozens of Ashby records on one email must still book); they are now Ashby's own
 *   search page (100) and twice that for applications (200).
 *   4. The email named nobody (no exact hit, no email row): the FALLBACK
 *      decideR1PublicPhoneRows(rows asked by the typed PHONE only): exactly one distinct Ashby person
 *      -> that person; none -> no_match; several -> phone_several_people.
 * Then every pooled record is read (candidate.info) and decideR1PublicPoolFlags refuses on a
 * do-not-contact or fraud flag on ANY of them; the applications are the union over the pool (at most
 * 200, pool_applications_limit), each read fresh (application.info is the truth for which person an
 * application belongs to: an Ashby merge is not a refusal), at most 8 reads at a time.
 *
 * decideR1PublicApplications(facts, o), the fresh facts of the union:
 *   eligible = status exactly `Active`, the R1 stage when `requireR1Stage` (milestone `r1`), an
 *   enabled live mapping of the JOB (the link's own mapping, or the job's live row when the link's
 *   mapping was archived; match-facts-store.ts), and either no link (import) or a live link bound to
 *   a candidate (book). Everything else is ignored, never a refusal while another one is eligible.
 *   1. a malformed fact, more than 200 facts or a duplicate application id -> ambiguous (drift);
 *   2. exactly one eligible -> book (linked) or import (unlinked);
 *   3. several eligible -> choose (the candidate picks; the ids sorted, at most 10 offered);
 *   4. none: an Active one only on an unmapped job -> unmapped_job; off the R1 stage ->
 *      stage_not_r1; Active but terminal or unbound -> no_bookable_application; some facts, none
 *      Active -> not_active; no facts -> no_bookable_application.
 *
 * decideR1PublicCandidateFlags: `doNotContact` other than false -> do_not_contact; a fraud status of
 * Fraudulent, Unsure or any value we do not know -> fraud_flag (NotFraudulent, Unreviewed,
 * PassedFraudCheck and null pass; compared case-insensitively); no usable on-file email ->
 * no_on_file_email. resolveR1PublicOnFileEmail: Ashby's `primaryEmailAddress`, else the local email;
 * the `emailAddresses` list is never used for the invite address, and never a typed value.
 *
 * PII. Decisions carry ids and reason codes only. A hit carries the Ashby on-file emails, so it is
 * frozen and serialises to a fixed marker (a non-enumerable `toJSON`), never to its contents.
 *
 * Pure: no clock, no configuration read, no I/O, no logger. S06 logs and raises the alerts that
 * {@link r1PublicMatchAlert} names.
 */

import { ASHBY_CANDIDATE_SEARCH_LIMIT } from '../../../../integrations/ashby/types.js';
import { normalizePublicEmail } from './normalize.js';

/** Every reason a public booking form is refused (logged as the closed `error_type`). */
export const R1_PUBLIC_MATCH_REFUSALS = Object.freeze([
  'no_match',
  'phone_several_people',
  'person_held',
  'ambiguous',
  'no_bookable_application',
  'unmapped_job',
  'not_active',
  'stage_not_r1',
  'do_not_contact',
  'fraud_flag',
  'no_on_file_email',
] as const);
export type R1PublicMatchRefusal = (typeof R1_PUBLIC_MATCH_REFUSALS)[number];

/** Every read the matcher cannot trust or bound: 503 with an alert, never a pick and never a 404. */
export const R1_PUBLIC_MATCH_UNAVAILABLE = Object.freeze([
  'malformed',
  'local_rows_limit',
  'search_limit',
  'search_unreadable',
  'pool_limit',
  'pool_applications_limit',
] as const);
export type R1PublicMatchUnavailable = (typeof R1_PUBLIC_MATCH_UNAVAILABLE)[number];

/**
 * More local rows than this cannot be read whole: unavailable (0153: was 20). The lookup RPC is
 * asked for one more (101), which 0153 allows (`p_limit` 1..101).
 */
export const R1_PUBLIC_LOCAL_ROW_LIMIT = 100;
/** At most this many Ashby records are pooled as one person (0153: was 5; Ashby's search page is 100). */
export const R1_PUBLIC_MAX_POOL = 100;
/** At most this many applications over the whole pool are read and decided (0153: was 25). */
export const R1_PUBLIC_MAX_POOL_APPLICATIONS = 200;
/**
 * At most this many Ashby candidate ids of one person reach the SQL person checks: the pool plus
 * any surviving record a merged-away id answered with (0153: was 10; the 0151 functions accept
 * 1..200 since 0153).
 */
export const R1_PUBLIC_MAX_PERSON_IDS = 200;
/**
 * At most this many Ashby reads (application.info, candidate.info) of one form are in flight at
 * once. The public client makes one attempt per call (a 429 is a 503, never retried), and the key's
 * budget is 1000 requests a minute shared with the screening runtime: 8 keeps a worst case of about
 * 300 reads inside the 20 s request budget without a burst that Ashby is likely to refuse.
 */
export const R1_PUBLIC_READ_CONCURRENCY = 8;
/** At most this many applications are offered to choose from (the first ones by id). */
export const R1_PUBLIC_MAX_CHOICES = 10;

/** At most this many email entries on one Ashby candidate. */
const MAX_HIT_EMAIL_ENTRIES = 20;
/**
 * At most this many application ids on one Ashby candidate: the pool's own bound (0153: was 100, so
 * one record with more applications than that made the whole search page unreadable, 503).
 */
const MAX_HIT_APPLICATION_IDS = R1_PUBLIC_MAX_POOL_APPLICATIONS;
/** A fraud status longer than this is cut (it then matches no known value and refuses). */
const MAX_FRAUD_STATUS_LEN = 64;
/** At most this many addresses are scanned on an unreadable search entry; more -> ambiguous. */
const MAX_LOOSE_EMAIL_SCAN = 1000;
/** What a hit serialises to, in place of its contents. */
const HIT_JSON_MARKER = '[r1-public-ashby-candidate]';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** An Ashby id as `ashby_application_links` stores it (verbatim; only comparisons lower-case it). */
const ASHBY_ID = /^[A-Za-z0-9_.:-]{1,256}$/;
const MATCHED_BY: ReadonlySet<string> = new Set(['email', 'phone', 'both']);
/** Fraud statuses that let a booking through; any other value refuses (fail closed). */
const FRAUD_PASS: ReadonlySet<string> = new Set(['notfraudulent', 'unreviewed', 'passedfraudcheck']);

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** The text of a contact item (a bare string or `{ value }`), when non-blank. */
function itemValue(item: unknown): string | null {
  const value = typeof item === 'string' ? item : asObject(item)?.value;
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

const isAshbyId = (value: unknown): value is string => typeof value === 'string' && ASHBY_ID.test(value);
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const key = (id: string): string => id.toLowerCase();

function refuse(reason: R1PublicMatchRefusal): { kind: 'not_found'; reason: R1PublicMatchRefusal } {
  return Object.freeze({ kind: 'not_found' as const, reason });
}

/** Distinct values by lower-cased key, first spelling kept, sorted. */
function distinctSorted(values: readonly string[]): readonly string[] {
  const seen = new Map<string, string>();
  for (const value of values) if (!seen.has(key(value))) seen.set(key(value), value);
  return Object.freeze([...seen.values()].sort());
}

// ── Local rows ──────────────────────────────────────────────────────────────────────────────────

/** One (candidate, link) row of the local match; ids and booleans only. */
export interface R1PublicLocalRow {
  candidateId: string;
  matchedBy: 'email' | 'phone' | 'both';
  applicationId: string | null;
  ashbyCandidateId: string | null;
  linkTerminal: boolean;
  mappingEnabled: boolean;
  dsarHold: boolean;
  decisionBlocked: boolean;
}

/** What the rows matched by the typed EMAIL add to the person (step 1 of the header). */
export type R1PublicEmailRowsDecision =
  | { kind: 'ok'; matched: boolean; ashbyCandidateIds: readonly string[]; applicationIds: readonly string[] }
  | { kind: 'not_found'; reason: R1PublicMatchRefusal }
  | { kind: 'unavailable'; reason: R1PublicMatchUnavailable };

/** What the rows matched by the typed PHONE name, when the email named nobody (the fallback). */
export type R1PublicPhoneRowsDecision =
  | { kind: 'one'; ashbyCandidateId: string }
  | { kind: 'not_found'; reason: R1PublicMatchRefusal }
  | { kind: 'unavailable'; reason: R1PublicMatchUnavailable };

function isLocalRow(value: unknown): value is R1PublicLocalRow {
  const row = asObject(value);
  return row !== undefined
    && isUuid(row.candidateId)
    && typeof row.matchedBy === 'string' && MATCHED_BY.has(row.matchedBy)
    && (row.applicationId === null || isAshbyId(row.applicationId))
    && (row.ashbyCandidateId === null || isAshbyId(row.ashbyCandidateId))
    && typeof row.linkTerminal === 'boolean'
    && typeof row.mappingEnabled === 'boolean'
    && typeof row.dsarHold === 'boolean'
    && typeof row.decisionBlocked === 'boolean';
}

/** Rows the lookup could not read or bound: never a pick. */
function readRows(rows: readonly R1PublicLocalRow[]): R1PublicMatchUnavailable | null {
  if (!Array.isArray(rows) || !rows.every(isLocalRow)) return 'malformed';
  return rows.length > R1_PUBLIC_LOCAL_ROW_LIMIT ? 'local_rows_limit' : null;
}

/**
 * The rows of `findR1PublicLocalRows` asked with the typed EMAIL only. Rows matched only by a
 * phone are ignored here (the phone never refuses when the email names someone). A DSAR hold or a
 * decision block on ANY email row refuses (`person_held`): the held person is never searched in
 * Ashby or imported around the hold. Otherwise the Ashby candidate ids and application ids of the
 * email rows (any state: an old, paused or terminal application is not a refusal, only a hint).
 */
export function decideR1PublicEmailRows(rows: readonly R1PublicLocalRow[]): R1PublicEmailRowsDecision {
  const bad = readRows(rows);
  if (bad !== null) return Object.freeze({ kind: 'unavailable' as const, reason: bad });
  const mine = rows.filter((row) => row.matchedBy !== 'phone');
  if (mine.some((row) => row.dsarHold || row.decisionBlocked)) return refuse('person_held');
  const people = mine.flatMap((row) => (row.ashbyCandidateId === null ? [] : [row.ashbyCandidateId]));
  const applications = mine.flatMap((row) => (row.applicationId === null ? [] : [row.applicationId]));
  return Object.freeze({
    kind: 'ok' as const,
    matched: mine.length > 0,
    ashbyCandidateIds: distinctSorted(people),
    applicationIds: distinctSorted(applications),
  });
}

/**
 * The FALLBACK, only when the typed email is unknown everywhere (no exact Ashby hit and no local
 * email row): the rows asked with the typed PHONE only. Exactly one distinct Ashby person behind
 * them -> that person. None -> `no_match`; several -> `phone_several_people` (we cannot tell who
 * typed: no identification, not a block for duplicates). Holds are the SQL person checks' (they
 * cover every row of that Ashby person).
 */
export function decideR1PublicPhoneRows(rows: readonly R1PublicLocalRow[]): R1PublicPhoneRowsDecision {
  const bad = readRows(rows);
  if (bad !== null) return Object.freeze({ kind: 'unavailable' as const, reason: bad });
  const people = distinctSorted(rows
    .filter((row) => row.matchedBy !== 'email')
    .flatMap((row) => (row.ashbyCandidateId === null ? [] : [row.ashbyCandidateId])));
  if (people.length === 0) return refuse('no_match');
  if (people.length > 1) return refuse('phone_several_people');
  return Object.freeze({ kind: 'one' as const, ashbyCandidateId: people[0]! });
}

// ── Ashby candidates ────────────────────────────────────────────────────────────────────────────

/** One Ashby candidate as the matcher needs it. `emails` are normalised; ids are verbatim. */
export interface R1PublicAshbyCandidateHit {
  id: string;
  emails: readonly string[];
  applicationIds: readonly string[];
  doNotContact: boolean;
  fraudStatus: string | null;
}

/** Read one Ashby `Candidate` object; null when it is not one we can trust. */
export function readR1PublicAshbyCandidate(raw: unknown): R1PublicAshbyCandidateHit | null {
  const candidate = asObject(raw);
  if (!candidate || !isUuid(candidate.id)) return null;

  const listed = candidate.emailAddresses;
  if (listed !== undefined && (!Array.isArray(listed) || listed.length > MAX_HIT_EMAIL_ENTRIES)) return null;
  const emails: string[] = [];
  for (const item of [candidate.primaryEmailAddress, ...((listed as unknown[] | undefined) ?? [])]) {
    const value = itemValue(item);
    const email = value === null ? null : normalizePublicEmail(value);
    if (email !== null && !emails.includes(email)) emails.push(email);
  }

  const ids = candidate.applicationIds;
  if (!Array.isArray(ids) || ids.length > MAX_HIT_APPLICATION_IDS || !ids.every(isUuid)) return null;
  const applicationIds: string[] = [];
  for (const id of ids as string[]) {
    if (!applicationIds.some((seen) => key(seen) === key(id))) applicationIds.push(id);
  }

  const fraud = candidate.fraudStatus;
  if (fraud !== undefined && fraud !== null && typeof fraud !== 'string') return null;

  const hit: R1PublicAshbyCandidateHit = {
    id: candidate.id,
    emails: Object.freeze(emails),
    applicationIds: Object.freeze(applicationIds),
    doNotContact: candidate.doNotContact === false ? false : true,
    fraudStatus: typeof fraud === 'string' ? fraud.slice(0, MAX_FRAUD_STATUS_LEN) : null,
  };
  Object.defineProperty(hit, 'toJSON', { value: () => HIT_JSON_MARKER, enumerable: false });
  return Object.freeze(hit);
}

/**
 * Whether an entry the strict reader refused could be the typed person: true when one of its
 * addresses normalises to `typed`, and also when its addresses cannot be scanned (fail closed).
 */
function mayCarryEmail(entry: Record<string, unknown>, typed: string): boolean {
  const listed = entry.emailAddresses;
  if (listed !== undefined && listed !== null && !Array.isArray(listed)) return true;
  const items: unknown[] = [entry.primaryEmailAddress, ...((listed as unknown[] | null | undefined) ?? [])];
  if (items.length > MAX_LOOSE_EMAIL_SCAN) return true;
  return items.some((item) => {
    const value = itemValue(item);
    return value !== null && normalizePublicEmail(value) === typed;
  });
}

/**
 * Read one `candidate.search` page (`results` and `moreDataAvailable` of the response). S06 passes
 * the typed email (`o.email`), so an unreadable entry that is not that person does not fail the page.
 */
export function readR1PublicAshbySearch(
  page: { results: unknown; moreDataAvailable?: boolean },
  o?: { email?: string | null },
):
  | { ok: true; hits: readonly R1PublicAshbyCandidateHit[] }
  | { ok: false; reason: 'search_limit' | 'search_unreadable' | 'malformed' } {
  const envelope = asObject(page);
  if (!envelope || !Array.isArray(envelope.results)) return Object.freeze({ ok: false as const, reason: 'malformed' as const });
  const more = envelope.moreDataAvailable;
  if (more !== undefined && typeof more !== 'boolean') return Object.freeze({ ok: false as const, reason: 'malformed' as const });
  if (more === true || envelope.results.length > ASHBY_CANDIDATE_SEARCH_LIMIT) {
    return Object.freeze({ ok: false as const, reason: 'search_limit' as const });
  }
  const typed = typeof o?.email === 'string' ? normalizePublicEmail(o.email) : null;
  const hits: R1PublicAshbyCandidateHit[] = [];
  let unreadable = false;
  for (const entry of envelope.results as unknown[]) {
    const hit = readR1PublicAshbyCandidate(entry);
    if (hit !== null) {
      hits.push(hit);
      continue;
    }
    const object = asObject(entry);
    if (object === undefined || typed === null) return Object.freeze({ ok: false as const, reason: 'malformed' as const });
    // Unreadable, but maybe the person: never pick around it.
    if (mayCarryEmail(object, typed)) unreadable = true;
  }
  if (unreadable) return Object.freeze({ ok: false as const, reason: 'search_unreadable' as const });
  return Object.freeze({ ok: true as const, hits: Object.freeze(hits) });
}

function isHit(value: unknown): value is R1PublicAshbyCandidateHit {
  const hit = asObject(value);
  return hit !== undefined
    && typeof hit.id === 'string'
    && Array.isArray(hit.emails)
    && Array.isArray(hit.applicationIds);
}

/**
 * The Ashby records that carry EXACTLY the typed email (after normalisation; Ashby's own
 * exact/partial behaviour is unverified, so we filter ourselves), deduplicated by id and sorted.
 * Several records are one person (duplicates are pooled, never a refusal). A typed email that does
 * not normalise, or a hit list that is not well formed -> `malformed` (fail closed, 503).
 */
export function pickR1PublicAshbyPool(
  email: string,
  hits: readonly R1PublicAshbyCandidateHit[],
): { kind: 'pool'; ids: readonly string[] } | { kind: 'unavailable'; reason: R1PublicMatchUnavailable } {
  const typed = typeof email === 'string' ? normalizePublicEmail(email) : null;
  if (typed === null || !Array.isArray(hits) || hits.length > ASHBY_CANDIDATE_SEARCH_LIMIT || !hits.every(isHit)) {
    return Object.freeze({ kind: 'unavailable' as const, reason: 'malformed' as const });
  }
  const exact = hits
    .filter((hit) => hit.emails.some((value) => typeof value === 'string' && normalizePublicEmail(value) === typed))
    .map((hit) => hit.id);
  return Object.freeze({ kind: 'pool' as const, ids: distinctSorted(exact) });
}

/**
 * The person's pool: the exact Ashby hits plus the Ashby ids of the local EMAIL rows, deduplicated
 * (case ignored) and sorted. More than {@link R1_PUBLIC_MAX_POOL} records -> `pool_limit`.
 */
export function buildR1PublicPool(
  exactIds: readonly string[],
  localIds: readonly string[],
): { kind: 'pool'; ids: readonly string[] } | { kind: 'unavailable'; reason: R1PublicMatchUnavailable } {
  if (!Array.isArray(exactIds) || !Array.isArray(localIds) || ![...exactIds, ...localIds].every(isAshbyId)) {
    return Object.freeze({ kind: 'unavailable' as const, reason: 'malformed' as const });
  }
  const ids = distinctSorted([...exactIds, ...localIds]);
  if (ids.length > R1_PUBLIC_MAX_POOL) return Object.freeze({ kind: 'unavailable' as const, reason: 'pool_limit' as const });
  return Object.freeze({ kind: 'pool' as const, ids });
}

// ── Applications ────────────────────────────────────────────────────────────────────────────────

/** The fresh Ashby facts of one application, joined with our link and mapping (S06 builds these). */
export interface R1PublicApplicationFacts {
  applicationId: string;
  status: string | null;
  jobId: string | null;
  stageId: string | null;
  stageMilestone: string | null;
  mappingEnabled: boolean;
  link: { candidateId: string | null; terminal: boolean } | null;
}

const isTextOrNull = (value: unknown): boolean => value === null || typeof value === 'string';

function isFacts(value: unknown): value is R1PublicApplicationFacts {
  const fact = asObject(value);
  if (!fact || !isAshbyId(fact.applicationId)) return false;
  if (!isTextOrNull(fact.status) || !isTextOrNull(fact.jobId) || !isTextOrNull(fact.stageId)) return false;
  if (!isTextOrNull(fact.stageMilestone) || typeof fact.mappingEnabled !== 'boolean') return false;
  if (fact.link === null) return true;
  const link = asObject(fact.link);
  return link !== undefined
    && (link.candidateId === null || isUuid(link.candidateId))
    && typeof link.terminal === 'boolean';
}

export type R1PublicApplicationsDecision =
  | { kind: 'book'; candidateId: string; applicationId: string }
  | { kind: 'import'; applicationId: string }
  | { kind: 'choose'; applicationIds: readonly string[] }
  | { kind: 'not_found'; reason: R1PublicMatchRefusal };

/** Decide which of one person's applications the form books (or imports), offers, or refuse. */
export function decideR1PublicApplications(
  facts: readonly R1PublicApplicationFacts[],
  o: { requireR1Stage: boolean },
): R1PublicApplicationsDecision {
  if (!Array.isArray(facts) || facts.length > R1_PUBLIC_MAX_POOL_APPLICATIONS) return refuse('ambiguous');
  if (!facts.every(isFacts)) return refuse('ambiguous');
  if (new Set(facts.map((fact) => key(fact.applicationId))).size !== facts.length) return refuse('ambiguous');

  // Fail closed: only an explicit `false` switches the R1-stage rule off.
  const requireStage = o?.requireR1Stage !== false;
  const active = (fact: R1PublicApplicationFacts) => fact.status === 'Active';
  const stageOk = (fact: R1PublicApplicationFacts) => !requireStage || fact.stageMilestone === 'r1';
  const eligible = facts.filter(
    (fact) => active(fact) && stageOk(fact) && fact.mappingEnabled
      && (fact.link === null || (!fact.link.terminal && fact.link.candidateId !== null)),
  );

  if (eligible.length === 1) {
    const [fact] = eligible as [R1PublicApplicationFacts];
    if (fact.link === null) return Object.freeze({ kind: 'import' as const, applicationId: fact.applicationId });
    return Object.freeze({
      kind: 'book' as const,
      candidateId: fact.link.candidateId as string,
      applicationId: fact.applicationId,
    });
  }
  if (eligible.length > 1) {
    // The candidate chooses (owner, 2026-12-01); never a guess, never a refusal.
    const ids = [...eligible.map((fact) => fact.applicationId)].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
    return Object.freeze({ kind: 'choose' as const, applicationIds: Object.freeze(ids.slice(0, R1_PUBLIC_MAX_CHOICES)) });
  }
  if (facts.some((fact) => active(fact) && stageOk(fact) && !fact.mappingEnabled && fact.link?.terminal !== true)) {
    return refuse('unmapped_job');
  }
  if (facts.some((fact) => active(fact) && !stageOk(fact))) return refuse('stage_not_r1');
  if (facts.some(active)) return refuse('no_bookable_application');
  if (facts.length > 0) return refuse('not_active');
  return refuse('no_bookable_application');
}

// ── Candidate flags and the on-file email ───────────────────────────────────────────────────────

/** Ashby's do-not-contact and fraud flags, and the presence of an address to invite. */
export function decideR1PublicCandidateFlags(p: {
  doNotContact: boolean;
  fraudStatus: string | null;
  onFileEmail: string | null;
}): { ok: true } | { ok: false; reason: R1PublicMatchRefusal } {
  if (p.doNotContact !== false) return Object.freeze({ ok: false as const, reason: 'do_not_contact' as const });
  const fraud = p.fraudStatus;
  if (fraud !== null && (typeof fraud !== 'string' || !FRAUD_PASS.has(fraud.toLowerCase()))) {
    return Object.freeze({ ok: false as const, reason: 'fraud_flag' as const });
  }
  const email = typeof p.onFileEmail === 'string' ? normalizePublicEmail(p.onFileEmail) : null;
  if (email === null) return Object.freeze({ ok: false as const, reason: 'no_on_file_email' as const });
  return Object.freeze({ ok: true as const });
}

/**
 * The address the invite goes to: Ashby's `primaryEmailAddress` of the `candidate.info` results
 * (a bare string or `{ value }`), normalised; when it is absent, blank or unusable, the local
 * `candidates.email`, normalised; else null. Never the typed address and never the list.
 */
export function resolveR1PublicOnFileEmail(candidateInfoResults: unknown, localEmail: string | null): string | null {
  const primary = itemValue(asObject(candidateInfoResults)?.primaryEmailAddress);
  const fromAshby = primary === null ? null : normalizePublicEmail(primary);
  if (fromAshby !== null) return fromAshby;
  return typeof localEmail === 'string' ? normalizePublicEmail(localEmail) : null;
}

/**
 * The flags over the WHOLE pool: a do-not-contact or fraud flag on ANY pooled record refuses (a
 * duplicate record carrying the flag is the same person). The on-file email is checked separately,
 * on the record that owns the chosen application.
 */
export function decideR1PublicPoolFlags(
  hits: readonly Pick<R1PublicAshbyCandidateHit, 'doNotContact' | 'fraudStatus'>[],
): { ok: true } | { ok: false; reason: R1PublicMatchRefusal } {
  if (!Array.isArray(hits) || hits.length === 0) return Object.freeze({ ok: false as const, reason: 'no_match' as const });
  for (const hit of hits) {
    if (asObject(hit) === undefined || hit.doNotContact !== false) {
      return Object.freeze({ ok: false as const, reason: 'do_not_contact' as const });
    }
  }
  for (const hit of hits) {
    const fraud = hit.fraudStatus;
    if (fraud !== null && (typeof fraud !== 'string' || !FRAUD_PASS.has(fraud.toLowerCase()))) {
      return Object.freeze({ ok: false as const, reason: 'fraud_flag' as const });
    }
  }
  return Object.freeze({ ok: true as const });
}

// ── Alerts ──────────────────────────────────────────────────────────────────────────────────────

export type R1PublicMatchAlert = 'r1_meet_public_ambiguous_match' | 'r1_meet_public_unmapped_job';

/** The alert of a read the matcher could not trust or bound (always raised: it answers 503). */
export const R1_PUBLIC_MATCH_LIMIT_ALERT = 'r1_meet_public_match_limit';

/** The alert S06 raises for a refusal, or null (a plain miss or a flag is not alert-worthy). */
export function r1PublicMatchAlert(reason: R1PublicMatchRefusal): R1PublicMatchAlert | null {
  switch (reason) {
    case 'ambiguous':
      return 'r1_meet_public_ambiguous_match';
    case 'unmapped_job':
      return 'r1_meet_public_unmapped_job';
    default:
      return null;
  }
}
