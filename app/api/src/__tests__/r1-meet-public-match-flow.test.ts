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
    check: bound.check, active: () => active, requireR1Stage: false, log: w.log };
  const run = (email: string | null = w.typed.email, phone: string | null = w.typed.phone) => matchR1PublicBooking(deps, { email, phone });
  const person = w.people.get(w.personId) as Record<string, any>;
  const app = w.applications.get(w.applicationId) as Record<string, any>;
  const local = () => { w.db.tables.candidates[0]!.phone_e164 = w.typed.phone; };
  const unlinked = () => { w.db.tables.ashby_application_links.length = 0; };
  return { w, deps, run, person, app, local, unlinked, off: () => { active = false; } };
}
const selected = (h: ReturnType<typeof fixture>) => ({ status: 'selected', candidateId: h.w.candidateId, applicationId: h.w.applicationId });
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
  it('uses local on-file fallback independently of a new typed email', async () => {
    const h = fixture(); h.local(); delete h.person.primaryEmailAddress; h.person.emailAddresses = [];
    expect(await h.run()).toEqual(selected(h));
    expect(h.w.ashbyCalls.find((c) => c.operation === 'candidate.search')?.body).toEqual({ email: h.w.typed.email, limit: 20 });
    expect(h.w.db.tables.candidates[0]!.email).toBe(h.w.onFile.email);
  });
  it('confirms phone-only typed email and refuses another person', async () => {
    const h = fixture(); h.local();
    h.w.scriptAshby('candidate.search', [{ ...h.person, id: fixtureId() }]);
    expect(await h.run()).toEqual({ status: 'not_found' });
    expect(h.w.logs.map((l) => l.meta.error_category)).toContain('r1_meet_public_ambiguous_match');
    expect(h.w.ashbyCalls.map((c) => c.operation)).toEqual(['candidate.info', 'candidate.search']);
  });
  it('widens local scope to linked and unlinked eligible applications and refuses ambiguity', async () => {
    const h = fixture(); h.local(); const id = fixtureId();
    h.person.applicationIds.push(id); h.w.applications.set(id, { ...h.app, id });
    expect(await h.run()).toEqual({ status: 'not_found' });
    expect(h.w.ashbyCalls.filter((c) => c.operation === 'application.info')).toHaveLength(2);
    expect(h.w.db.calls.some((c) => c.name === 'r1_meet_public_import_application')).toBe(false);
  });
  it.each(['changed list', 'fresh inactive', 'fresh owner', 'fresh person', 'fresh flags', 'fresh missing email'])('fails closed on %s', async (mode) => {
    const h = fixture(); h.local();
    if (mode === 'changed list') h.w.scriptAshby('candidate.info', h.person, { ...h.person, applicationIds: [h.w.applicationId, fixtureId()] });
    if (mode === 'fresh inactive') h.w.scriptAshby('application.info', h.app, { ...h.app, status: 'Archived' });
    if (mode === 'fresh owner') h.w.scriptAshby('application.info', h.app, { ...h.app, candidate: { id: fixtureId() } });
    if (mode === 'fresh person') h.w.scriptAshby('candidate.info', h.person, { ...h.person, id: fixtureId() });
    if (mode === 'fresh flags') h.w.scriptAshby('candidate.info', h.person, { ...h.person, doNotContact: true });
    if (mode === 'fresh missing email') { h.w.db.tables.candidates[0]!.email = null;
      h.w.scriptAshby('candidate.info', h.person, { ...h.person, primaryEmailAddress: null }); }
    const answer = await h.run(); expect(answer.status).toBe(['fresh owner', 'fresh person'].includes(mode) ? 'unavailable' : 'not_found');
    expect(h.w.googleFake.calls).toEqual([]);
  });
});

describe('uniform match refusal and vendor drift', () => {
  it.each(['no match', 'local conflict', 'local ambiguous', 'local overflow', 'person overflow', 'search overflow', 'unmapped',
    'terminal', 'unbound', 'hold', 'block', 'inactive', 'stage', 'doNotContact', 'fraud', 'no email'] as const)('%s never picks or imports', async (mode) => {
    const h = fixture(); h.local();
    if (mode === 'no match') { h.w.db.tables.candidates[0]!.phone_e164 = null; h.person.emailAddresses = []; delete h.person.primaryEmailAddress; }
    if (mode === 'local conflict') h.w.db.seedCandidate({ id: fixtureId(), email: h.w.typed.email, phone_e164: null, decision_use_blocked_at: null });
    if (mode === 'local ambiguous') { const other = fixtureId(); const l = h.w.db.linkApplication(other, h.w.candidateId);
      Object.assign(l, { job_mapping_id: h.w.mappingId, external_candidate_id: fixtureId() }); }
    if (mode === 'local overflow') for (let i = 0; i < 21; i++) h.w.db.seedCandidate({ id: fixtureId(), email: h.w.typed.email,
      phone_e164: h.w.typed.phone, decision_use_blocked_at: null });
    if (mode === 'person overflow') h.person.applicationIds = Array.from({ length: 11 }, (_, i) => i ? fixtureId() : h.w.applicationId);
    if (mode === 'search overflow') { h.w.db.tables.candidates[0]!.phone_e164 = null;
      h.w.scriptAshby('candidate.search', Array.from({ length: 21 }, () => ({ ...h.person, id: fixtureId() }))); }
    if (mode === 'unmapped') h.w.db.tables.ashby_job_mappings[0]!.status = 'disabled';
    if (mode === 'terminal') h.w.db.tables.ashby_application_links[0]!.terminal_state = 'archived';
    if (mode === 'unbound') { h.w.db.tables.ashby_application_links[0]!.candidate_id = null; h.w.db.tables.candidates[0]!.phone_e164 = null; }
    if (mode === 'hold') h.w.db.tables.data_subject_requests.push({ candidate_id: h.w.candidateId, request_type: 'restrict', request_status: 'fulfilled' });
    if (mode === 'block') h.w.db.tables.candidates[0]!.decision_use_blocked_at = new Date(h.w.now()).toISOString();
    if (mode === 'inactive') h.app.status = 'Hired';
    if (mode === 'stage') h.deps.requireR1Stage = true;
    if (mode === 'doNotContact') h.person.doNotContact = true;
    if (mode === 'fraud') h.person.fraudStatus = 'Unsure';
    if (mode === 'no email') { h.person.primaryEmailAddress = null; h.w.db.tables.candidates[0]!.email = null; }
    expect(await h.run()).toEqual({ status: 'not_found' });
    expect(h.w.db.calls.some((c) => c.name === 'r1_meet_public_import_application')).toBe(false);
  });
  it.each(['candidate.info', 'application.info', 'candidate.search'])('%s unavailable is closed', async (operation) => {
    const h = fixture(); h.w.scriptAshby(operation, new Error(h.w.typed.email));
    expect(await h.run()).toEqual({ status: 'unavailable' });
    expect(JSON.stringify(h.w.logs)).not.toContain(h.w.typed.email);
    expect(h.w.logs.some((l) => l.meta.error_category === 'r1_meet_public_ashby_unavailable')).toBe(true);
  });
  it('requires normalized email on search and never searches phone/name', async () => {
    const h = fixture(); expect(await h.run(null, null)).toEqual({ status: 'not_found' }); expect(h.w.ashbyCalls).toEqual([]);
  });
  it('search path respects conflicting phone person IDs even when no local link is eligible', async () => {
    const h = fixture(); h.local(); h.w.db.tables.ashby_application_links[0]!.terminal_state = 'archived';
    h.w.db.tables.ashby_application_links[0]!.external_candidate_id = fixtureId();
    expect(await h.run()).toEqual({ status: 'not_found' });
    expect(h.w.ashbyCalls.map((c) => c.operation)).toEqual(['candidate.search']);
  });
  it.each(['wrong application', 'missing application', 'missing person', 'bad search', 'unreadable person'])('malformed %s is unavailable', async (mode) => {
    const h = fixture();
    if (mode === 'wrong application') h.app.id = fixtureId();
    if (mode === 'missing application') delete h.app.id;
    if (mode === 'missing person') delete h.app.candidate;
    if (mode === 'bad search') h.w.scriptAshby('candidate.search', [null]);
    if (mode === 'unreadable person') { h.local(); h.person.applicationIds = null; }
    expect(await h.run()).toEqual({ status: 'unavailable' });
    expect(h.w.logs.some((l) => l.meta.error_category === 'r1_meet_public_ashby_unavailable')).toBe(true);
  });
  it('search person with more than ten applications is refused before any application read', async () => {
    const h = fixture(); h.person.applicationIds = Array.from({ length: 11 }, () => fixtureId());
    expect(await h.run()).toEqual({ status: 'not_found' });
    expect(h.w.ashbyCalls.map((c) => c.operation)).toEqual(['candidate.search']);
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
    h.w.scriptRpc('r1_meet_public_import_application', async (_a, next) => { h.w.db.tables.ashby_application_links.push(saved); return next(); });
    expect(await h.run()).toEqual(selected(h)); expect(h.w.db.tables.candidates).toHaveLength(1);
  });
  it.each(R1_PUBLIC_IMPORT_REFUSAL_CODES)('maps import RPC %s once', async (code) => {
    const h = fixture(); h.unlinked(); h.w.scriptRpc('r1_meet_public_import_application', ok({ status: 'refused', code }));
    expect(await h.run()).toEqual({ status: 'not_found' });
    expect(h.w.logs.filter((l) => l.meta.error_category === 'r1_meet_public_import_failed')).toHaveLength(0);
  });
  it.each(['invalid', 'throw', 'ashby'])('maps import %s to unavailable without duplicate alert', async (mode) => {
    const h = fixture(); h.unlinked();
    if (mode === 'invalid') h.w.scriptRpc('r1_meet_public_import_application', ok({ status: 'invalid_request', field: 'email' }));
    if (mode === 'throw') h.w.scriptRpc('r1_meet_public_import_application', new Error(h.w.typed.name));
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
    expect(h.w.db.calls.some((c) => c.name === 'r1_meet_public_import_application')).toBe(false);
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
          : [{ id: h.w.mappingId, external_job_id: 'world-job', status: 'enabled', archived_at: null }];
        return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
    } });
    const bound = bindR1PublicDbDeadline(db as any, { monotonicNow: h.w.monotonicNow, deadlineAt: 20000 });
    try {
      const facts = createR1PublicMatchFactsStore(bound.db);
      const view = { applicationId: h.w.applicationId, candidateId: h.w.personId, status: 'Active', jobId: 'world-job', stageId: null };
      expect((await facts.facts([view], false))[0]?.mappingEnabled).toBe(true);
      expect(calls).toHaveLength(2); expect(calls.every((c) => c.signal === bound.signal)).toBe(true);
      const urls = calls.map((c) => new URL(c.url));
      expect(urls[0]?.searchParams.get('select')).toBe('external_application_id,external_candidate_id,candidate_id,job_mapping_id,terminal_state');
      expect(urls[0]?.searchParams.get('external_application_id')).toBe(`in.(${h.w.applicationId})`);
      expect(urls[1]?.searchParams.get('id')).toBe(`in.(${h.w.mappingId})`);
      expect(urls[1]?.searchParams.get('select')).toBe('id,external_job_id,status,archived_at');
      for (const marker of Object.values(h.w.typed)) expect(JSON.stringify(calls)).not.toContain(marker);
      await expect(facts.facts(Array.from({ length: 11 }, () => ({ ...view, applicationId: fixtureId() })), false)).rejects.toThrow('r1_public_facts_ambiguous');
      expect(calls).toHaveLength(2);
    } finally { bound.dispose(); }
  });
  it('uses minimal ID filters and the linked mapping, preserving null candidate and terminal', async () => {
    const h = fixture(); const link = h.w.db.tables.ashby_application_links[0]!;
    link.candidate_id = null; link.terminal_state = 'archived';
    const facts = await createR1PublicMatchFactsStore(h.deps.db).facts([{ applicationId: h.w.applicationId, candidateId: h.w.personId,
      status: 'Active', jobId: 'another-job', stageId: null }], false);
    expect(facts).toEqual([{ applicationId: h.w.applicationId, status: 'Active', jobId: 'another-job', stageId: null,
      stageMilestone: null, mappingEnabled: true, link: { candidateId: null, terminal: true } }]);
  });
  it.each(['duplicate link', 'duplicate mapping', 'mismatched person', 'duplicate stage'])('%s never picks', async (mode) => {
    const h = fixture(); h.local();
    if (mode === 'duplicate link') h.w.db.tables.ashby_application_links.push({ ...h.w.db.tables.ashby_application_links[0] });
    if (mode === 'duplicate mapping') h.w.db.tables.ashby_job_mappings.push({ ...h.w.db.tables.ashby_job_mappings[0] });
    if (mode === 'mismatched person') h.w.db.tables.ashby_application_links[0]!.external_candidate_id = fixtureId();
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
      stageMilestone: null, mappingEnabled: true, link: null }]);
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
    expect(h.w.db.calls.some((c) => c.name === 'r1_meet_public_import_application')).toBe(false);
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

  it('a linked application keeps its own mapping: an archived link mapping is not enabled, the live job row is ignored', async () => {
    const h = fixture(); const old = archived(h, 'enabled');
    h.w.db.tables.ashby_application_links[0]!.job_mapping_id = old.id;
    const facts = await createR1PublicMatchFactsStore(h.deps.db).facts([view(h)], false);
    expect(facts[0]).toMatchObject({ mappingEnabled: false, link: { candidateId: h.w.candidateId, terminal: false } });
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
      mappings = [{ id: h.w.mappingId, external_job_id: 'world-job', status: 'enabled', archived_at: null }];
      expect((await facts.facts([view(h)], false))[0]?.mappingEnabled).toBe(true);
      expect(urls).toHaveLength(2);
      expect(urls[1]?.searchParams.get('external_job_id')).toBe('in.(world-job)');
      expect(urls[1]?.searchParams.get('archived_at')).toBe('is.null');
      mappings = [{ id: fixtureId(), external_job_id: 'world-job', status: 'paused', archived_at: archivedAt }];
      await expect(facts.facts([view(h)], false)).rejects.toThrow('r1_meet_db_error');
    } finally { bound.dispose(); }
  });
});
