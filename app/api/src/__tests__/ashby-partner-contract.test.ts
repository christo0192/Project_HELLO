/**
 * M042 part A: our partner API against Ashby's published schemas
 * (integrations/ashby-partner/contract/ashby-assessment-partner.json, read 2026-12-08).
 *
 * Request side: the contract's own example is accepted by our zod schemas, every field
 * the contract requires is required by us too, and every request variant we accept is
 * contract-valid. Response side: every body our routes send (list, start 200/422/409,
 * cancel success and error, 401, 413, 429) validates against the matching contract
 * schema. The validator is support/json-schema-lite.ts (no dependency).
 */
import { readFileSync } from 'node:fs';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { parseCancelRequest, parseStartRequest } from '../integrations/ashby-partner/schemas.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { validateSchema, type Schema } from './support/json-schema-lite.js';
import { MOUNT, basicUser, partnerWorld, startBody, type PartnerWorld } from './support/ashby-partner-world.js';

const contract = JSON.parse(
  readFileSync(new URL('../integrations/ashby-partner/contract/ashby-assessment-partner.json', import.meta.url), 'utf8'),
) as Record<string, any>;
const op = (name: string) => contract.operations[name];
const component = (name: string): Schema => ({ $ref: `#/components/${name}` });
const check = (schema: Schema, value: unknown) => validateSchema(contract, schema, value);

describe('the fixture itself', () => {
  it('records when and where it was read', () => {
    expect(contract.readOn).toBe('2026-12-08');
    for (const name of ['assessment.list', 'assessment.start', 'assessment.cancel']) {
      expect(contract.source[name]).toMatch(/^https:\/\/developers\.ashbyhq\.com\/reference\//);
    }
    expect(contract.security.description).toContain('basic auth username and leave the password blank');
  });

  it('the validator rejects what it should (a missing required key, a bad enum, a non-uuid)', () => {
    const bad = structuredClone(op('assessment.start').example);
    delete bad.candidate.email;
    bad.application.status = 'Pending';
    bad.assessment_type_id = 'x';
    const problems = check(op('assessment.start').request, bad);
    expect(problems.join('\n')).toContain('candidate.email: required');
    expect(problems.join('\n')).toContain('application.status: not in enum');
    expect(problems.join('\n')).toContain('assessment_type_id: not a uuid');
  });

  it('its examples are contract-valid', () => {
    for (const name of ['assessment.list', 'assessment.start', 'assessment.cancel']) {
      expect(check(op(name).request, op(name).example)).toEqual([]);
    }
  });
});

describe('our request schemas against the contract', () => {
  it('accept the contract\'s start example and keep only what the product needs', () => {
    const parsed = parseStartRequest(op('assessment.start').example);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(Object.keys(parsed.request).sort()).toEqual([
      'applicationId', 'applicationStatus', 'assessmentTypeId', 'candidateEmail', 'candidateId', 'candidateName',
      'digest', 'jobId', 'jobName', 'phoneDigest',
    ]);
  });

  it('the phone replay key leaves out the name and the email, and nothing else', () => {
    const base = parseStartRequest(startBody());
    const renamed = parseStartRequest({ ...startBody({ email: 'other.person@example.com' }), candidate: {
      ...(startBody().candidate as Record<string, unknown>), first_name: 'Other', last_name: 'Person', email: 'other.person@example.com',
    } });
    const otherJob = parseStartRequest(startBody({ jobName: 'Account Executive' }));
    const otherStatus = parseStartRequest(startBody({ status: 'Lead' }));
    if (!base.ok || !renamed.ok || !otherJob.ok || !otherStatus.ok) throw new Error('parse');
    expect(base.request.phoneDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(renamed.request.digest).not.toBe(base.request.digest);
    expect(renamed.request.phoneDigest).toBe(base.request.phoneDigest);
    expect(otherJob.request.phoneDigest).not.toBe(base.request.phoneDigest);
    expect(otherStatus.request.phoneDigest).not.toBe(base.request.phoneDigest);
    expect(base.request.phoneDigest).not.toBe(base.request.digest);
  });

  it('require every leaf the contract requires', () => {
    const required: string[][] = [['assessment_type_id'], ['candidate'], ['application'], ['job']];
    const startReq = op('assessment.start').request;
    for (const parent of ['candidate', 'application', 'job']) {
      for (const leaf of startReq.properties[parent].required) required.push([parent, leaf]);
    }
    for (const path of required) {
      const body = structuredClone(op('assessment.start').example);
      if (path.length === 1) delete body[path[0]!];
      else delete body[path[0]!][path[1]!];
      expect(parseStartRequest(body).ok, `missing ${path.join('.')}`).toBe(false);
    }
  });

  it('everything we accept is contract-valid', () => {
    const variants = [startBody(), startBody({ status: 'Archived' }), { ...startBody(), additional_fields: undefined }];
    for (const v of variants) {
      expect(parseStartRequest(v).ok).toBe(true);
      expect(check(op('assessment.start').request, JSON.parse(JSON.stringify(v)))).toEqual([]);
    }
  });

  it('cancel: the example is accepted; a missing or malformed id is not', () => {
    expect(parseCancelRequest(op('assessment.cancel').example)).toBe(op('assessment.cancel').example.assessment_id);
    expect(parseCancelRequest({})).toBeNull();
    expect(parseCancelRequest({ assessment_id: 'abc' })).toBeNull();
  });
});

describe('our responses against the contract', () => {
  let w: PartnerWorld;
  beforeEach(() => {
    setRateLimitStore(new MemoryRateLimitStore());
    w = partnerWorld();
  });
  const post = (route: string, body: unknown, auth: string | null = basicUser(w.keyA)) => {
    const r = request(w.app).post(`${MOUNT}/${route}`);
    if (auth) r.set('Authorization', auth);
    return r.send(body as object);
  };

  it('assessment.list success and error bodies', async () => {
    const ok = await post('assessment.list', {});
    expect(check(op('assessment.list').responses['200'], ok.body)).toEqual([]);
    expect(check(component('AssessmentListSuccess'), ok.body)).toEqual([]);
    for (const item of ok.body.results) expect(check(component('AssessmentListItem'), item)).toEqual([]);
    const bad = await request(w.app).post(`${MOUNT}/assessment.list`).set('Authorization', basicUser(w.keyA))
      .set('Content-Type', 'application/json').send('{');
    expect(check(component('OverlayErrorResponse'), bad.body)).toEqual([]);
  });

  it('assessment.start 200 (start and replay), 409 and 422', async () => {
    const started = await post('assessment.start', startBody());
    expect(started.status).toBe(200);
    expect(check(op('assessment.start').responses['200'], started.body)).toEqual([]);
    expect(check(component('OverlayAssessmentUpdateRequest'), started.body.results.update_request)).toEqual([]);
    const replay = await post('assessment.start', startBody());
    expect(check(op('assessment.start').responses['200'], replay.body)).toEqual([]);
    const conflict = await post('assessment.start', startBody({ jobName: 'Different' }));
    expect(conflict.status).toBe(409);
    expect(op('assessment.start').responses['409']).toBeNull();
    const refused = await post('assessment.start', startBody({ status: 'Archived', application: 'other' }));
    expect(refused.status).toBe(422);
    expect(check(op('assessment.start').responses['422'], refused.body)).toEqual([]);
    const incomplete = await post('assessment.start', {});
    expect(check(op('assessment.start').responses['422'], incomplete.body)).toEqual([]);
  });

  it('assessment.cancel success, idempotent success and error bodies', async () => {
    const id = (await post('assessment.start', startBody())).body.results.assessment_id;
    const done = await post('assessment.cancel', { assessment_id: id });
    expect(check(op('assessment.cancel').responses['200'], done.body)).toEqual([]);
    expect(check(component('AssessmentStartResponse'), done.body)).toEqual([]);
    const again = await post('assessment.cancel', { assessment_id: id });
    expect(check(component('AssessmentStartResponse'), again.body)).toEqual([]);
    const missing = await post('assessment.cancel', { assessment_id: '6a000000-0000-4000-8000-0000000000dd' });
    expect(check(component('OverlayErrorResponse'), missing.body)).toEqual([]);
    const invalid = await post('assessment.cancel', { nope: 1 });
    expect(check(component('OverlayErrorResponse'), invalid.body)).toEqual([]);
  });

  it('401, 413 and 429 bodies use Ashby\'s error envelope', async () => {
    const unauthorized = await post('assessment.list', {}, null);
    expect(check(component('OverlayErrorResponse'), unauthorized.body)).toEqual([]);
    const tooLarge = await post('assessment.start', { pad: 'x'.repeat(40_000) });
    expect(tooLarge.status).toBe(413);
    expect(check(component('OverlayErrorResponse'), tooLarge.body)).toEqual([]);
    for (let i = 0; i < 10; i += 1) await post('assessment.list', {}, null);
    const limited = await post('assessment.list', {}, null);
    expect(limited.status).toBe(429);
    expect(check(component('OverlayErrorResponse'), limited.body)).toEqual([]);
  });
});
