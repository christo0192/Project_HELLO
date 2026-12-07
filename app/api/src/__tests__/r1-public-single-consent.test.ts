/**
 * The ONE consent checkbox of the public booking pages (owner 2026-12-07; migration 0163).
 *
 * What this suite proves:
 *  - the switch R1_MEET_PUBLIC_SINGLE_CONSENT: unset, blank or `on` is on; `off` is off; anything
 *    else is off plus one closed alert per notice answer, never the value;
 *  - the agreement: the owner's exact sentence and version, its id deterministic and changed by
 *    any word of the sentence, the version, any listed point, or the notice version or locale; no
 *    agreement over a missing label;
 *  - GET /api/r1/book/consent-template: on, the five-box answer plus `agreement {id, version,
 *    text}`; off or malformed, byte for byte the five-box answer;
 *  - POST /api/r1/book and POST /api/r1/book/manage/consent through the router: with the matching
 *    agreement_id the consent row is the five-box row plus proof.agreement (the exact sentence and
 *    points); with a stale id, 409 consent_stale and nothing written (no Google call on a booking);
 *    with no id, the row is exactly the five-box row; a matching id is accepted with the switch
 *    off (a page already showing one box still books);
 *  - the closed agreement shape the store sends is what 0163 accepts (checked by the fake DB).
 * Synthetic data only; the network tripwire stays at zero hits.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import { inspect } from 'node:util';

vi.mock('../lib/supabase.js', () => ({
  supabase: new Proxy({}, { get() { throw new Error('supabase touched'); } }),
  RESUME_BUCKET: 'resumes_v2',
}));

import { createR1BookBodyParser, createR1BookBoundary, createR1BookRouter, type R1BookRouterDeps } from '../routes/r1-book.js';
import {
  checkR1PublicAgreement,
  r1PublicAgreement,
  R1_PUBLIC_AGREEMENT_TEXT,
  R1_PUBLIC_AGREEMENT_VERSION,
} from '../lib/r1/meet/public/agreement.js';
import { r1PublicConsentTemplate } from '../lib/r1/meet/public/consent-template.js';
import { readR1PublicBody, r1PublicConsentSchema } from '../lib/r1/meet/public/schemas.js';
import {
  R1_MEET_PUBLIC_SINGLE_CONSENT_SWITCH_INVALID,
  r1MeetPublicSingleConsentSwitch,
} from '../lib/r1/meet/public/single-consent-config.js';
import { R1_CONSENT_ITEMS } from '../lib/r1/consent-items.js';
import { createR1MeetPublicBookingWorld } from './support/r1-meet-public-booking-world.js';
import { fixtureId } from './support/r1-meet-harness.js';

const cleanups: (() => void)[] = [];
afterEach(() => { cleanups.splice(0).forEach((f) => f()); });

const BOOK = '/api/r1/book';
const TEMPLATE = '/api/r1/book/consent-template';
const MANAGE_CONSENT = '/api/r1/book/manage/consent';
const FOUR = ['ai_interview', 'video_audio_recording', 'ai_evaluation', 'data_processing'];
const NOTICE = { version: '2026-10-16.1', locale: 'en-IN', required_consents: FOUR };

function world(env: Record<string, string | undefined> = {}) {
  const w = createR1MeetPublicBookingWorld();
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete w.source[name]; else w.source[name] = value;
  }
  const guard = w.installNetworkTripwire();
  cleanups.push(() => { guard.restore(); expect(guard.hits()).toBe(0); });
  const deps: R1BookRouterDeps = {
    db: w.client as never, config: () => w.publicConfig, now: w.now, monotonicNow: w.monotonicNow, sleep: w.sleep,
    log: w.log, source: w.source, ashby: () => w.ashby, google: w.google, recall: () => w.recall, enqueue: w.enqueue,
    randomUuid: () => fixtureId(),
  };
  const app: Express = express();
  app.use(createR1BookBoundary(deps));
  app.use(createR1BookBodyParser());
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/r1', createR1BookRouter(deps));
  /** The five-box proof the world's notice gives a consent captured at `at` (the 0143 nine fields). */
  const fiveBoxProof = (at: string, ua: string | null) => ({
    decision: 'granted', captured_at: at, template_version: w.template.version, locale: 'en-IN',
    ip_prefix: expect.any(String), user_agent: ua, source: 'r1_public_booking', channel: 'meet', india_location_confirmed: true,
  });
  return { w, app, fiveBoxProof };
}

const consentOf = (w: ReturnType<typeof createR1MeetPublicBookingWorld>, extra: Record<string, unknown> = {}) =>
  ({ template_version: w.template.version, consents: [...w.template.required_consents], in_india: true, ...extra });

describe('the switch R1_MEET_PUBLIC_SINGLE_CONSENT', () => {
  it.each([
    [undefined, true, false], ['', true, false], ['  ', true, false], ['on', true, false], [' ON ', true, false],
    ['off', false, false], ['OFF', false, false], ['true', false, true], ['1', false, true], ['yes', false, true],
  ])('%j reads on=%s invalid=%s', (value, on, invalid) => {
    const source: NodeJS.ProcessEnv = value === undefined ? {} : { R1_MEET_PUBLIC_SINGLE_CONSENT: value };
    expect(r1MeetPublicSingleConsentSwitch(source)).toEqual({ on, invalid });
  });

  it('never throws on a hostile source', () => {
    const hostile = new Proxy({}, { get() { throw new Error('boom'); } }) as NodeJS.ProcessEnv;
    expect(r1MeetPublicSingleConsentSwitch(hostile)).toEqual({ on: false, invalid: true });
  });
});

describe('the agreement', () => {
  it('carries the owner-approved sentence and version, word for word', () => {
    expect(R1_PUBLIC_AGREEMENT_TEXT).toBe(
      'I have read and understood the notice above, I agree to each of the points listed, and I confirm I am located in India.');
    expect(R1_PUBLIC_AGREEMENT_VERSION).toBe('2026-12-07.1');
  });

  it('lists the four candidate points with their existing labels, verbatim, in notice order', () => {
    const agreement = r1PublicAgreement(NOTICE)!;
    expect(agreement.form).toBe('single_checkbox');
    expect(agreement.items).toEqual(R1_CONSENT_ITEMS['en-IN']!.map((item) => ({ type: item.type, label: item.label })));
    expect(agreement.id).toMatch(/^[a-f0-9]{64}$/);
  });

  it('has a deterministic id that changes with any word of the sentence, a label, the version or the notice', () => {
    const base = r1PublicAgreement(NOTICE)!.id;
    expect(r1PublicAgreement({ ...NOTICE, required_consents: [...FOUR] })!.id).toBe(base);
    expect(r1PublicAgreement({ ...NOTICE, version: '2026-10-16.2' })!.id).not.toBe(base);
    expect(r1PublicAgreement({ ...NOTICE, locale: 'en-IN-x-staff' })!.id).not.toBe(base);
    expect(r1PublicAgreement({ ...NOTICE, required_consents: [...FOUR].reverse() })!.id).not.toBe(base);
    expect(r1PublicAgreement({ ...NOTICE, required_consents: FOUR.slice(0, 3) })!.id).not.toBe(base);
  });

  it('has the id of the documented formula, so the sentence and the version are inside it', async () => {
    const { createHash } = await import('node:crypto');
    const items = R1_CONSENT_ITEMS['en-IN']!.map((item) => [item.type, item.label]);
    const idOf = (version: string, text: string, points = items) => createHash('sha256').update(JSON.stringify(
      ['r1-public-agreement', version, text, NOTICE.version, NOTICE.locale, points]), 'utf8').digest('hex');
    const base = r1PublicAgreement(NOTICE)!.id;
    expect(idOf(R1_PUBLIC_AGREEMENT_VERSION, R1_PUBLIC_AGREEMENT_TEXT)).toBe(base);
    expect(idOf('2026-12-07.2', R1_PUBLIC_AGREEMENT_TEXT)).not.toBe(base);
    expect(idOf(R1_PUBLIC_AGREEMENT_VERSION, R1_PUBLIC_AGREEMENT_TEXT.replace('listed', 'shown'))).not.toBe(base);
    expect(idOf(R1_PUBLIC_AGREEMENT_VERSION, R1_PUBLIC_AGREEMENT_TEXT,
      items.map((item, i) => (i === 0 ? [item[0]!, `${item[1]} `] : item)))).not.toBe(base);
  });

  it('changes its id when a label changes (consent-items.ts patched)', async () => {
    const base = r1PublicAgreement(NOTICE)!.id;
    vi.resetModules();
    vi.doMock('../lib/r1/consent-items.js', async (load) => {
      const real = await load<typeof import('../lib/r1/consent-items.js')>();
      return { ...real, r1ConsentItems: (locale: string, required: readonly string[]) =>
        real.r1ConsentItems(locale, required)?.map((item, i) => (i === 0 ? { ...item, label: 'I agree to something else.' } : item)) ?? null };
    });
    const patched = await import('../lib/r1/meet/public/agreement.js');
    expect(patched.r1PublicAgreement(NOTICE)!.id).not.toBe(base);
    vi.doUnmock('../lib/r1/consent-items.js');
    vi.resetModules();
  });

  it('is never built over a missing label, and checks the id against the notice in force', () => {
    expect(r1PublicAgreement({ ...NOTICE, required_consents: ['unlabelled'] })).toBeNull();
    expect(r1PublicAgreement({ ...NOTICE, locale: 'hi-IN' })).toBeNull();
    const id = r1PublicAgreement(NOTICE)!.id;
    expect(checkR1PublicAgreement(NOTICE, undefined)).toEqual({ status: 'none' });
    expect(checkR1PublicAgreement(NOTICE, id)).toMatchObject({ status: 'ok', agreement: { id } });
    expect(checkR1PublicAgreement({ ...NOTICE, version: 'newer' }, id)).toEqual({ status: 'stale' });
    expect(checkR1PublicAgreement({ ...NOTICE, required_consents: ['unlabelled'] }, id)).toEqual({ status: 'stale' });
  });

  it('the consent schema takes an optional 64-hex agreement_id and stays strict', () => {
    const base = { template_version: 'v', consents: ['ai_interview'], in_india: true };
    expect(readR1PublicBody(r1PublicConsentSchema, base)).toEqual(base);
    expect(readR1PublicBody(r1PublicConsentSchema, { ...base, agreement_id: 'a'.repeat(64) })).toEqual({ ...base, agreement_id: 'a'.repeat(64) });
    for (const bad of ['A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), '', 1, null]) {
      expect(readR1PublicBody(r1PublicConsentSchema, { ...base, agreement_id: bad })).toBeNull();
    }
    expect(readR1PublicBody(r1PublicConsentSchema, { ...base, agreement: {} })).toBeNull();
  });

  it('the template builder offers it only when asked and only over complete labels', () => {
    const template = { id: 'private', title: 'T', body_md: 'B', ...NOTICE };
    expect(Object.keys(r1PublicConsentTemplate(template)).sort())
      .toEqual(['body_md', 'consent_items', 'locale', 'required_consents', 'title', 'version']);
    const single = r1PublicConsentTemplate(template, { single: true }) as Record<string, unknown>;
    expect(single.agreement).toEqual({ id: r1PublicAgreement(NOTICE)!.id, version: R1_PUBLIC_AGREEMENT_VERSION, text: R1_PUBLIC_AGREEMENT_TEXT });
    expect(r1PublicConsentTemplate({ ...template, required_consents: ['unlabelled'] }, { single: true })).not.toHaveProperty('agreement');
  });
});

describe('GET /api/r1/book/consent-template', () => {
  const FIVE_BOX_KEYS = ['body_md', 'consent_items', 'locale', 'required_consents', 'title', 'version'];

  it('on by default: the five-box answer plus agreement {id, version, text}, no alert', async () => {
    const h = world();
    const response = await request(h.app).get(TEMPLATE);
    expect(response.status).toBe(200);
    expect(Object.keys(response.body).sort()).toEqual([...FIVE_BOX_KEYS, 'agreement'].sort());
    expect(response.body.agreement).toEqual({ id: r1PublicAgreement(h.w.template)!.id, version: '2026-12-07.1',
      text: R1_PUBLIC_AGREEMENT_TEXT });
    expect(h.w.logs).toEqual([]);
  });

  it.each(['', 'on'])('%j is on', async (value) => {
    const h = world({ R1_MEET_PUBLIC_SINGLE_CONSENT: value });
    expect((await request(h.app).get(TEMPLATE)).body).toHaveProperty('agreement');
  });

  it('off: byte for byte the five-box answer', async () => {
    const on = world();
    const off = world({ R1_MEET_PUBLIC_SINGLE_CONSENT: 'off' });
    const a = await request(on.app).get(TEMPLATE);
    const b = await request(off.app).get(TEMPLATE);
    expect(Object.keys(b.body).sort()).toEqual(FIVE_BOX_KEYS);
    const { agreement: _agreement, ...rest } = a.body as Record<string, unknown>;
    expect(b.body).toEqual(rest);
    expect(off.w.logs).toEqual([]);
  });

  it('a malformed value is off plus one closed alert per answer, never the value', async () => {
    const h = world({ R1_MEET_PUBLIC_SINGLE_CONSENT: 'maybe-secret-ish' });
    const response = await request(h.app).get(TEMPLATE);
    expect(Object.keys(response.body).sort()).toEqual(FIVE_BOX_KEYS);
    expect(h.w.logs).toEqual([{ level: 'error', meta: { error_category: R1_MEET_PUBLIC_SINGLE_CONSENT_SWITCH_INVALID } }]);
    expect(inspect(h.w.logs)).not.toContain('maybe-secret-ish');
  });
});

describe('POST /api/r1/book with the agreement', () => {
  it('a matching agreement_id records the five-box row plus proof.agreement (the exact sentence and points)', async () => {
    const h = world();
    const id = r1PublicAgreement(h.w.template)!.id;
    const response = await request(h.app).post(BOOK).set('User-Agent', 'world-browser')
      .send({ ...h.w.bookBody(), consent: consentOf(h.w, { agreement_id: id }) });
    expect(response.status).toBe(201);
    const rows = h.w.db.tables.interview_round_consents;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.consents).toEqual(h.w.template.required_consents);
    expect(rows[0]!.method).toBe('candidate_web');
    expect(rows[0]!.template_id).toBe(h.w.template.id);
    expect(rows[0]!.proof).toEqual({ ...h.fiveBoxProof(rows[0]!.granted_at as string, 'world-browser'),
      agreement: { form: 'single_checkbox', version: '2026-12-07.1', id, text: R1_PUBLIC_AGREEMENT_TEXT,
        items: [{ type: 'ai_interview', label: R1_CONSENT_ITEMS['en-IN']![0]!.label }] } });
  });

  it('no agreement_id (the five-box page, an old cached page): exactly the five-box row, no agreement key', async () => {
    const h = world();
    const response = await request(h.app).post(BOOK).set('User-Agent', 'world-browser').send(h.w.bookBody());
    expect(response.status).toBe(201);
    const row = h.w.db.tables.interview_round_consents[0]!;
    expect(row.proof).toEqual(h.fiveBoxProof(row.granted_at as string, 'world-browser'));
    expect(row.proof).not.toHaveProperty('agreement');
  });

  it('a stale agreement_id is 409 consent_stale: nothing written, no Google, Ashby or Recall call', async () => {
    const h = world();
    const response = await request(h.app).post(BOOK)
      .send({ ...h.w.bookBody(), consent: consentOf(h.w, { agreement_id: 'f'.repeat(64) }) });
    expect(response.status).toBe(409);
    expect(response.body).toEqual({ error: 'consent_stale', template_version: h.w.template.version });
    expect(h.w.db.tables.interview_round_consents).toEqual([]);
    expect(h.w.db.tables.r1_meet_bookings).toEqual([]);
    expect(h.w.googleFake.calls).toEqual([]);
    expect(h.w.ashbyCalls).toEqual([]);
    expect(h.w.recallFake.calls).toEqual([]);
  });

  it('a matching agreement_id is accepted with the switch off (a page already showing one box still books)', async () => {
    const h = world({ R1_MEET_PUBLIC_SINGLE_CONSENT: 'off' });
    const id = r1PublicAgreement(h.w.template)!.id;
    const response = await request(h.app).post(BOOK).send({ ...h.w.bookBody(), consent: consentOf(h.w, { agreement_id: id }) });
    expect(response.status).toBe(201);
    expect(h.w.db.tables.interview_round_consents[0]!.proof).toHaveProperty('agreement.id', id);
  });

  it('the agreement never replaces the India tick or a required key', async () => {
    const h = world();
    const id = r1PublicAgreement(h.w.template)!.id;
    for (const consent of [consentOf(h.w, { agreement_id: id, in_india: false }), consentOf(h.w, { agreement_id: id, consents: ['other'] })]) {
      const response = await request(h.app).post(BOOK).send({ ...h.w.bookBody(), consent });
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: 'invalid_request' });
    }
    expect(h.w.db.tables.interview_round_consents).toEqual([]);
  });
});

describe('POST /api/r1/book/manage/consent with the agreement', () => {
  it('a matching id supersedes the live row and records proof.agreement; the old row keeps its proof', async () => {
    const h = world();
    const b = await h.w.seedManaged();
    const before = structuredClone(h.w.db.tables.interview_round_consents);
    expect(before).toHaveLength(1);
    const id = r1PublicAgreement(h.w.template)!.id;
    const response = await request(h.app).post(MANAGE_CONSENT).set('User-Agent', 'world-browser')
      .send({ token: b.token, consent: consentOf(h.w, { agreement_id: id }) });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'consented' });
    const rows = h.w.db.tables.interview_round_consents;
    expect(rows).toHaveLength(2);
    const { withdrawn_at: _w, proof: oldProof, ...oldRest } = rows[0]!;
    const { withdrawn_at: _w0, proof: beforeProof, ...beforeRest } = before[0]!;
    expect(oldRest).toEqual(beforeRest);
    expect(oldProof).toEqual({ ...(beforeProof as object), decision: 'superseded', superseded_at: expect.any(String) });
    expect(oldProof).not.toHaveProperty('agreement');
    expect(rows[1]!.proof).toMatchObject({ decision: 'granted', india_location_confirmed: true,
      agreement: { form: 'single_checkbox', id, text: R1_PUBLIC_AGREEMENT_TEXT } });
    const read = await request(h.app).post('/api/r1/book/manage').send({ token: b.token });
    expect(read.body.consent_current).toBe(true);
  });

  it('a stale id is 409 consent_stale and writes nothing', async () => {
    const h = world();
    const b = await h.w.seedManaged();
    const before = structuredClone(h.w.db.tables.interview_round_consents);
    const response = await request(h.app).post(MANAGE_CONSENT)
      .send({ token: b.token, consent: consentOf(h.w, { agreement_id: '0'.repeat(64) }) });
    expect(response.status).toBe(409);
    expect(response.body).toEqual({ error: 'consent_stale', template_version: h.w.template.version });
    expect(h.w.db.tables.interview_round_consents).toEqual(before);
  });
});
