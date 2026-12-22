/**
 * Candidate buckets for the e2e router: the 14 routes of the buckets contract (DESIGN.md), field by
 * field, on invented people. Two signed-in people exist: `a` (the page's own user, who makes buckets) and
 * `b` (a colleague). `viewer` says who is asking, so one spec can make a bucket as `a`, share it by email,
 * then flip to `b` and see the bell, the chat and the shared page.
 *
 * `enabled: false` (the default) is an API that predates buckets: both reads answer 404, so the older
 * specs run exactly as before and the page draws no strip, checkbox, button or bell.
 *
 * `auto: true` is an API with 0228 (buckets that fill themselves): the list says `auto`, POST takes
 * `rule_params`, and a bucket with `rule` lists whoever matches it (here: `recommendation` and `status`
 * only, enough for the specs), never takes hand edits (422 `auto_bucket`), and answers a chat of someone
 * who no longer matches with `matches: false` (404 when there are no messages; a post 409 `not_matching`).
 */
import type {
  Bucket,
  BucketColour,
  BucketForCandidate,
  BucketMessage,
  BucketNotificationItem,
  BucketRow,
  BucketShare,
} from '../../src/lib/buckets-types';
import type { Dataset } from './data';
import { FROZEN_NOW_MS } from './env';

type Who = 'a' | 'b';

interface StoredBucket {
  id: string;
  name: string;
  colour: BucketColour;
  owner: Who;
  /** candidate id -> added_at */
  members: Array<{ id: string; at: string }>;
  shares: BucketShare[];
  /** A bucket that fills itself: the saved filters, as the API stores them. */
  rule?: string;
  /** The owner lost access, or a saved filter stopped working: nobody is listed. */
  paused?: boolean;
  stale?: 'job' | 'metric' | 'filter' | null;
  /** How many match, when a spec wants more than the invented people (the first-500 line). */
  totalOverride?: { total: number; capped: boolean };
}

interface StoredMessage {
  id: string;
  bucketId: string;
  candidateId: string;
  author: Who;
  mark: 'yes' | 'no' | 'maybe' | null;
  body: string | null;
  at: string;
}

export interface BucketsFixtureState {
  enabled: boolean;
  /** 0228: buckets that fill themselves. */
  auto?: boolean;
  viewer: Who;
  /** A shared viewer sees only the buckets shared to their email, never one of their own. */
  sharedOnly?: boolean;
  /** Candidates an interviewer may not open: the row carries the name and role only. */
  bareIds?: string[];
  buckets: StoredBucket[];
  messages: StoredMessage[];
  /** The last `rule_params` a POST carried, as sent. */
  lastRule?: string;
  /** Message ids each person has seen. */
  seen: Record<Who, string[]>;
  /** Shared-bucket ids each person has opened. */
  opened: Record<Who, string[]>;
  nextId: number;
}

export const BUCKET_PEOPLE: Record<Who, { name: string; email: string }> = {
  a: { name: 'Priya Nair', email: 'priya.nair@example.com' },
  b: { name: 'Rahul Verma', email: 'rahul.verma@example.com' },
};

export const defaultBucketsState = (): BucketsFixtureState => ({
  enabled: false,
  viewer: 'a',
  buckets: [],
  messages: [],
  seen: { a: [], b: [] },
  opened: { a: [], b: [] },
  nextId: 1,
});

/** Turn buckets on for this page's world; `seed` adds two invented buckets with a short chat. */
export function enableBuckets(db: Dataset, seed = false): void {
  db.buckets.enabled = true;
  if (!seed) return;
  const at = (minutesAgo: number) => new Date(FROZEN_NOW_MS - minutesAgo * 60_000).toISOString();
  const [first, second, third] = db.candidates;
  db.buckets.buckets.push(
    {
      id: bucketId(100),
      name: 'Strong on APIs',
      colour: 'terracotta',
      owner: 'a',
      members: [first, second, third].map((c, i) => ({ id: c.id, at: at(600 - i * 30) })),
      shares: [{ id: bucketId(900), email: BUCKET_PEOPLE.b.email, shared_at: at(300), opened: false }],
    },
    {
      id: bucketId(101),
      name: 'Panel picks',
      colour: 'blue',
      owner: 'b',
      members: [first, second].map((c, i) => ({ id: c.id, at: at(900 - i * 30) })),
      shares: [{ id: bucketId(901), email: BUCKET_PEOPLE.a.email, shared_at: at(200), opened: false }],
    },
  );
  db.buckets.messages.push(
    { id: bucketId(500), bucketId: bucketId(100), candidateId: first.id, author: 'b', mark: 'yes', body: 'Clear answers on API design. I would move her on.', at: at(120) },
    { id: bucketId(501), bucketId: bucketId(100), candidateId: first.id, author: 'a', mark: 'maybe', body: 'Agree on the design answers. Unsure about the on-call part.', at: at(90) },
  );
}

/** Add a bucket that fills itself from `rule` (0228), owned by `owner`, shared with the other person when `shared`. */
export function addAutoBucket(
  db: Dataset,
  over: { name: string; rule: string; owner?: Who; shared?: boolean; colour?: BucketColour } & Partial<Pick<StoredBucket, 'paused' | 'stale' | 'totalOverride'>>,
): string {
  const s = db.buckets;
  s.auto = true;
  const owner = over.owner ?? 'a';
  const other: Who = owner === 'a' ? 'b' : 'a';
  const id = bucketId(200 + s.buckets.length);
  s.buckets.push({
    id,
    name: over.name,
    colour: over.colour ?? 'green',
    owner,
    members: [],
    shares: over.shared ? [{ id: bucketId(950 + s.buckets.length), email: BUCKET_PEOPLE[other].email, shared_at: new Date(FROZEN_NOW_MS - 3_600_000).toISOString(), opened: false }] : [],
    rule: over.rule,
    paused: over.paused,
    stale: over.stale ?? null,
    totalOverride: over.totalOverride,
  });
  return id;
}

/** Whoever matches an automatic bucket's saved filters (only `recommendation` and `status` are read here). */
function matchesOf(db: Dataset, b: StoredBucket): string[] {
  if (b.rule === undefined || b.paused || b.stale) return [];
  const rule = new URLSearchParams(b.rule);
  const list = (key: string) => rule.get(key)?.split(',').filter(Boolean) ?? null;
  const recs = list('recommendation');
  const statuses = list('status');
  return db.candidates
    .filter((c) => (recs === null || recs.includes(c.latest_recommendation ?? '')) && (statuses === null || statuses.includes(c.status)))
    .map((c) => c.id);
}
const isAuto = (b: StoredBucket) => b.rule !== undefined;

/** The filters a bucket that fills itself can save (the real API's list); any other key is refused. */
const RULE_KEYS = new Set([
  'status', 'recommendation', 'resume', 'intake', 'arriving', 'assessed', 'role', 'job', 'review', 'rubric', 'ta',
  'group', 'added', 'scored', 'lead',
]);

function bucketId(n: number): string {
  return `b0c4e700-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

type Req = { params: Record<string, string>; query: URLSearchParams; body: Record<string, unknown> | null };
type Res = { status: number; json?: unknown };
type Handler = (req: Req, db: Dataset) => Res;

const ok = (json: unknown): Res => ({ status: 200, json });
const created = (json: unknown): Res => ({ status: 201, json });
const fail = (status: number, code: string): Res => ({ status, json: { error: code } });
const off: Res = { status: 404, json: { error: 'not_found: route' } };
const COLOURS: BucketColour[] = ['terracotta', 'blue', 'green', 'olive', 'violet', 'grey'];

function shapeBucket(state: BucketsFixtureState, b: StoredBucket): Bucket {
  const viewer = state.viewer;
  const mine = b.owner === viewer;
  const mine_share = b.shares.find((s) => s.email === BUCKET_PEOPLE[viewer].email);
  const msgs = state.messages.filter((m) => m.bucketId === b.id);
  const marked = new Set(msgs.filter((m) => m.mark).map((m) => m.candidateId)).size;
  const last = msgs.reduce<string | null>((acc, m) => (acc === null || m.at > acc ? m.at : acc), null);
  return {
    id: b.id,
    name: b.name,
    colour: b.colour,
    kind: isAuto(b) ? 'auto' : 'picked',
    owner_name: BUCKET_PEOPLE[b.owner].name,
    mine,
    size: isAuto(b) ? null : b.members.length,
    marked,
    messages: msgs.length,
    last_message_at: last,
    shared_with: mine ? b.shares.length : null,
    is_new: !mine && !state.opened[viewer].includes(b.id),
    shared_at: mine ? null : mine_share?.shared_at ?? null,
  };
}

/** What the viewer may open: their own, or one shared to their email. */
function visibleTo(state: BucketsFixtureState, b: StoredBucket): boolean {
  const shared = b.shares.some((s) => s.email === BUCKET_PEOPLE[state.viewer].email);
  return state.sharedOnly ? shared && b.owner !== state.viewer : b.owner === state.viewer || shared;
}

/** The Candidates list's bucket filter (0227): the people of one bucket the viewer may open; nobody otherwise. */
export function bucketFilterMembers(db: Dataset, id: string): Set<string> {
  const s = db.buckets;
  const b = s.enabled ? s.buckets.find((x) => x.id === id.toLowerCase()) : undefined;
  return new Set(b && visibleTo(s, b) ? b.members.map((m) => m.id) : []);
}

function rowOf(db: Dataset, state: BucketsFixtureState, b: StoredBucket, member: { id: string; at: string }): BucketRow | null {
  const c = db.candidates.find((x) => x.id === member.id);
  if (!c) return null;
  const msgs = state.messages.filter((m) => m.bucketId === b.id && m.candidateId === c.id);
  const latestByAuthor = new Map<Who, StoredMessage>();
  for (const m of msgs) if (m.mark) latestByAuthor.set(m.author, m);
  const bare = state.bareIds?.includes(c.id) === true;
  const group = c.latest_recommendation ? ({ advance: 'select', hold: 'borderline', reject: 'reject' } as Record<string, string>)[c.latest_recommendation] ?? null : 'in_process';
  return {
    candidate_id: c.id,
    name: c.name,
    role_title: db.roles.find((r) => r.id === c.role_id)?.title ?? null,
    experience_years: bare ? null : c.experience_years,
    recommendation: bare ? null : c.latest_recommendation ?? null,
    score: bare ? null : c.latest_score ?? null,
    status: bare ? null : c.status,
    group: bare ? null : group,
    group_sub: null,
    lead_lane: null,
    added_at: isAuto(b) ? null : member.at,
    created_at: c.created_at,
    pending: false,
    can_open: !bare,
    marks: [...latestByAuthor.values()].map((m) => ({ author_name: BUCKET_PEOPLE[m.author].name, mark: m.mark!, at: m.at })),
    message_count: msgs.length,
  };
}

function notificationsOf(db: Dataset, state: BucketsFixtureState): BucketNotificationItem[] {
  const viewer = state.viewer;
  const items: BucketNotificationItem[] = [];
  for (const b of state.buckets) {
    const share = b.shares.find((s) => s.email === BUCKET_PEOPLE[viewer].email);
    if (b.owner !== viewer && share) {
      items.push({
        key: `shared:${b.id}`,
        kind: 'shared',
        bucket_id: b.id,
        bucket_name: b.name,
        candidate_id: null,
        candidate_name: null,
        actor_name: BUCKET_PEOPLE[b.owner].name,
        count: 1,
        unread: !state.opened[viewer].includes(b.id),
        created_at: share.shared_at,
      });
    }
    if (!visibleTo(state, b)) continue;
    const byCandidate = new Map<string, StoredMessage[]>();
    for (const m of state.messages) {
      if (m.bucketId !== b.id || m.author === viewer) continue;
      byCandidate.set(m.candidateId, [...(byCandidate.get(m.candidateId) ?? []), m]);
    }
    for (const [candidateId, msgs] of byCandidate) {
      const unread = msgs.filter((m) => !state.seen[viewer].includes(m.id));
      const shown = unread.length > 0 ? unread : msgs;
      const last = shown[shown.length - 1];
      items.push({
        key: `message:${b.id}:${candidateId}`,
        kind: 'message',
        bucket_id: b.id,
        bucket_name: b.name,
        candidate_id: candidateId,
        candidate_name: db.candidates.find((c) => c.id === candidateId)?.name ?? null,
        actor_name: BUCKET_PEOPLE[last.author].name,
        count: shown.length,
        unread: unread.length > 0,
        created_at: last.at,
      });
    }
  }
  return items.sort((x, y) => y.created_at.localeCompare(x.created_at)).slice(0, 30);
}

const nowIso = () => new Date(FROZEN_NOW_MS).toISOString();
const nextId = (state: BucketsFixtureState): string => bucketId(1000 + state.nextId++);

/** Routes in the same shape as the router's table. `for-candidate` is first: it must win over `/:id`. */
export function bucketRoutes(): Array<[string, string, Handler]> {
  return [
    ['GET', '/api/buckets', (_r, db) => {
      const s = db.buckets;
      if (!s.enabled) return off;
      const buckets = s.buckets.filter((b) => visibleTo(s, b)).map((b) => shapeBucket(s, b));
      return ok(s.auto ? { buckets, auto: true } : { buckets });
    }],
    ['GET', '/api/buckets/for-candidate/:candidateId', ({ params }, db) => {
      const s = db.buckets;
      if (!s.enabled) return off;
      const has = (b: StoredBucket) => b.members.some((m) => m.id === params.candidateId);
      const talkedOf = (b: StoredBucket) => s.messages.some((m) => m.bucketId === b.id && m.candidateId === params.candidateId);
      const answer: BucketForCandidate = {
        // `mine` is picked buckets only; an automatic one is listed under `visible` only with messages for them.
        mine: s.buckets.filter((b) => b.owner === s.viewer && !isAuto(b)).map((b) => ({ id: b.id, name: b.name, colour: b.colour, in: has(b) })),
        visible: s.buckets
          .filter((b) => visibleTo(s, b) && (isAuto(b) ? talkedOf(b) : has(b)))
          .map((b) => ({ id: b.id, name: b.name, colour: b.colour, owner_name: BUCKET_PEOPLE[b.owner].name, mine: b.owner === s.viewer, messages: s.messages.filter((m) => m.bucketId === b.id && m.candidateId === params.candidateId).length })),
      };
      return ok(answer);
    }],
    ['POST', '/api/buckets', ({ body }, db) => {
      const s = db.buckets;
      if (!s.enabled) return off;
      const name = String(body?.name ?? '').trim();
      if (name.length < 1 || name.length > 60) return fail(422, 'invalid_name');
      if (s.buckets.some((b) => b.owner === s.viewer && b.name.toLowerCase() === name.toLowerCase())) return fail(409, 'name_taken');
      if (typeof body?.rule_params === 'string') {
        if (!s.auto) return fail(400, 'invalid_request');
        if (body.candidate_ids !== undefined) return fail(400, 'invalid_request');
        // As the real API: 400 for an address it cannot read (a repeated key, too long, a NUL); 422 for search
        // text; 422 unsupported_filter for a key that is not one of the filters a bucket can save.
        if (body.rule_params.length > 4096 || body.rule_params.includes('\u0000')) return fail(400, 'invalid_request');
        const rule = new URLSearchParams(body.rule_params);
        const keys = [...rule.keys()];
        if (new Set(keys).size !== keys.length) return fail(400, 'invalid_request');
        if (rule.has('q')) return fail(422, 'invalid_rule');
        const refused = [...new Set(keys.filter((k) => !RULE_KEYS.has(k) && !['page', 'size', 'sort', 'dir'].includes(k)))];
        if (refused.length > 0) return { status: 422, json: { error: 'unsupported_filter', keys: refused } };
        for (const k of ['page', 'size', 'sort', 'dir']) rule.delete(k);
        if ([...rule.keys()].length === 0) return fail(422, 'invalid_rule');
        const colour = COLOURS.includes(body?.colour as BucketColour) ? (body!.colour as BucketColour) : 'terracotta';
        const bucket: StoredBucket = { id: nextId(s), name, colour, owner: s.viewer, members: [], shares: [], rule: rule.toString(), stale: null };
        s.buckets.unshift(bucket);
        s.lastRule = body.rule_params;
        return created({ bucket: shapeBucket(s, bucket), added: 0, skipped: 0 });
      }
      const ids = Array.isArray(body?.candidate_ids) ? (body!.candidate_ids as string[]) : [];
      const known = ids.filter((id) => db.candidates.some((c) => c.id === id));
      const colour = COLOURS.includes(body?.colour as BucketColour) ? (body!.colour as BucketColour) : 'terracotta';
      const bucket: StoredBucket = { id: nextId(s), name, colour, owner: s.viewer, members: known.map((id) => ({ id, at: nowIso() })), shares: [] };
      s.buckets.unshift(bucket);
      return created({ bucket: shapeBucket(s, bucket), added: known.length, skipped: ids.length - known.length });
    }],
    ['PATCH', '/api/buckets/:id', ({ params, body }, db) => {
      const s = db.buckets;
      const b = s.buckets.find((x) => x.id === params.id && x.owner === s.viewer);
      if (!s.enabled || !b) return fail(404, 'not_found');
      if (typeof body?.name === 'string') {
        const name = body.name.trim();
        if (name.length < 1 || name.length > 60) return fail(422, 'invalid_name');
        if (s.buckets.some((x) => x.id !== b.id && x.owner === s.viewer && x.name.toLowerCase() === name.toLowerCase())) return fail(409, 'name_taken');
        b.name = name;
      }
      if (COLOURS.includes(body?.colour as BucketColour)) b.colour = body!.colour as BucketColour;
      return ok({ bucket: shapeBucket(s, b) });
    }],
    ['DELETE', '/api/buckets/:id', ({ params }, db) => {
      const s = db.buckets;
      const at = s.buckets.findIndex((x) => x.id === params.id && x.owner === s.viewer);
      if (!s.enabled || at < 0) return fail(404, 'not_found');
      s.buckets.splice(at, 1);
      return ok({ ok: true });
    }],
    ['POST', '/api/buckets/:id/members', ({ params, body }, db) => {
      const s = db.buckets;
      const b = s.buckets.find((x) => x.id === params.id && x.owner === s.viewer);
      if (!s.enabled || !b) return fail(404, 'not_found');
      if (isAuto(b)) return fail(422, 'auto_bucket');
      const rawAdd = (body?.add as string[] | undefined) ?? [];
      const add = rawAdd.filter((id) => db.candidates.some((c) => c.id === id));
      let added = 0;
      for (const id of add) if (!b.members.some((m) => m.id === id)) { b.members.push({ id, at: nowIso() }); added += 1; }
      const remove = new Set((body?.remove as string[] | undefined) ?? []);
      const before = b.members.length;
      b.members = b.members.filter((m) => !remove.has(m.id));
      return ok({ added, removed: before - b.members.length, skipped: rawAdd.length - add.length, size: b.members.length });
    }],
    ['POST', '/api/buckets/:id/move', ({ params, body }, db) => {
      const s = db.buckets;
      const from = s.buckets.find((x) => x.id === params.id && x.owner === s.viewer);
      const to = s.buckets.find((x) => x.id === body?.to && x.owner === s.viewer);
      if (!s.enabled || !from || !to) return fail(404, 'not_found');
      if (from.id === to.id) return fail(422, 'same_bucket');
      if (isAuto(from) || isAuto(to)) return fail(422, 'auto_bucket');
      const ids = new Set((body?.candidate_ids as string[] | undefined) ?? []);
      const moving = from.members.filter((m) => ids.has(m.id));
      from.members = from.members.filter((m) => !ids.has(m.id));
      for (const m of moving) if (!to.members.some((x) => x.id === m.id)) to.members.push({ id: m.id, at: nowIso() });
      return ok({ moved: moving.length, skipped: ids.size - moving.length, size_from: from.members.length, size_to: to.members.length });
    }],
    ['GET', '/api/buckets/:id/candidates/:candidateId/messages', ({ params }, db) => {
      const s = db.buckets;
      const b = s.buckets.find((x) => x.id === params.id);
      if (!s.enabled || !b || !visibleTo(s, b)) return fail(404, 'not_found');
      const msgs = s.messages.filter((m) => m.bucketId === b.id && m.candidateId === params.candidateId);
      const matches = isAuto(b) ? matchesOf(db, b).includes(params.candidateId) : true;
      if (!matches && msgs.length === 0) return fail(404, 'not_found');
      for (const m of msgs) if (m.author !== s.viewer && !s.seen[s.viewer].includes(m.id)) s.seen[s.viewer].push(m.id);
      const out: BucketMessage[] = msgs.map((m) => ({ id: m.id, author_name: BUCKET_PEOPLE[m.author].name, mine: m.author === s.viewer, mark: m.mark, body: m.body, created_at: m.at }));
      return ok({ messages: out, can_post: matches, matches });
    }],
    ['POST', '/api/buckets/:id/candidates/:candidateId/messages', ({ params, body }, db) => {
      const s = db.buckets;
      const b = s.buckets.find((x) => x.id === params.id);
      if (!s.enabled || !b || !visibleTo(s, b)) return fail(404, 'not_found');
      if (isAuto(b) && !matchesOf(db, b).includes(params.candidateId)) return fail(409, 'not_matching');
      const text = typeof body?.body === 'string' ? body.body.trim() : null;
      const mark = (['yes', 'no', 'maybe'] as const).find((m) => m === body?.mark) ?? null;
      if (!text && !mark) return fail(422, 'empty_message');
      const m: StoredMessage = { id: nextId(s), bucketId: b.id, candidateId: params.candidateId, author: s.viewer, mark, body: text || null, at: nowIso() };
      s.messages.push(m);
      return created({ message: { id: m.id, author_name: BUCKET_PEOPLE[m.author].name, mine: true, mark: m.mark, body: m.body, created_at: m.at } });
    }],
    ['POST', '/api/buckets/:id/shares', ({ params, body }, db) => {
      const s = db.buckets;
      const b = s.buckets.find((x) => x.id === params.id && x.owner === s.viewer);
      if (!s.enabled || !b) return fail(404, 'not_found');
      const email = String(body?.email ?? '').trim().toLowerCase();
      if (!/^[^@\s]+@example\.com$/.test(email)) return fail(422, 'invalid_email');
      if (email === BUCKET_PEOPLE[s.viewer].email) return fail(422, 'cannot_share_with_self');
      if (b.shares.some((x) => x.email === email)) return fail(409, 'already_shared');
      const share: BucketShare = { id: nextId(s), email, shared_at: nowIso(), opened: false };
      b.shares.push(share);
      return created({ share });
    }],
    ['DELETE', '/api/buckets/:id/shares/:shareId', ({ params }, db) => {
      const s = db.buckets;
      const b = s.buckets.find((x) => x.id === params.id && x.owner === s.viewer);
      if (!s.enabled || !b) return fail(404, 'not_found');
      b.shares = b.shares.filter((x) => x.id !== params.shareId);
      return ok({ ok: true });
    }],
    ['GET', '/api/buckets/:id', ({ params }, db) => {
      const s = db.buckets;
      const b = s.buckets.find((x) => x.id === params.id);
      if (!s.enabled || !b || !visibleTo(s, b)) return fail(404, 'not_found');
      if (b.owner !== s.viewer) {
        if (!s.opened[s.viewer].includes(b.id)) s.opened[s.viewer].push(b.id);
        const share = b.shares.find((x) => x.email === BUCKET_PEOPLE[s.viewer].email);
        if (share) share.opened = true;
      }
      if (isAuto(b)) {
        const ids = matchesOf(db, b);
        const rows = ids.slice(0, 500).map((id) => rowOf(db, s, b, { id, at: nowIso() })).filter((r): r is BucketRow => r !== null);
        const total = b.totalOverride && ids.length > 0 ? b.totalOverride : { total: ids.length, capped: false };
        const nobody = b.paused === true || (b.stale ?? null) !== null;
        return ok({
          bucket: shapeBucket(s, b),
          rows,
          shares: b.owner === s.viewer ? b.shares : null,
          // Paused or stale: nobody is listed and the count is not known (the real API's null).
          total: nobody ? null : total.total,
          total_capped: nobody ? false : total.capped,
          paused: b.paused === true,
          stale: b.stale ?? null,
          facts_as_of: b.paused || b.stale ? null : nowIso(),
          rule_params: b.owner === s.viewer ? b.rule : null,
        });
      }
      const rows = [...b.members].reverse().map((m) => rowOf(db, s, b, m)).filter((r): r is BucketRow => r !== null);
      // A picked bucket carries the same fields as the real API, empty.
      return ok({
        bucket: shapeBucket(s, b),
        rows,
        shares: b.owner === s.viewer ? b.shares : null,
        total: null,
        total_capped: false,
        paused: false,
        stale: null,
        facts_as_of: null,
        rule_params: null,
      });
    }],
    ['GET', '/api/bucket-notifications', (_r, db) => {
      const s = db.buckets;
      if (!s.enabled) return off;
      const items = notificationsOf(db, s);
      return ok({ unread: Math.min(99, items.filter((i) => i.unread).length), items });
    }],
    ['POST', '/api/bucket-notifications/seen', ({ body }, db) => {
      const s = db.buckets;
      if (!s.enabled) return off;
      const viewer = s.viewer;
      for (const b of s.buckets) {
        if (!visibleTo(s, b)) continue;
        const all = body?.all === true;
        if (!all && body?.bucket_id !== b.id) continue;
        if (b.owner !== viewer && !s.opened[viewer].includes(b.id)) s.opened[viewer].push(b.id);
        for (const m of s.messages) {
          if (m.bucketId !== b.id || m.author === viewer) continue;
          if (typeof body?.candidate_id === 'string' && body.candidate_id !== m.candidateId) continue;
          if (!s.seen[viewer].includes(m.id)) s.seen[viewer].push(m.id);
        }
      }
      return ok({ unread: notificationsOf(db, s).filter((i) => i.unread).length });
    }],
  ];
}
