/**
 * An in-memory R1IntegrityJobsStore for the integrity ROUTE tests (M044 A4), over the flags of the A2
 * fake store (r1-integrity-fake-store.ts), so a post-call flag the route inserts and the live flags it
 * reconciles are the same rows. It mirrors 0174 (one running job per kind, finish once) and 0173's
 * narrow flag rule (the post-call link once, the status forward), both proven on real Postgres
 * (app/supabase/tests/r1_integrity_jobs_assert.sql, r1_integrity_assert.sql).
 */
import type { R1IntegrityJob, R1IntegrityJobsStore, R1IntegrityReconcileFlag } from '../../lib/r1/meet/integrity/jobs-store.js';
import type { FakeIntegrity } from './r1-integrity-fake-store.js';

type PostCallFields = { postCallDetectionId?: string | null; postCallStatus?: R1IntegrityReconcileFlag['postCallStatus'] };

export function createFakeJobs(fake: FakeIntegrity) {
  const jobs: R1IntegrityJob[] = [];
  const calls: string[] = [];
  const post = (flag: object): Required<PostCallFields> => {
    const f = flag as PostCallFields;
    if (f.postCallDetectionId === undefined) f.postCallDetectionId = null;
    if (f.postCallStatus === undefined) f.postCallStatus = 'none';
    return f as Required<PostCallFields>;
  };
  const store: R1IntegrityJobsStore = {
    async booking() { throw new Error('not used by the routes'); },
    async candidateMap() { return []; },
    async recording() { return null; },
    async storedRules() { return null; },
    async register(job) {
      calls.push('register');
      if (jobs.some((j) => j.sessionId === job.sessionId && j.kind === job.kind && j.status === 'running')) return 'conflict';
      jobs.push({ ...job, status: 'running', polls: 0, error: null, finishedAt: null, updatedAt: job.startedAt });
      return 'ok';
    },
    async get(id) { calls.push('get'); return jobs.find((j) => j.id === id) ?? null; },
    async jobs(sessionId, kind) { return jobs.filter((j) => j.sessionId === sessionId && j.kind === kind); },
    async setPolls() { /* not used */ },
    async finish(id, finish, at) {
      const j = jobs.find((x) => x.id === id);
      if (!j || j.status !== 'running') return false;
      Object.assign(j, { status: finish.status, error: finish.error, finishedAt: at });
      return true;
    },
    async staleRunning() { return []; },
    async staleComposing() { return []; },
    async sessionFlags(sessionId) {
      calls.push('sessionFlags');
      return fake.flags.filter((f) => f.sessionId === sessionId).map((f) => {
        const p = post(f);
        return { id: f.id, flag8: f.flag8, origin: f.origin, detectionId: f.detectionId, ruleId: f.ruleId, startedAt: f.startedAt,
          endedAt: f.endedAt, postCallDetectionId: p.postCallDetectionId, postCallStatus: p.postCallStatus };
      });
    },
    async linkPostCall(flagId, detectionId) {
      calls.push('linkPostCall');
      const f = fake.flags.find((x) => x.id === flagId);
      if (!f) return false;
      const p = post(f);
      if (p.postCallDetectionId !== null || !['none', 'pending'].includes(p.postCallStatus)) return false;
      if (fake.flags.some((x) => post(x).postCallDetectionId === detectionId)) return false;
      p.postCallDetectionId = detectionId;
      p.postCallStatus = 'confirmed';
      return true;
    },
    async setPostCallStatus(flagId, from, to) {
      calls.push('setPostCallStatus');
      const f = fake.flags.find((x) => x.id === flagId);
      if (!f) return false;
      const p = post(f);
      if (!from.includes(p.postCallStatus)) return false;
      p.postCallStatus = to;
      return true;
    },
  };
  return { store, jobs, calls, post };
}
