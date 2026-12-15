/**
 * R71: Ask Hiku writes to Ashby and the change log.
 *
 *   1. Structure: exactly two Ashby write operations are reachable from Hiku (candidate.createNote,
 *      application.changeStage), both only in lib/hiku/writes/ashby-writer.ts, whose write methods only the
 *      writes routes call; the tools that call those routes are `live` (they run only from a confirmed card).
 *   2. The writer: the card's first line per case, the refusals, the note marker, the read-backs, unknown
 *      outcomes (no retry), with a fake Ashby client (no network).
 *   3. confirm.ts writes the change log: a started row before the handler (no row, nothing runs), the
 *      account as it was then, completed at every end; another user's card is a 404 and logs nothing.
 *   4. The routes: admins only, 404 while the switch is off, no write without a confirmed card, the daily cap.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { AshbyError } from '../../../integrations/ashby/errors.js';
import { ASHBY_OPERATIONS } from '../../../integrations/ashby/types.js';
import { createHikuWritesRouter, HIKU_ASHBY_WRITE_TOOLS } from '../../../routes/hiku-writes.js';
import type { AuthUser } from '../../auth.js';
import { MemoryHikuChangeLog } from '../change-log.js';
import { confirmAction } from '../confirm.js';
import type { HikuRuntimeHandle } from '../runtime.js';
import { createAshbyWriteTools, HIKU_ASHBY_WRITE_ROUTES } from '../tools/ashby-write-tools.js';
import { HIKU_ASHBY_WRITE_ENDPOINTS, HIKU_MOVE_LINES, HikuAshbyWriter, hikuNoteText, hikuWriteRef, type HikuMoveFacts } from '../writes/ashby-writer.js';
import { MAPPING_ID, reply, setup } from './helpers.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..', '..', '..');
const AT = String.fromCharCode(64);

const CAND = 'c0000000-0000-4000-8000-000000000001';
const APP = 'a0000000-0000-4000-8000-000000000001';
const JOB = 'b0000000-0000-4000-8000-000000000001';
const HIDDEN_JOB = 'b0000000-0000-4000-8000-000000000009';
const STAGE_NOW = 'd0000000-0000-4000-8000-000000000001';
const STAGE_CHRISTY = 'd0000000-0000-4000-8000-000000000002';
const STAGE_ONSITE = 'd0000000-0000-4000-8000-000000000003';
const STAGE_OFFER = 'd0000000-0000-4000-8000-000000000004';
const STAGE_ARCHIVED = 'd0000000-0000-4000-8000-000000000005';
const CONV = 'e0000000-0000-4000-8000-000000000001';

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue;
      out.push(...files(p));
    } else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name)) out.push(p);
  }
  return out;
}
const rel = (p: string) => relative(SRC, p).split(sep).join('/');

/** Every client method whose request is an Ashby mutation, from client.ts and the operation registry. */
function mutatingClientMethods(): Map<string, string> {
  const client = readFileSync(join(SRC, 'integrations', 'ashby', 'client.ts'), 'utf8');
  const out = new Map<string, string>();
  const re = /\n {2}async (\w+)\s*(?:<[^>]*>)?\(([\s\S]*?)\n {2}\}/g;
  for (const m of client.matchAll(re)) {
    const op = /this\.request<[^>]*>\(\s*'([\w.]+)'/.exec(m[0])?.[1];
    if (op && (ASHBY_OPERATIONS as Record<string, { mutation: boolean }>)[op]?.mutation === true) out.set(m[1], op);
  }
  return out;
}

describe('R71 structure: exactly two Ashby writes are reachable from Hiku, only through confirm', () => {
  it('the two endpoints are the only mutations Hiku code names, and only the writer calls them', () => {
    const methods = mutatingClientMethods();
    expect(methods.get('candidateCreateNote')).toBe('candidate.createNote');
    expect(methods.get('applicationChangeStage')).toBe('application.changeStage');
    const hikuFiles = [...files(join(SRC, 'lib', 'hiku')), ...readdirSync(join(SRC, 'routes')).filter((f) => /^hiku.*\.ts$/.test(f) && !/\.test\.ts$/.test(f)).map((f) => join(SRC, 'routes', f))];
    const found: Array<[string, string]> = [];
    for (const f of hikuFiles) {
      const text = readFileSync(f, 'utf8');
      for (const [method] of methods) if (new RegExp(`\\.${method}\\s*\\(`).test(text)) found.push([rel(f), method]);
    }
    expect(found.sort()).toEqual([
      ['lib/hiku/writes/ashby-writer.ts', 'applicationChangeStage'],
      ['lib/hiku/writes/ashby-writer.ts', 'candidateCreateNote'],
    ]);
    expect([...HIKU_ASHBY_WRITE_ENDPOINTS].sort()).toEqual(['application.changeStage', 'candidate.createNote']);
  });

  it('the writer\'s write methods are called only by the two write routes, which check for a confirmed card', () => {
    const callers: string[] = [];
    for (const f of [...files(join(SRC, 'lib')), ...files(join(SRC, 'routes'))]) {
      const text = readFileSync(f, 'utf8');
      if (/\.execute(?:Note|Move)\s*\(/.test(text) && !rel(f).endsWith('writes/ashby-writer.ts')) callers.push(rel(f));
    }
    expect(callers).toEqual(['routes/hiku-writes.ts']);
    const routes = readFileSync(join(SRC, 'routes', 'hiku-writes.ts'), 'utf8');
    for (const path of ['/writes/note', '/writes/move']) {
      const at = routes.indexOf(`router.post('${path}', `);
      const body = routes.slice(at, routes.indexOf('router.post(', at + 10));
      expect(body).toMatch(/confirmedNow\(req\.authUser!\.id, 'ashby\.(add_note|move_stage)'\)/);
    }
  });

  it('only live tools call the write routes; every other Hiku tool is refused them', () => {
    const tools = createAshbyWriteTools({ routes: { call: async () => ({ status: 'ok', raw: {} }) } });
    const writers = tools.filter((t) => t.class === 'live').map((t) => t.name).sort();
    expect(writers).toEqual([...HIKU_ASHBY_WRITE_TOOLS].sort());
    for (const t of tools.filter((x) => x.class === 'live')) {
      expect(t.capability).toBe('ashby_write');
      expect(t.roles).toEqual(['admin']);
    }
    // No other tool file names a write route.
    const writePaths = [HIKU_ASHBY_WRITE_ROUTES.note.template, HIKU_ASHBY_WRITE_ROUTES.move.template];
    for (const f of files(join(SRC, 'lib', 'hiku'))) {
      if (rel(f).endsWith('tools/ashby-write-tools.ts')) continue;
      const text = readFileSync(f, 'utf8');
      for (const p of writePaths) expect(text.includes(`'${p}'`), rel(f)).toBe(false);
    }
  });
});

// ── the writer, over a fake client ──

interface FakeOpts {
  stageNow?: string;
  jobId?: string;
  notes?: string[];
  failWrite?: unknown;
  failRead?: boolean;
}
function fakeClient(o: FakeOpts = {}) {
  const calls: string[] = [];
  const state = { stage: o.stageNow ?? STAGE_NOW, notes: [...(o.notes ?? [])] };
  const client = {
    async jobList() {
      calls.push('job.list');
      return { results: [{ id: JOB, title: 'Data Analyst', status: 'Open', confidential: false }, { id: HIDDEN_JOB, title: 'Secret', status: 'Open', confidential: true }], moreDataAvailable: false };
    },
    async jobInterviewPlanInfo() {
      calls.push('jobInterviewPlan.info');
      return { results: { interviewStages: [
        { id: STAGE_NOW, title: 'Application Review', type: 'PreInterviewScreen', orderInInterviewPlan: 0 },
        { id: STAGE_CHRISTY, title: 'AI Screening', type: 'Active', orderInInterviewPlan: 1 },
        { id: STAGE_ONSITE, title: 'Onsite', type: 'Active', orderInInterviewPlan: 2 },
        { id: STAGE_OFFER, title: 'Offer', type: 'Offer', orderInInterviewPlan: 3 },
        { id: STAGE_ARCHIVED, title: 'Archived', type: 'Archived', orderInInterviewPlan: 4 },
      ] } };
    },
    async applicationInfo() {
      calls.push('application.info');
      if (o.failRead) throw new AshbyError('timeout', { code: 'timeout', operation: 'application.info' });
      return { results: { id: APP, job: { id: o.jobId ?? JOB, title: 'Data Analyst' }, candidate: { id: CAND, name: 'Asha Test' }, currentInterviewStage: { id: state.stage, title: 'Application Review' } } };
    },
    async candidateInfo() {
      calls.push('candidate.info');
      return { results: { id: CAND, name: 'Asha Test', applicationIds: [APP] } };
    },
    async candidateListNotes() {
      calls.push('candidate.listNotes');
      return { results: state.notes.map((content, i) => ({ id: `n${i}`, content })) };
    },
    async candidateCreateNote(p: { candidateId: string; text: string; sendNotifications: boolean }) {
      calls.push(`candidate.createNote:${p.sendNotifications}`);
      if (o.failWrite) throw o.failWrite;
      state.notes.push(p.text);
      return { results: { id: 'n-new' } };
    },
    async applicationChangeStage(_a: string, stageId: string) {
      calls.push('application.changeStage');
      if (o.failWrite) throw o.failWrite;
      state.stage = stageId;
      return { results: {} };
    },
  };
  return { client, calls, state };
}
const facts = (f: Partial<HikuMoveFacts> | null): (() => Promise<HikuMoveFacts | null>) => async () =>
  (f === null ? null : { mapping: null, imported: false, engagementState: null, ...f });
const christyMapping = (status: string) => ({ status, kind: 'phone', christyStageId: STAGE_CHRISTY });

describe('R71 writer: a stage move card says what HIKU does, worked out per case', () => {
  const card = async (f: Partial<HikuMoveFacts> | null, stage = STAGE_CHRISTY, o: FakeOpts = {}) => {
    const { client } = fakeClient(o);
    const w = new HikuAshbyWriter({ client: client as never, moveFacts: facts(f) });
    return w.previewMove({ application_id: APP, stage_id: stage });
  };
  it('into an enabled Christy stage, not imported before: Christy will phone', async () => {
    const out = await card({ mapping: christyMapping('enabled') });
    expect(out.ok && (out.card.lines as string[])[0]).toBe(HIKU_MOVE_LINES.starts('Asha Test'));
  });
  it('paused mapping: nothing starts now', async () => {
    const out = await card({ mapping: christyMapping('paused') });
    expect(out.ok && (out.card.lines as string[])[0]).toBe(HIKU_MOVE_LINES.paused('Asha Test'));
  });
  it('already imported: Christy will not call again', async () => {
    const out = await card({ mapping: christyMapping('enabled'), imported: true });
    expect(out.ok && (out.card.lines as string[])[0]).toBe(HIKU_MOVE_LINES.notAgain);
  });
  it('any other stage: HIKU starts nothing', async () => {
    const out = await card({ mapping: christyMapping('enabled') }, STAGE_ONSITE);
    expect(out.ok && (out.card.lines as string[])[0]).toBe(HIKU_MOVE_LINES.nothing);
  });
  it('HIKU\'s facts unreadable: says a call may start, never the calm version', async () => {
    const out = await card(null);
    expect(out.ok && (out.card.lines as string[])[0]).toBe(HIKU_MOVE_LINES.unknown);
    expect(out.ok && JSON.stringify(out.card)).not.toContain(HIKU_MOVE_LINES.nothing);
  });
  it('out of the Christy stage with calls queued: says they are not stopped', async () => {
    const out = await card({ mapping: christyMapping('enabled'), imported: true, engagementState: 'scheduled' }, STAGE_ONSITE, { stageNow: STAGE_CHRISTY });
    expect(out.ok && (out.card.lines as string[])).toContain(HIKU_MOVE_LINES.leavesChristy('Asha Test'));
  });
  it('refuses Offer and Archived ("Do that one in Ashby."), the same stage, a call in progress, a confidential job', async () => {
    for (const stage of [STAGE_OFFER, STAGE_ARCHIVED]) {
      expect(await card({}, stage)).toMatchObject({ ok: false, code: 'stage_type_refused', notice: 'Do that one in Ashby.' });
    }
    expect(await card({}, STAGE_NOW)).toMatchObject({ ok: false, code: 'already_in_stage', done: true });
    for (const engagementState of ['dialing', 'in_call']) {
      expect(await card({ engagementState })).toMatchObject({ ok: false, code: 'on_call', notice: HIKU_MOVE_LINES.onCall('Asha Test') });
    }
    expect(await card({}, STAGE_ONSITE, { jobId: HIDDEN_JOB })).toMatchObject({ ok: false, code: 'not_available' });
  });
});

describe('R71 writer: execute once, read back, never retry an unclear write', () => {
  it('a move re-checks at click time and writes once; the read-back sees the new stage', async () => {
    const { client, calls } = fakeClient();
    const w = new HikuAshbyWriter({ client: client as never, moveFacts: facts({}) });
    expect(await w.executeMove({ application_id: APP, stage_id: STAGE_ONSITE })).toEqual({ ok: true });
    expect(calls.filter((c) => c === 'application.changeStage')).toHaveLength(1);
    expect(await w.readBackMove({ application_id: APP, stage_id: STAGE_ONSITE })).toBe('after');
  });
  it('a move that became refusable since the card (now on a call) sends nothing', async () => {
    const { client, calls } = fakeClient();
    const w = new HikuAshbyWriter({ client: client as never, moveFacts: facts({ engagementState: 'in_call' }) });
    expect(await w.executeMove({ application_id: APP, stage_id: STAGE_ONSITE })).toEqual({ ok: false, code: 'on_call' });
    expect(calls).not.toContain('application.changeStage');
  });
  it('a timeout on the write is unknown (settled by reading), a 4xx is a definite failure; one attempt each', async () => {
    const t = fakeClient({ failWrite: new AshbyError('timeout', { code: 'timeout', operation: 'application.changeStage' }) });
    const w = new HikuAshbyWriter({ client: t.client as never, moveFacts: facts({}) });
    expect(await w.executeMove({ application_id: APP, stage_id: STAGE_ONSITE })).toMatchObject({ ok: false, unknown: true });
    expect(t.calls.filter((c) => c === 'application.changeStage')).toHaveLength(1);
    const r = fakeClient({ failWrite: new AshbyError('logical_failure', { code: 'invalid_input', operation: 'application.changeStage' }) });
    const w2 = new HikuAshbyWriter({ client: r.client as never, moveFacts: facts({}) });
    const out = await w2.executeMove({ application_id: APP, stage_id: STAGE_ONSITE });
    expect(out.ok === false && out.unknown).toBeFalsy();
  });
  it('a note: plain text, never private, notifications only when asked, the marker names the account; found again by its ref', async () => {
    const { client, calls, state } = fakeClient();
    const w = new HikuAshbyWriter({ client: client as never, moveFacts: facts({}) });
    const ref = hikuWriteRef(CONV, CAND, 'Called back, keen on the role.');
    expect(ref).toMatch(/^[0-9A-F]{5}$/);
    const preview = await w.previewNote({ candidate_id: CAND, text: 'Called back, keen on the role.', notify: false }, { email: `dana${AT}example.com` }, ref);
    expect(preview.ok && preview.card.note_text).toBe(hikuNoteText('Called back, keen on the role.', `dana${AT}example.com`, ref));
    expect(preview.ok && JSON.stringify(preview.card.facts)).toContain('"Private","value":"No"');
    expect(await w.executeNote({ candidate_id: CAND, text: 'Called back, keen on the role.', notify: false }, { email: `dana${AT}example.com` }, ref)).toMatchObject({ ok: true });
    expect(calls).toContain('candidate.createNote:false');
    expect(state.notes[0]).toContain(`Added by dana${AT}example.com via HIKU (ref ${ref})`);
    expect(await w.readBackNote({ candidate_id: CAND }, ref)).toBe(true);
    // The same note asked again in the same chat is found, never written twice.
    expect(await w.previewNote({ candidate_id: CAND, text: 'Called back, keen on the role.', notify: false }, { email: null }, ref)).toMatchObject({ ok: false, code: 'already_done', done: true });
  });
});

// ── confirm.ts writes the change log ──

describe('R71 confirm: the change log', () => {
  const ENABLE = { tool: 'test.enable_mapping', args: { mapping_id: MAPPING_ID } };
  async function card() {
    const t = setup({ outcomes: [reply('Here is the card.', { tool_calls: [ENABLE] })] });
    const outcome = await t.send('put the data analyst job live');
    expect(outcome.state).toBe('awaiting_confirmation');
    const action = t.store.pendingActions.at(-1)!;
    return { t, action };
  }

  it('a started row before the handler, with the account as it was then, then done', async () => {
    const { t, action } = await card();
    const log = new MemoryHikuChangeLog();
    let rowsAtHandler = -1;
    const world = t.toolState.world;
    const before = world.enableCalls;
    const original = log.insert.bind(log);
    log.insert = async (e) => {
      await original(e);
      rowsAtHandler = world.enableCalls - before;
    };
    t.driver.push(() => reply('Done.'));
    const result = await confirmAction(t.actionDeps({ changeLog: log }), {
      actionId: action.id, user: t.user, previewHash: action.previewHash, session: { token: 'confirming-request', userId: t.user.id, clientIp: '203.0.113.9' }, actor: { email: `dana${AT}example.com`, ip: '203.0.113.9' },
    });
    expect(result.ok && result.status).toBe('executed');
    expect(rowsAtHandler).toBe(0);
    expect(log.rows).toHaveLength(1);
    expect(log.rows[0]).toMatchObject({ source: 'confirm', action: 'test.enable_mapping', pending_action_id: action.id, actor_id: t.user.id, actor_email: `dana${AT}example.com`, actor_role: t.user.role, outcome: 'done' });
    expect(String(log.rows[0].client_ip)).not.toContain('.9');
  });

  it('no row, nothing runs (fail-closed): the card ends not_run and the handler is never called', async () => {
    const { t, action } = await card();
    const log = new MemoryHikuChangeLog();
    log.failInsert = true;
    const world = t.toolState.world;
    const before = world.enableCalls;
    const result = await confirmAction(t.actionDeps({ changeLog: log }), { actionId: action.id, user: t.user, previewHash: action.previewHash, session: { token: 'confirming-request', userId: t.user.id, clientIp: null }, actor: { email: null } });
    expect(result).toMatchObject({ ok: false, http: 503 });
    expect(world.enableCalls).toBe(before);
  });

  it('another account cannot confirm (404) and nothing is logged', async () => {
    const { t, action } = await card();
    const log = new MemoryHikuChangeLog();
    const other = { ...t.user, id: '99999999-9999-4999-8999-999999999999' };
    const result = await confirmAction(t.actionDeps({ changeLog: log }), { actionId: action.id, user: other, previewHash: action.previewHash, session: { token: 'confirming-request', userId: t.user.id, clientIp: null }, actor: { email: null } });
    expect(result).toMatchObject({ ok: false, http: 404, code: 'not_found' });
    expect(log.rows).toHaveLength(0);
  });
});

// ── the routes ──

function routesApp(o: { role?: AuthUser['appRole']; switchOn?: boolean; log?: MemoryHikuChangeLog; writer?: HikuAshbyWriter | null } = {}) {
  const log = o.log ?? new MemoryHikuChangeLog();
  const rt = {
    config: { enabled: true, capabilities: { ashby_write: o.switchOn !== false } },
    visibleFor: () => true,
    clock: () => Date.now(),
    changeLog: log,
    writes: { ashby: () => (o.writer === undefined ? new HikuAshbyWriter({ client: fakeClient().client as never, moveFacts: facts({}) }) : o.writer) },
  } as unknown as HikuRuntimeHandle;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.authUser = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', email: `dana${AT}example.com`, aal: 'aal2', active: true, appRole: o.role ?? 'admin', orgId: null } as AuthUser;
    next();
  });
  app.use('/api/hiku', createHikuWritesRouter(rt));
  return { app, log };
}
const NOTE = { candidate_id: CAND, text: 'Keen on the role.', notify: false, conversation_id: CONV };

describe('R71 routes', () => {
  it('404 for a non-admin and while the switch is off; the change log needs an admin only', async () => {
    for (const role of ['interviewer', 'viewer'] as const) {
      expect((await request(routesApp({ role }).app).post('/api/hiku/writes/note/preview').send(NOTE)).status).toBe(404);
      expect((await request(routesApp({ role }).app).get('/api/hiku/changes')).status).toBe(404);
    }
    expect((await request(routesApp({ switchOn: false }).app).post('/api/hiku/writes/note').send(NOTE)).status).toBe(404);
    expect((await request(routesApp({ switchOn: false }).app).get('/api/hiku/changes')).status).toBe(200);
  });

  it('the change log filters by account on the server (part of the e-mail, case ignored, % and _ literal)', async () => {
    const log = new MemoryHikuChangeLog();
    const dana = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', email: `Dana${AT}example.com`, role: 'admin' as const };
    const ravi = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', email: `ravi${AT}example.com`, role: 'admin' as const };
    await log.insert({ source: 'draft', action: 'agents.update', actor: dana, outcome: 'done' });
    await log.insert({ source: 'draft', action: 'agents.update', actor: ravi, outcome: 'done' });
    const { app } = routesApp({ log });
    const only = (await request(app).get('/api/hiku/changes').query({ account: 'dana' })).body.data.changes;
    expect(only.map((r: { actorEmail: string }) => r.actorEmail)).toEqual([`Dana${AT}example.com`]);
    expect((await request(app).get('/api/hiku/changes').query({ account: '%' })).body.data.changes).toHaveLength(0);
    expect((await request(app).get('/api/hiku/changes')).body.data.changes).toHaveLength(2);
  });

  it('a write without a confirmed card of this account is refused and sends nothing', async () => {
    const { client, calls } = fakeClient();
    const { app } = routesApp({ writer: new HikuAshbyWriter({ client: client as never, moveFacts: facts({}) }) });
    expect((await request(app).post('/api/hiku/writes/note').send(NOTE)).body).toMatchObject({ ok: false, code: 'not_confirmed' });
    expect((await request(app).post('/api/hiku/writes/move').send({ application_id: APP, stage_id: STAGE_ONSITE })).body).toMatchObject({ ok: false, code: 'not_confirmed' });
    expect(calls.some((c) => c.startsWith('candidate.createNote') || c === 'application.changeStage')).toBe(false);
  });

  it('with a confirmed card the note is written once; the 21st write of the day is refused', async () => {
    const { client, calls } = fakeClient();
    const log = new MemoryHikuChangeLog();
    const actor = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', email: null, role: 'admin' as const };
    await log.insert({ source: 'confirm', action: 'ashby.add_note', pendingActionId: 'f0000000-0000-4000-8000-000000000001', actor, outcome: 'started' });
    const { app } = routesApp({ log, writer: new HikuAshbyWriter({ client: client as never, moveFacts: facts({}) }) });
    expect((await request(app).post('/api/hiku/writes/note').send(NOTE)).body).toMatchObject({ ok: true });
    expect(calls.filter((c) => c.startsWith('candidate.createNote'))).toHaveLength(1);
    for (let i = 2; i <= 21; i += 1) {
      await log.insert({ source: 'confirm', action: 'ashby.move_stage', pendingActionId: `f0000000-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`, actor, outcome: 'started' });
    }
    expect((await request(app).post('/api/hiku/writes/note').send(NOTE)).body).toMatchObject({ ok: false, code: 'daily_write_limit' });
    expect((await request(app).post('/api/hiku/writes/move/preview').send({ application_id: APP, stage_id: STAGE_ONSITE })).body).toMatchObject({ ok: false, code: 'daily_write_limit' });
  });
});
