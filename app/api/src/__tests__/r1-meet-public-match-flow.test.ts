/** Real S04/S12 orchestration over ID-only fake stores and offline Ashby transport. */
import { afterEach, describe, expect, it } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { matchR1PublicBooking } from '../lib/r1/meet/public/match-flow.js';
import { bindR1PublicDbDeadline, createR1PublicMatchFactsStore } from '../lib/r1/meet/public/match-facts-store.js';
import { R1_PUBLIC_IMPORT_REFUSAL_CODES } from '../lib/r1/meet/public/import-store.js';
import { decideR1PublicApplications } from '../lib/r1/meet/public/match.js';
import { createR1MeetPublicBookingWorld } from './support/r1-meet-public-booking-world.js';
import { fixtureId } from './support/r1-meet-harness.js';

const cleanups: (() => void)[] = [];
afterEach(() => { cleanups.splice(0).forEach((f) => f()); });
function fixture() {
  const w = createR1MeetPublicBookingWorld();
  const guard = w.installNetworkTripwire(); cleanups.push(() => { guard.restore(); expect(guard.hits()).toBe(0); });
  let active = true;
  const bound = bindR1PublicDbDeadline(w.client as any, { monotonicNow: w.monotonicNow, deadlineAt: 20000, active: () => active });
  cleanups.push(bound.dispose);
  const deps = { db: bound.db, ashby: w.ashby, now: w.now, monotonicNow: w.monotonicNow, deadlineAt: 20000,
    check: bound.check, active: () => active, requireR1Stage: false, log: w.log, source: w.source };
  const run = (email: string | null = w.typed.email, phone: string | null = w.typed.phone, option: string | null = null) =>
    matchR1PublicBooking(deps, { email, phone, option });
  const person = w.people.get(w.personId) as Record<string, any>;
  const app = w.applications.get(w.applicationId) as Record<string, any>;
  const local = () => { w.db.tables.candidates[0]!.phone_e164 = w.typed.phone; };
  const unlinked = () => { w.db.tables.ashby_application_links.length = 0; };
  return { w, deps, run, person, app, local, unlinked, off: () => { active = false; } };
}
const selected = (h: ReturnType<typeof fixture>) => ({ status: 'selected', candidateId: h.w.candidateId, applicationId: h.w.applicationId,
  ashbyCandidateIds: [h.w.personId] });
const ok = (data: unknown) => ({ data, error: null });

describe('ordered selected-person flow', () => {
  it.each(['local email', 'local phone', 'search linked', 'discover person'] as const)('%s always freshly reads application and person', async (mode) => {
    const h = fixture();
    if (mode === 'local email') h.w.db.tables.candidates[0]!.email = h.w.typed.email;
    if (mode === 'local phone' || mode === 'discover person') h.local();
    if (mode === 'discover person') h.w.db.tables.ashby_application_links[0]!.external_candidate_id = null;
    expect(await h.run()).toEqual(selected(h));
    const operations = h.w.ashbyCalls.map((c) => c.operation);
    expect(operations.slice(-2)).toEqual(['application.info', 'candidate.info']);
    expect(operations.filter((op) => op === 'application.info').length).toBeGreaterThanOrEqual(2);
    expect(h.w.db.tables.r1_meet_bookings).toEqual([]);
  });
  it('an email row whose link has no Ashby person id, and an email Ashby no longer lists: application.info names the person', async () => {
    const h = fixture();
    h.w.db.tables.candidates[0]!.email = h.w.typed.email;
    h.w.db.tables.ashby_application_links[0]!.external_candidate_id = null;
    // Ashby no longer carries the typed email on the person (it was changed there after the import).
    h.person.primaryEmailAddress = { value: 'changed-in-ashby@example.invalid' }; h.person.emailAddresses = [];
    const answer = await h.run();
    expect(answer).toEqual(selected(h));
    const operations = h.w.ashbyCalls.map((c) => c.operation);
    expect(operations[0]).toBe('candidate.search');
    expect(operations[1]).toBe('application.info');
    // The phone lookup is never used: the email named a local row.
    expect(h.w.db.calls.filter((c) => c.name === 'r1_meet_public_local_rows').map((c) => c.args)).toEqual([
      { p_email: h.w.typed.email, p_phone: null, p_limit: 101 }]);
  });
  it('uses local on-file fallback independently of a new typed email', async () => {
    const h = fixture(); h.local(); delete h.person.primaryEmailAddress; h.person.emailAddresses = [];
    expect(await h.run()).toEqual(selected(h));
    expect(h.w.ashbyCalls.find((c) => c.operation === 'candidate.search')?.body).toEqual({ email: h.w.typed.email, limit: 100 });
    expect(h.w.db.tables.candidates[0]!.email).toBe(h.w.onFile.email);
  });
  it('the phone never refuses when the email names the person (another Ashby person behind the typed phone)', async () => {
    const h = fixture(); const other = fixtureId(), otherApp = fixtureId();
    h.w.db.seedCandidate({ id: other, email: 'someone-else@example.invalid', phone_e164: h.w.typed.phone, decision_use_blocked_at: null });
    Object.assign(h.w.db.linkApplication(otherApp, other), { id: fixtureId(), external_candidate_id: fixtureId(), job_mapping_id: h.w.mappingId });
    h.w.db.tables.data_subject_requests.push({ candidate_id: other, request_type: 'restrict', request_status: 'pending' });
    expect(await h.run()).toEqual(selected(h));
    expect(h.w.db.calls.filter((c) => c.name === 'r1_meet_public_local_rows').map((c) => c.args)).toEqual([
      { p_email: h.w.typed.email, p_phone: null, p_limit: 101 }]);
  });
  it('several eligible applications: the candidate chooses, and only an option for an eligible one books', async () => {
    const h = fixture(); const id = fixtureId();
    h.person.applicationIds.push(id); h.w.applications.set(id, { ...h.app, id, job: { id: 'world-job', title: 'Senior Sales Associate' } });
    const first = await h.run();
    expect(first.status).toBe('choose');
    const options = (first as unknown as { options: { option: string; title: string }[] }).options;
    expect(options).toHaveLength(2);
    expect(options.map((o) => o.title).sort()).toEqual(['Application 1', 'Senior Sales Associate'].sort());
    expect(JSON.stringify(options)).not.toContain(id);
    expect(JSON.stringify(options)).not.toContain(h.w.applicationId);
    expect(h.w.logs.map((l) => l.meta)).toContainEqual({ error_category: 'r1_meet_public_choice_offered', error_type: 'options_2' });
    expect(h.w.db.calls.some((c) => c.name === 'r1_meet_public_import_person_application')).toBe(false);
    // The option of the new (unlinked) application imports it; a forged option answers the choice again.
    const pick = options.find((o) => o.title === 'Senior Sales Associate')!.option;
    const forged = await h.run(h.w.typed.email, h.w.typed.phone, 'o1.' + 'A'.repeat(43));
    expect(forged.status).toBe('choose');
    const chosen = await h.run(h.w.typed.email, h.w.typed.phone, pick);
    expect(chosen).toMatchObject({ status: 'selected', applicationId: id });
    // The same option typed with ANOTHER email is someone else's: never accepted.
    const h2 = fixture(); h2.person.applicationIds.push(id); h2.w.applications.set(id, { ...h2.app, id });
    h2.person.emailAddresses.push({ value: 'second@example.invalid' });
    expect((await h2.run('second@example.invalid', null, pick)).status).toBe('choose');
  });
  it.each(['changed list', 'fresh inactive', 'fresh owner', 'fresh person', 'fresh flags', 'fresh missing email'])('fails closed on %s', async (mode) => {
    const h = fixture();
    // The search path reads the person from the search page; candidate.info is the FRESH read.
    if (mode === 'changed list') h.w.scriptAshby('candidate.info', { ...h.person, applicationIds: [h.w.applicationId, fixtureId()] });
    if (mode === 'fresh inactive') h.w.scriptAshby('application.info', h.app, { ...h.app, status: 'Archived' });
    if (mode === 'fresh owner') h.w.scriptAshby('application.info', h.app, { ...h.app, candidate: { id: fixtureId() } });
    if (mode === 'fresh person') h.w.scriptAshby('candidate.info', { ...h.person, id: fixtureId() });
    if (mode === 'fresh flags') h.w.scriptAshby('candidate.info', { ...h.person, doNotContact: true });
    if (mode === 'fresh missing email') { h.w.db.tables.candidates[0]!.email = null;
      h.w.scriptAshby('candidate.info', { ...h.person, primaryEmailAddress: null }); }
    const answer = await h.run();
    // A new application that appeared after the decision does not change the chosen one (the
    // duplicates release dropped the list-equality check): booked.
    expect(answer.status).toBe(mode === 'changed list' ? 'selected' : 'not_found');
    expect(h.w.googleFake.calls).toEqual([]);
  });
});

describe('uniform match refusal and vendor drift', () => {
  it.each(['no match', 'unmapped', 'terminal', 'unbound', 'hold on an email row', 'block on an email row', 'inactive', 'stage',
    'doNotContact', 'fraud', 'no email', 'phone names several people'] as const)('%s never picks or imports, and logs its closed code', async (mode) => {
    const h = fixture(); h.local();
    if (mode === 'no match') { h.w.db.tables.candidates[0]!.phone_e164 = null; h.person.emailAddresses = []; delete h.person.primaryEmailAddress; }
    if (mode === 'unmapped') h.w.db.tables.ashby_job_mappings[0]!.status = 'disabled';
    if (mode === 'terminal') h.w.db.tables.ashby_application_links[0]!.terminal_state = 'archived';
    if (mode === 'unbound') { h.w.db.tables.ashby_application_links[0]!.candidate_id = null; h.w.db.tables.candidates[0]!.phone_e164 = null; }
    if (mode === 'hold on an email row') { h.w.db.tables.candidates[0]!.email = h.w.typed.email;
      h.w.db.tables.data_subject_requests.push({ candidate_id: h.w.candidateId, request_type: 'restrict', request_status: 'fulfilled' }); }
    if (mode === 'block on an email row') { h.w.db.tables.candidates[0]!.email = h.w.typed.email;
      h.w.db.tables.candidates[0]!.decision_use_blocked_at = new Date(h.w.now()).toISOString(); }
    if (mode === 'inactive') h.app.status = 'Hired';
    if (mode === 'stage') h.deps.requireR1Stage = true;
    if (mode === 'doNotContact') h.person.doNotContact = true;
    if (mode === 'fraud') h.person.fraudStatus = 'Unsure';
    if (mode === 'no email') { h.person.primaryEmailAddress = null; h.w.db.tables.candidates[0]!.email = null; }
    if (mode === 'phone names several people') { h.person.emailAddresses = []; delete h.person.primaryEmailAddress;
      const other = fixtureId(); h.w.db.seedCandidate({ id: other, email: 'x@example.invalid', phone_e164: h.w.typed.phone, decision_use_blocked_at: null });
      Object.assign(h.w.db.linkApplication(fixtureId(), other), { id: fixtureId(), external_candidate_id: fixtureId(), job_mapping_id: h.w.mappingId }); }
    expect(await h.run()).toEqual({ status: 'not_found' });
    expect(h.w.db.calls.some((c) => c.name === 'r1_meet_public_import_person_application')).toBe(false);
    const code = { 'no match': 'no_match', unmapped: 'unmapped_job', terminal: 'no_bookable_application', unbound: 'no_bookable_application',
      'hold on an email row': 'person_held', 'block on an email row': 'person_held', inactive: 'not_active', stage: 'stage_not_r1',
      doNotContact: 'do_not_contact', fraud: 'fraud_flag', 'no email': 'no_on_file_email', 'phone names several people': 'phone_several_people' }[mode];
    const lines = h.w.logs.filter((l) => l.meta.error_type === code);
    expect(lines).toHaveLength(1);
    expect(JSON.stringify(h.w.logs)).not.toContain(h.w.typed.email);
    expect(JSON.stringify(h.w.logs)).not.toContain(h.w.personId);
  });
  it.each(['local overflow', 'person overflow', 'search overflow', 'pool overflow'] as const)('%s answers 503 with the limit alert, never a silent 404', async (mode) => {
    const h = fixture();
    // The bounds since 0153: 100 local rows, 200 applications, Ashby's page of 100, 100 records.
    if (mode === 'local overflow') for (let i = 0; i < 101; i++) h.w.db.seedCandidate({ id: fixtureId(), email: h.w.typed.email,
      phone_e164: null, decision_use_blocked_at: null });
    // 201 applications over two records (one record may carry up to 200: 0153).
    if (mode === 'person overflow') { const twin = fixtureId(); h.person.applicationIds = Array.from({ length: 101 }, (_, i) => i ? fixtureId() : h.w.applicationId);
      h.w.people.set(twin, { ...h.person, id: twin, applicationIds: Array.from({ length: 100 }, () => fixtureId()) }); }
    if (mode === 'search overflow') h.w.scriptAshby('candidate.search', Array.from({ length: 101 }, () => ({ ...h.person, id: fixtureId() })));
    // A full search page of 100 OTHER records plus the email row's own record: 101 in the pool.
    if (mode === 'pool overflow') { h.w.db.tables.candidates[0]!.email = h.w.typed.email;
      h.w.scriptAshby('candidate.search', Array.from({ length: 100 }, () => ({ ...h.person, id: fixtureId() }))); }
    expect(await h.run()).toEqual({ status: 'unavailable' });
    const reason = { 'local overflow': 'local_rows_limit', 'person overflow': 'pool_applications_limit', 'search overflow': 'search_limit',
      'pool overflow': 'pool_limit' }[mode];
    expect(h.w.logs.map((l) => l.meta)).toContainEqual({ error_category: 'r1_meet_public_match_limit', error_type: reason });
    expect(h.w.ashbyCalls.filter((c) => c.operation === 'application.info')).toEqual([]);
  });
  it.each(['candidate.info', 'application.info', 'candidate.search'])('%s unavailable is closed', async (operation) => {
    const h = fixture();
    // candidate.info is read first only for a person known locally (not found by the search).
    if (operation === 'candidate.info') { h.w.db.tables.candidates[0]!.email = h.w.typed.email; h.person.emailAddresses = []; delete h.person.primaryEmailAddress; }
    h.w.scriptAshby(operation, new Error(h.w.typed.email));
    expect(await h.run()).toEqual({ status: 'unavailable' });
    expect(JSON.stringify(h.w.logs)).not.toContain(h.w.typed.email);
    expect(h.w.logs.some((l) => l.meta.error_category === 'r1_meet_public_ashby_unavailable')).toBe(true);
  });
  it('requires normalized email on search and never searches phone/name', async () => {
    const h = fixture(); expect(await h.run(null, null)).toEqual({ status: 'not_found' }); expect(h.w.ashbyCalls).toEqual([]);
  });
  it.each(['wrong application', 'missing application', 'missing person', 'bad search'])('malformed %s is unavailable', async (mode) => {
    const h = fixture();
    if (mode === 'wrong application') h.app.id = fixtureId();
    if (mode === 'missing application') delete h.app.id;
    if (mode === 'missing person') delete h.app.candidate;
    if (mode === 'bad search') h.w.scriptAshby('candidate.search', [null]);
    expect(await h.run()).toEqual({ status: 'unavailable' });
    expect(h.w.logs.some((l) => l.meta.error_category === 'r1_meet_public_ashby_unavailable')).toBe(true);
  });
  it('an unreadable search entry that may be the person is 503 with the limit alert', async () => {
    const h = fixture(); h.person.applicationIds = null;
    expect(await h.run()).toEqual({ status: 'unavailable' });
    expect(h.w.logs.map((l) => l.meta)).toContainEqual({ error_category: 'r1_meet_public_match_limit', error_type: 'search_unreadable' });
  });
  it('stage catalog r1 admits only when explicitly required and present', async () => {
    const h = fixture(); h.deps.requireR1Stage = true; h.app.currentInterviewStage = { id: 'stage-1' };
    h.w.stages.push({ stage_id: 'stage-1', milestone: 'r1' });
    expect(await h.run()).toEqual(selected(h));
  });
});

describe('shell-only import', () => {
  it('imports Ashby profile then performs fresh checks', async () => {
    const h = fixture(); h.unlinked();
    const answer = await h.run(); expect(answer.status).toBe('selected');
    expect(h.w.db.tables.candidates).toHaveLength(2);
    const shell = h.w.db.tables.candidates[1]!;
    expect(shell).toMatchObject({ name: h.w.onFile.name, email: h.w.onFile.email, phone_valid: false, phone_raw: null });
    expect(h.w.db.tables.ashby_application_links[0]).toMatchObject({ intake_type: 'r1_public_booking', candidate_id: shell.id });
    expect(h.w.ashbyCalls.map((c) => c.operation)).toEqual(['candidate.search', 'application.info', 'application.info', 'candidate.info', 'application.info', 'candidate.info']);
    expect(h.w.db.tables.job_queue).toEqual([]);
  });
  it('adopts an existing link returned by an import race', async () => {
    const h = fixture(); const saved = h.w.db.tables.ashby_application_links[0]!; h.unlinked();
    h.w.scriptRpc('r1_meet_public_import_person_application', async (_a, next) => { h.w.db.tables.ashby_application_links.push(saved); return next(); });
    expect(await h.run()).toEqual(selected(h)); expect(h.w.db.tables.candidates).toHaveLength(1);
  });
  it.each(R1_PUBLIC_IMPORT_REFUSAL_CODES)('maps import RPC %s once', async (code) => {
    const h = fixture(); h.unlinked(); h.w.scriptRpc('r1_meet_public_import_person_application', ok({ status: 'refused', code }));
    expect(await h.run()).toEqual({ status: 'not_found' });
    expect(h.w.logs.filter((l) => l.meta.error_category === 'r1_meet_public_import_failed')).toHaveLength(0);
  });
  it.each(['invalid', 'throw', 'ashby'])('maps import %s to unavailable without duplicate alert', async (mode) => {
    const h = fixture(); h.unlinked();
    if (mode === 'invalid') h.w.scriptRpc('r1_meet_public_import_person_application', ok({ status: 'invalid_request', field: 'email' }));
    if (mode === 'throw') h.w.scriptRpc('r1_meet_public_import_person_application', new Error(h.w.typed.name));
    if (mode === 'ashby') h.w.scriptAshby('application.info', h.app, new Error(h.w.typed.phone));
    expect(await h.run()).toEqual({ status: 'unavailable' });
    expect(h.w.logs.filter((l) => l.meta.error_category === 'r1_meet_public_import_failed')).toHaveLength(1);
  });
  it.each(['doNotContact', 'fraud', 'email', 'off', 'deadline'])('%s before import means no write', async (mode) => {
    const h = fixture(); h.unlinked();
    if (mode === 'doNotContact') h.person.doNotContact = true;
    if (mode === 'fraud') h.person.fraudStatus = 'Fraudulent';
    if (mode === 'email') h.person.primaryEmailAddress = null;
    if (mode === 'off' || mode === 'deadline') h.w.scriptAshby('application.info', () => {
      if (mode === 'off') h.off(); else h.w.advance(20001); return h.app;
    });
    expect((await h.run()).status).not.toBe('selected');
    expect(h.w.db.calls.some((c) => c.name === 'r1_meet_public_import_person_application')).toBe(false);
  });
  it('late Ashby failure leaves only its legitimate shell', async () => {
    const h = fixture(); h.unlinked(); h.w.scriptAshby('application.info', h.app, h.app, new Error(h.w.typed.email));
    expect(await h.run()).toEqual({ status: 'unavailable' });
    expect(h.w.db.tables.candidates).toHaveLength(2); expect(h.w.db.tables.r1_meet_bookings).toEqual([]);
    expect(h.w.googleFake.calls).toEqual([]); expect(h.w.db.tables.job_queue).toEqual([]);
  });
});

describe('facts and deadline boundary', () => {
  it('real PostgREST sends only bounded IDs and minimal columns in GET filters, with the request signal', async () => {
    const h = fixture(); const calls: { url: string; signal: AbortSignal | null | undefined }[] = [];
    const db = createClient('https://db.world.example.invalid', 'fake-' + 's'.repeat(24), { auth: { persistSession: false }, global: {
      fetch: async (input, init) => {
        const url = String(input); calls.push({ url, signal: init?.signal });
        const data = url.includes('/ashby_application_links?') ? [{ external_application_id: h.w.applicationId,
          external_candidate_id: h.w.personId, candidate_id: h.w.candidateId, job_mapping_id: h.w.mappingId, terminal_state: null }]
          : [{ id: h.w.mappingId, external_job_id: 'world-job', status: 'enabled', archived_at: null, label: null }];
        return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
    } });
    const bound = bindR1PublicDbDeadline(db as any, { monotonicNow: h.w.monotonicNow, deadlineAt: 20000 });
    try {
      const facts = createR1PublicMatchFactsStore(bound.db);
      const view = { applicationId: h.w.applicationId, candidateId: h.w.personId, status: 'Active', jobId: 'world-job', stageId: null };
      expect((await facts.facts([view], false))[0]?.mappingEnabled).toBe(true);
      // Links, the links' own mappings by id, then the live rows of every job in play (0151 rule 4).
      expect(calls).toHaveLength(3); expect(calls.every((c) => c.signal === bound.signal)).toBe(true);
      const urls = calls.map((c) => new URL(c.url));
      expect(urls[0]?.searchParams.get('select')).toBe('external_application_id,external_candidate_id,candidate_id,job_mapping_id,terminal_state');
      expect(urls[0]?.searchParams.get('external_application_id')).toBe(`in.(${h.w.applicationId})`);
      expect(urls[1]?.searchParams.get('id')).toBe(`in.(${h.w.mappingId})`);
      expect(urls[1]?.searchParams.get('select')).toBe('id,external_job_id,status,archived_at,label');
      expect(urls[2]?.searchParams.get('external_job_id')).toBe('in.(world-job)');
      expect(urls[2]?.searchParams.get('archived_at')).toBe('is.null');
      for (const marker of Object.values(h.w.typed)) expect(JSON.stringify(calls)).not.toContain(marker);
      // More than 200 views (0153; was 25) never reaches the database.
      await expect(facts.facts(Array.from({ length: 201 }, () => ({ ...view, applicationId: fixtureId() })), false)).rejects.toThrow('r1_public_facts_ambiguous');
      expect(calls).toHaveLength(3);
    } finally { bound.dispose(); }
  });
  it('uses minimal ID filters and the linked mapping, preserving null candidate and terminal', async () => {
    const h = fixture(); const link = h.w.db.tables.ashby_application_links[0]!;
    link.candidate_id = null; link.terminal_state = 'archived';
    const facts = await createR1PublicMatchFactsStore(h.deps.db).facts([{ applicationId: h.w.applicationId, candidateId: h.w.personId,
      status: 'Active', jobId: 'another-job', stageId: null }], false);
    expect(facts).toEqual([{ applicationId: h.w.applicationId, status: 'Active', jobId: 'another-job', stageId: null,
      stageMilestone: null, mappingEnabled: true, link: { candidateId: null, terminal: true }, title: null }]);
  });
  it.each(['duplicate link', 'duplicate mapping', 'duplicate stage'])('%s never picks', async (mode) => {
    const h = fixture(); h.local();
    if (mode === 'duplicate link') h.w.db.tables.ashby_application_links.push({ ...h.w.db.tables.ashby_application_links[0] });
    if (mode === 'duplicate mapping') h.w.db.tables.ashby_job_mappings.push({ ...h.w.db.tables.ashby_job_mappings[0] });
    if (mode === 'duplicate stage') { h.deps.requireR1Stage = true; h.app.currentInterviewStage = { id: 'stage-1' };
      h.w.stages.push({ stage_id: 'stage-1', milestone: 'r1' }, { stage_id: 'stage-1', milestone: 'r1' }); }
    expect(['not_found', 'unavailable']).toContain((await h.run()).status);
  });
  it('awaits an abort-ignoring read and starts no later step after it settles', async () => {
    const h = fixture(); h.w.scriptRpc('r1_meet_public_local_rows', async () => { h.w.advance(20001); return ok({ status: 'ok', rows: [] }); });
    expect(await h.run()).toEqual({ status: 'unavailable' }); expect(h.w.ashbyCalls).toEqual([]);
  });
  it('attaches one AbortSignal to supported builders without a detached race', async () => {
    let clock = 0; let signal: AbortSignal | undefined; let settled = false;
    const query = { abortSignal(s: AbortSignal) { signal = s; return this; }, then(resolve: (v: unknown) => void) {
      clock = 20001; settled = true; resolve({ data: [], error: null }); } };
    const bound = bindR1PublicDbDeadline({ from: () => query } as any, { monotonicNow: () => clock, deadlineAt: 20000 });
    try { await expect(bound.db.from('candidates')).rejects.toThrow('r1_meet_db_error');
      expect(signal).toBeInstanceOf(AbortSignal); expect(settled).toBe(true); } finally { bound.dispose(); }
  });
  it('awaits a started mutation when its gate closes before Promise assimilation', async () => {
    let active = true, settled = false; let finish!: () => void;
    const started = new Promise<{ data: unknown; error: null }>((resolve) => { finish = () => { settled = true; resolve({ data: {}, error: null }); }; });
    const bound = bindR1PublicDbDeadline({ rpc: () => { active = false; return started; } } as any,
      { monotonicNow: () => 0, deadlineAt: 20000, active: () => active });
    try {
      const query = bound.db.rpc('mutation');
      let returned = false;
      const result = Promise.resolve(query).catch(() => { returned = true; });
      await Promise.resolve(); await Promise.resolve(); expect(returned).toBe(false);
      finish(); await result; expect(settled).toBe(true); expect(returned).toBe(true);
    } finally { bound.dispose(); }
  });
});

// Production 2026-12-01: one Ashby job held an archived paused mapping (August) beside the live
// enabled one (0109's partial unique index allows any number of archived rows per job). The by-job
// read of an UNLINKED application must see only the live row: archived rows never make it ambiguous.
// An archived row is always paused in production (0109 chk_ashby_job_mappings_archived_not_enabled);
// the `enabled` archived rows below model drift, to prove an archived row is never picked either way.
describe('archived job mappings beside the live one', () => {
  const archivedAt = '2026-08-01T00:00:00.000Z';
  const archived = (h: ReturnType<typeof fixture>, status: string) => {
    const row = { id: fixtureId(), provider: 'ashby', external_job_id: 'world-job', status, archived_at: archivedAt };
    h.w.db.tables.ashby_job_mappings.unshift(row); // first, so a "first row wins" reader would pick it
    return row;
  };
  const live = (h: ReturnType<typeof fixture>) => h.w.db.tables.ashby_job_mappings.find((m) => m.id === h.w.mappingId)!;
  const view = (h: ReturnType<typeof fixture>) => ({ applicationId: h.w.applicationId, candidateId: h.w.personId,
    status: 'Active', jobId: 'world-job', stageId: null });
  const categories = (h: ReturnType<typeof fixture>) => h.w.logs.map((l) => l.meta.error_category);

  it.each(['paused', 'enabled'])('an archived %s row beside the live enabled row: unlinked application imports', async (status) => {
    const h = fixture(); h.unlinked(); archived(h, status);
    const facts = await createR1PublicMatchFactsStore(h.deps.db).facts([view(h)], false);
    expect(facts).toEqual([{ applicationId: h.w.applicationId, status: 'Active', jobId: 'world-job', stageId: null,
      stageMilestone: null, mappingEnabled: true, link: null, title: null }]);
    expect(decideR1PublicApplications(facts, { requireR1Stage: false })).toEqual({ kind: 'import', applicationId: h.w.applicationId });
    const answer = await h.run();
    expect(answer.status).toBe('selected');
    expect(categories(h)).not.toContain('r1_meet_public_ambiguous_match');
    // The import bound the link to the LIVE mapping, never the archived one.
    expect(h.w.db.tables.ashby_application_links).toHaveLength(1);
    expect(h.w.db.tables.ashby_application_links[0]).toMatchObject({ intake_type: 'r1_public_booking', job_mapping_id: h.w.mappingId });
  });

  it.each([1, 2])('only archived rows (%i) for the job: not mapped, never ambiguous', async (count) => {
    const h = fixture(); h.unlinked(); Object.assign(live(h), { status: 'paused', archived_at: archivedAt });
    for (let i = 1; i < count; i++) archived(h, 'paused');
    const facts = await createR1PublicMatchFactsStore(h.deps.db).facts([view(h)], false);
    expect(facts[0]).toMatchObject({ mappingEnabled: false, link: null });
    expect(decideR1PublicApplications(facts, { requireR1Stage: false })).toEqual({ kind: 'not_found', reason: 'unmapped_job' });
    expect(await h.run()).toEqual({ status: 'not_found' });
    expect(categories(h)).toContain('r1_meet_public_unmapped_job');
    expect(categories(h)).not.toContain('r1_meet_public_ambiguous_match');
    expect(h.w.db.calls.some((c) => c.name === 'r1_meet_public_import_person_application')).toBe(false);
  });

  it.each(['paused', 'enabled'])('an archived %s row beside a live PAUSED row: not enabled, never ambiguous', async (status) => {
    const h = fixture(); h.unlinked(); live(h).status = 'paused'; archived(h, status);
    const facts = await createR1PublicMatchFactsStore(h.deps.db).facts([view(h)], false);
    expect(facts[0]).toMatchObject({ mappingEnabled: false, link: null });
    expect(decideR1PublicApplications(facts, { requireR1Stage: false })).toEqual({ kind: 'not_found', reason: 'unmapped_job' });
    expect(await h.run()).toEqual({ status: 'not_found' });
    expect(categories(h)).toContain('r1_meet_public_unmapped_job');
    expect(categories(h)).not.toContain('r1_meet_public_ambiguous_match');
  });

  it('two LIVE rows for one job (impossible under 0109) stay ambiguous', async () => {
    const h = fixture(); h.unlinked();
    h.w.db.tables.ashby_job_mappings.push({ id: fixtureId(), provider: 'ashby', external_job_id: 'world-job', status: 'enabled', archived_at: null });
    await expect(createR1PublicMatchFactsStore(h.deps.db).facts([view(h)], false)).rejects.toThrow('r1_public_facts_ambiguous');
  });

  // 0151 rule 4: a link keeps the mapping it was imported under (0109 never re-points it); when that
  // mapping was archived and the job was mapped again, the job's live enabled row counts.
  it('a linked application whose own mapping was archived: mapped by the job\'s live enabled row, and booked', async () => {
    const h = fixture(); const old = archived(h, 'paused');
    h.w.db.tables.ashby_application_links[0]!.job_mapping_id = old.id;
    const facts = await createR1PublicMatchFactsStore(h.deps.db).facts([view(h)], false);
    expect(facts[0]).toMatchObject({ mappingEnabled: true, link: { candidateId: h.w.candidateId, terminal: false } });
    expect(await h.run()).toEqual(selected(h));
  });
  it('a linked application whose own mapping was archived and whose job is live but PAUSED: not mapped', async () => {
    const h = fixture(); const old = archived(h, 'paused'); live(h).status = 'paused';
    h.w.db.tables.ashby_application_links[0]!.job_mapping_id = old.id;
    const facts = await createR1PublicMatchFactsStore(h.deps.db).facts([view(h)], false);
    expect(facts[0]).toMatchObject({ mappingEnabled: false });
    expect(await h.run()).toEqual({ status: 'not_found' });
  });
  it('an Ashby merge: the link names the merged-away Ashby id, application.info names the survivor: booked', async () => {
    const h = fixture(); h.w.db.tables.ashby_application_links[0]!.external_candidate_id = fixtureId();
    expect(await h.run()).toEqual(selected(h));
  });

  it('real PostgREST: the by-job read asks for live rows only, and an archived row in the answer fails closed', async () => {
    const h = fixture(); const urls: URL[] = []; let mappings: unknown[] = [];
    const db = createClient('https://db.world.example.invalid', 'fake-' + 's'.repeat(24), { auth: { persistSession: false }, global: {
      fetch: async (input) => {
        const url = new URL(String(input)); urls.push(url);
        const data = url.pathname.endsWith('/ashby_application_links') ? [] : mappings;
        return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
    } });
    const bound = bindR1PublicDbDeadline(db as any, { monotonicNow: h.w.monotonicNow, deadlineAt: 20000 });
    try {
      const facts = createR1PublicMatchFactsStore(bound.db);
      mappings = [{ id: h.w.mappingId, external_job_id: 'world-job', status: 'enabled', archived_at: null, label: null }];
      expect((await facts.facts([view(h)], false))[0]?.mappingEnabled).toBe(true);
      expect(urls).toHaveLength(2);
      expect(urls[1]?.searchParams.get('external_job_id')).toBe('in.(world-job)');
      expect(urls[1]?.searchParams.get('archived_at')).toBe('is.null');
      mappings = [{ id: fixtureId(), external_job_id: 'world-job', status: 'paused', archived_at: archivedAt, label: null }];
      await expect(facts.facts([view(h)], false)).rejects.toThrow('r1_meet_db_error');
    } finally { bound.dispose(); }
  });
});

// ── 0153: the duplicate bounds end to end ─────────────────────────────────────────────────────────
describe('duplicate bounds (0153): one person with dozens of Ashby records still books', () => {
  /** Wraps the world's Ashby client: counts the reads in flight and makes each one really async. */
  function tracked(h: ReturnType<typeof fixture>) {
    let inFlight = 0, peak = 0;
    const started: string[] = [];
    const wrap = (name: 'applicationInfo' | 'candidateInfo' | 'candidateSearch') => async (...args: unknown[]) => {
      inFlight++; peak = Math.max(peak, inFlight); started.push(name);
      try {
        await new Promise((resolve) => setImmediate(resolve));
        return await (h.w.ashby[name] as (...a: unknown[]) => Promise<unknown>)(...args);
      } finally { inFlight--; }
    };
    const deps = { ...h.deps, ashby: { applicationInfo: wrap('applicationInfo'), candidateInfo: wrap('candidateInfo'),
      candidateSearch: wrap('candidateSearch') } as unknown as typeof h.deps.ashby };
    return { deps, peak: () => peak, started, run: (option: string | null = null) =>
      matchR1PublicBooking(deps, { email: h.w.typed.email, phone: h.w.typed.phone, option }) };
  }
  /**
   * `count` Ashby records of the typed email: the world's own (its Active application on the live
   * mapped job) and count-1 duplicates, each with an Archived application on that job and every
   * second one also an Active application on a job with no mapping. Returns the duplicate ids.
   */
  function duplicates(h: ReturnType<typeof fixture>, count: number) {
    const ids: string[] = [];
    for (let i = 1; i < count; i++) {
      const id = fixtureId(), archived = fixtureId(), applicationIds = [archived];
      h.w.applications.set(archived, { id: archived, status: 'Archived', candidate: { id }, job: { id: 'world-job' } });
      if (i % 2 === 0) {
        const other = fixtureId(); applicationIds.push(other);
        h.w.applications.set(other, { id: other, status: 'Active', candidate: { id }, job: { id: 'unmapped-job' } });
      }
      h.w.people.set(id, { ...h.person, id, applicationIds, emailAddresses: [...h.person.emailAddresses] });
      ids.push(id);
    }
    return ids;
  }
  const applicationsOf = (count: number) => 1 + (count - 1) + Math.floor((count - 1) / 2);

  it('60 exact duplicate records, one Active application on the live mapped job: BOOKS, at most 8 reads at a time', async () => {
    const h = fixture(); const ids = duplicates(h, 60); const t = tracked(h);
    const answer = await t.run();
    expect(answer).toMatchObject({ status: 'selected', candidateId: h.w.candidateId, applicationId: h.w.applicationId });
    const pooled = (answer as unknown as { ashbyCandidateIds: string[] }).ashbyCandidateIds;
    expect(pooled).toHaveLength(60);
    expect([...pooled].sort()).toEqual([h.w.personId, ...ids].sort());
    // One search, every application of the person read once, then the fresh pair; no candidate.info
    // for the pool (the search page carried every record).
    const operations = h.w.ashbyCalls.map((c) => c.operation);
    expect(operations.filter((o) => o === 'candidate.search')).toHaveLength(1);
    expect(operations.filter((o) => o === 'application.info')).toHaveLength(applicationsOf(60) + 1);
    expect(operations.filter((o) => o === 'candidate.info')).toHaveLength(1);
    expect(t.peak()).toBeGreaterThan(1);
    expect(t.peak()).toBeLessThanOrEqual(8);
    expect(h.w.logs.map((l) => l.meta)).toContainEqual({ error_category: 'r1_meet_public_pool', error_type: `records_60_applications_${applicationsOf(60)}` });
    expect(h.w.logs.filter((l) => l.meta.error_category === 'r1_meet_public_match_limit')).toEqual([]);
    expect(JSON.stringify(h.w.logs)).not.toContain(h.w.typed.email);
    for (const id of [h.w.personId, ...ids]) expect(JSON.stringify(h.w.logs)).not.toContain(id);
  });
  it('21 records (the production 503 of 2026-12-02 was limit 20): books', async () => {
    const h = fixture(); duplicates(h, 21);
    expect(await h.run()).toMatchObject({ status: 'selected', applicationId: h.w.applicationId });
    expect(h.w.ashbyCalls.find((c) => c.operation === 'candidate.search')?.body).toEqual({ email: h.w.typed.email, limit: 100 });
  });
  it('100 records (a full search page, nothing more behind it): books', async () => {
    const h = fixture(); duplicates(h, 100);
    const answer = await h.run();
    expect(answer).toMatchObject({ status: 'selected', applicationId: h.w.applicationId });
    expect((answer as unknown as { ashbyCandidateIds: string[] }).ashbyCandidateIds).toHaveLength(100);
  });
  it('100 records and moreDataAvailable: 503 search_limit, no application read', async () => {
    const h = fixture(); duplicates(h, 100); h.w.setSearchMoreData(true);
    expect(await h.run()).toEqual({ status: 'unavailable' });
    expect(h.w.logs.map((l) => l.meta)).toContainEqual({ error_category: 'r1_meet_public_match_limit', error_type: 'search_limit' });
    expect(h.w.ashbyCalls.filter((c) => c.operation === 'application.info')).toEqual([]);
  });
  it('two eligible applications among 60 records: the candidate chooses (options_2)', async () => {
    const h = fixture(); const ids = duplicates(h, 60); const second = fixtureId(); const owner = ids[33]!;
    h.w.applications.set(second, { id: second, status: 'Active', candidate: { id: owner }, job: { id: 'world-job', title: 'Inside Sales' } });
    (h.w.people.get(owner) as Record<string, any>).applicationIds.push(second);
    const first = await h.run();
    expect(first.status).toBe('choose');
    const options = (first as unknown as { options: { option: string; title: string }[] }).options;
    expect(options).toHaveLength(2);
    expect(h.w.logs.map((l) => l.meta)).toContainEqual({ error_category: 'r1_meet_public_choice_offered', error_type: 'options_2' });
    // Picking the duplicate's application imports it under the whole pool of 60 ids.
    const chosen = await h.run(h.w.typed.email, h.w.typed.phone, options.find((o) => o.title === 'Inside Sales')!.option);
    expect(chosen).toMatchObject({ status: 'selected', applicationId: second });
    const imports = h.w.db.calls.filter((c) => c.name === 'r1_meet_public_import_person_application');
    expect(imports).toHaveLength(1);
    expect((imports[0]!.args as { p_ashby_candidate_ids: string[] }).p_ashby_candidate_ids).toHaveLength(60);
  });
  it('twelve eligible applications: the first ten by id are offered (the choice step is unchanged)', async () => {
    const h = fixture(); const ids = duplicates(h, 12);
    for (const id of ids) {
      const app = fixtureId();
      h.w.applications.set(app, { id: app, status: 'Active', candidate: { id }, job: { id: 'world-job' } });
      (h.w.people.get(id) as Record<string, any>).applicationIds.push(app);
    }
    const answer = await h.run();
    expect(answer.status).toBe('choose');
    expect((answer as unknown as { options: unknown[] }).options).toHaveLength(10);
    expect(h.w.logs.map((l) => l.meta)).toContainEqual({ error_category: 'r1_meet_public_choice_offered', error_type: 'options_10' });
  });
  it.each(['doNotContact', 'fraud'] as const)('a %s flag on ONE record anywhere in a 60-record pool still refuses', async (flag) => {
    const h = fixture(); const ids = duplicates(h, 60); const flagged = h.w.people.get(ids[41]!) as Record<string, any>;
    if (flag === 'doNotContact') flagged.doNotContact = true; else flagged.fraudStatus = 'Fraudulent';
    expect(await h.run()).toEqual({ status: 'not_found' });
    const code = flag === 'doNotContact' ? 'do_not_contact' : 'fraud_flag';
    expect(h.w.logs.filter((l) => l.meta.error_type === code)).toHaveLength(1);
    expect(h.w.ashbyCalls.filter((c) => c.operation === 'application.info')).toEqual([]);
  });
  it('201 applications over the pool: 503 pool_applications_limit before any application read', async () => {
    const h = fixture(); duplicates(h, 60);
    // The world's own record carries the rest: 201 over the pool, each record under its own 200.
    h.person.applicationIds = [h.w.applicationId, ...Array.from({ length: 201 - applicationsOf(60) }, () => fixtureId())];
    expect(await h.run()).toEqual({ status: 'unavailable' });
    expect(h.w.logs.map((l) => l.meta)).toContainEqual({ error_category: 'r1_meet_public_match_limit', error_type: 'pool_applications_limit' });
    expect(h.w.ashbyCalls.filter((c) => c.operation === 'application.info')).toEqual([]);
  });
  it('the request deadline passing during the application reads: 503, no read starts after it, nothing hangs', async () => {
    const h = fixture(); duplicates(h, 60); const t = tracked(h);
    let reads = 0;
    h.w.scriptAshby('application.info', (body: Record<string, unknown>) => {
      reads++; h.w.advance(20001); return h.w.applications.get(String(body.applicationId));
    });
    expect(await t.run()).toEqual({ status: 'unavailable' });
    expect(reads).toBe(1);
    // Only the reads already started (at most 8) ran; none started once the deadline had passed.
    const appReads = t.started.filter((n) => n === 'applicationInfo').length;
    expect(appReads).toBeGreaterThanOrEqual(1);
    expect(appReads).toBeLessThanOrEqual(8);
    expect(h.w.ashbyCalls.filter((c) => c.operation === 'application.info').length).toBeLessThanOrEqual(8);
    expect(h.w.db.calls.some((c) => c.name === 'r1_meet_public_import_person_application')).toBe(false);
  });
  it('one application read failing among 90: 503 (Ashby unavailable), the rest are not started', async () => {
    const h = fixture(); duplicates(h, 60); const t = tracked(h);
    h.w.scriptAshby('application.info', new Error('world-ashby-down'));
    expect(await t.run()).toEqual({ status: 'unavailable' });
    expect(h.w.logs.map((l) => l.meta)).toContainEqual({ error_category: 'r1_meet_public_ashby_unavailable' });
    expect(t.started.filter((n) => n === 'applicationInfo').length).toBeLessThan(applicationsOf(60));
  });
  it('pooled ids known only locally are read with candidate.info, at most 8 at a time', async () => {
    const h = fixture(); const t = tracked(h);
    // 30 local email rows, each on its own Ashby record that the search no longer lists.
    h.w.db.tables.candidates[0]!.email = h.w.typed.email;
    for (let i = 0; i < 30; i++) {
      const candidate = fixtureId(), app = fixtureId(), id = fixtureId();
      h.w.db.seedCandidate({ id: candidate, email: h.w.typed.email, phone_e164: null, decision_use_blocked_at: null });
      Object.assign(h.w.db.linkApplication(app, candidate), { id: fixtureId(), external_candidate_id: id, job_mapping_id: h.w.mappingId });
      h.w.applications.set(app, { id: app, status: 'Archived', candidate: { id }, job: { id: 'world-job' } });
      h.w.people.set(id, { ...h.person, id, applicationIds: [app], primaryEmailAddress: { value: 'moved@example.invalid' }, emailAddresses: [] });
    }
    const answer = await t.run();
    expect(answer).toMatchObject({ status: 'selected', applicationId: h.w.applicationId });
    expect((answer as unknown as { ashbyCandidateIds: string[] }).ashbyCandidateIds).toHaveLength(31);
    expect(h.w.ashbyCalls.filter((c) => c.operation === 'candidate.info').length).toBe(30 + 1);
    expect(t.peak()).toBeLessThanOrEqual(8);
  });
});

describe('batched id filters (0153): 200 ids never ride in one GET URL', () => {
  it('120 views are read in batches of ID_BATCH_SIZE (100), every URL short, the rows joined', async () => {
    const h = fixture(); const calls: string[] = [];
    const views = Array.from({ length: 120 }, () => ({ applicationId: fixtureId(), candidateId: h.w.personId, status: 'Archived',
      jobId: 'world-job', stageId: null }));
    const db = createClient('https://db.world.example.invalid', 'fake-' + 's'.repeat(24), { auth: { persistSession: false }, global: {
      fetch: async (input) => {
        const url = String(input); calls.push(url);
        const data = url.includes('/ashby_application_links?') ? [] : [{ id: h.w.mappingId, external_job_id: 'world-job', status: 'enabled', archived_at: null, label: null }];
        return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
    } });
    const bound = bindR1PublicDbDeadline(db as any, { monotonicNow: h.w.monotonicNow, deadlineAt: 20000 });
    try {
      const facts = await createR1PublicMatchFactsStore(bound.db).facts(views, false);
      expect(facts).toHaveLength(120);
      expect(facts.every((f) => f.mappingEnabled && f.link === null)).toBe(true);
      const links = calls.filter((u) => u.includes('/ashby_application_links?'));
      expect(links.map((u) => new URL(u).searchParams.get('external_application_id')!.slice(4, -1).split(',').length)).toEqual([100, 20]);
      expect(links.flatMap((u) => new URL(u).searchParams.get('external_application_id')!.slice(4, -1).split(',')))
        .toEqual(views.map((v) => v.applicationId));
      expect(calls).toHaveLength(3);
      for (const url of calls) expect(url.length).toBeLessThan(6000);
    } finally { bound.dispose(); }
  });
});

// ── 0154: the person-wide gate runs before any role is offered ──────────────────────────────────
describe('person first (0154): the person-wide gate runs before any application is read', () => {
  /** Another local candidate of the SAME Ashby person (a second application imported apart). */
  function otherCandidate(h: ReturnType<typeof fixture>) {
    const other = fixtureId(), otherApp = fixtureId();
    h.w.db.seedCandidate({ id: other, email: 'other-row@example.invalid', phone_e164: null, decision_use_blocked_at: null });
    Object.assign(h.w.db.linkApplication(otherApp, other), { id: fixtureId(), external_candidate_id: h.w.personId, job_mapping_id: h.w.mappingId });
    return other;
  }
  /** A second eligible application of the person: without the gate the page offers a choice. */
  function secondEligible(h: ReturnType<typeof fixture>) {
    const id = fixtureId();
    h.person.applicationIds.push(id);
    h.w.applications.set(id, { ...h.app, id, job: { id: 'world-job', title: 'Inside Sales' } });
    return id;
  }
  const gateCalls = (h: ReturnType<typeof fixture>) => h.w.db.calls.filter((c) => c.name === 'r1_meet_public_person_state');

  it('the owner\'s case: a done R1 on another candidate and two eligible applications: not_found, no choice, no application read', async () => {
    const h = fixture(); secondEligible(h);
    const other = otherCandidate(h);
    h.w.db.tables.interview_rounds.push({ id: fixtureId(), candidate_id: other, kind: 'sales_r1', status: 'completed', attempts_counted: 2,
      channel: 'browser', expires_at: '2026-10-31T00:00:00.000Z' });
    expect(await h.run()).toEqual({ status: 'not_found' });
    expect(h.w.ashbyCalls.filter((c) => c.operation === 'application.info')).toEqual([]);
    expect(h.w.logs.map((l) => l.meta)).toContainEqual({ error_category: 'r1_meet_public_refused', error_type: 'person_r1_completed' });
    expect(h.w.logs.some((l) => l.meta.error_category === 'r1_meet_public_choice_offered')).toBe(false);
    expect(gateCalls(h).map((c) => c.args)).toEqual([{ p_ashby_candidate_ids: [h.w.personId], p_now: new Date(h.w.now()).toISOString() }]);
    expect(h.w.db.calls.some((c) => c.name === 'r1_meet_public_import_person_application')).toBe(false);
    expect(JSON.stringify(h.w.logs)).not.toContain(h.w.typed.email);
  });
  it('a live booking on another candidate of the person: already_booked (book.ts answers 409), no application read', async () => {
    const h = fixture(); secondEligible(h);
    const other = otherCandidate(h);
    h.w.db.tables.r1_meet_bookings.push({ id: fixtureId(), candidate_id: other, status: 'pending', round_id: null });
    expect(await h.run()).toEqual({ status: 'already_booked' });
    expect(h.w.ashbyCalls.filter((c) => c.operation === 'application.info')).toEqual([]);
    expect(h.w.logs.map((l) => l.meta)).toContainEqual({ error_category: 'r1_meet_public_refused', error_type: 'person_already_booked' });
  });
  it.each([['dsar_hold'], ['candidate_ineligible']] as const)('%s from the gate: not_found before any application read', async (code) => {
    const h = fixture(); secondEligible(h);
    h.w.scriptRpc('r1_meet_public_person_state', { data: { status: 'refused', code }, error: null });
    expect(await h.run()).toEqual({ status: 'not_found' });
    expect(h.w.ashbyCalls.filter((c) => c.operation === 'application.info')).toEqual([]);
    expect(h.w.logs.map((l) => l.meta)).toContainEqual({ error_category: 'r1_meet_public_refused', error_type: `person_${code}` });
  });
  it('a clean person is unchanged: the gate answers eligible, then the applications are read and the choice is offered', async () => {
    const h = fixture(); secondEligible(h);
    expect((await h.run()).status).toBe('choose');
    expect(gateCalls(h)).toHaveLength(1);
    const gate = h.w.timeline.indexOf('db:public_person_state');
    const firstRead = h.w.timeline.indexOf('ashby:application.info');
    expect(gate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(firstRead);
  });
  it('a clean single application still books', async () => {
    const h = fixture();
    expect(await h.run()).toEqual(selected(h));
    expect(gateCalls(h)).toHaveLength(1);
  });
  it('HR\'s re-linkable retake round (a live Meet round with a counted attempt and one left) is not refused by the gate', async () => {
    const h = fixture();
    h.w.db.tables.interview_rounds.push({ id: fixtureId(), candidate_id: h.w.candidateId, kind: 'sales_r1', status: 'invited', channel: 'meet',
      attempts_counted: 1, attempts_allowed: 2, starts_used: 1, expires_at: new Date(h.w.now() + 5 * 86400000).toISOString() });
    await h.run();
    expect(h.w.logs.some((l) => String(l.meta.error_type).startsWith('person_'))).toBe(false);
    expect(h.w.ashbyCalls.some((c) => c.operation === 'application.info')).toBe(true);
  });
  it('a 60-record pool: the gate gets every record\'s id', async () => {
    const h = fixture();
    for (let i = 1; i < 60; i++) {
      const id = fixtureId();
      h.w.people.set(id, { ...h.person, id, applicationIds: [], emailAddresses: [...h.person.emailAddresses] });
    }
    expect(await h.run()).toMatchObject({ status: 'selected', applicationId: h.w.applicationId });
    expect((gateCalls(h)[0]!.args as { p_ashby_candidate_ids: string[] }).p_ashby_candidate_ids).toHaveLength(60);
  });
  it.each([
    ['a database error', new Error('world-db-down'), null],
    ['an invalid_request', { data: { status: 'invalid_request', field: 'ashby_candidate_ids' }, error: null }, 'person_state_invalid'],
    ['drift', { data: { status: 'refused', code: 'application_unknown' }, error: null }, null],
  ] as const)('%s from the gate fails closed: unavailable, no application read', async (_label, answer, alert) => {
    const h = fixture(); secondEligible(h);
    h.w.scriptRpc('r1_meet_public_person_state', answer);
    expect(await h.run()).toEqual({ status: 'unavailable' });
    expect(h.w.ashbyCalls.filter((c) => c.operation === 'application.info')).toEqual([]);
    if (alert) expect(h.w.logs.map((l) => l.meta)).toContainEqual({ error_category: 'r1_meet_public_setup_error', error_type: alert });
  });
});
