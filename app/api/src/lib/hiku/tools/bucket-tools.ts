/**
 * Ask Hiku and candidate buckets (owner, 2026-12-19: "isnt hiku an actual copilot and is supposed to help in
 * works like these?"). A bucket is a person's own saved set of candidates on the Candidates page
 * (routes/buckets.ts). Three tools, all through the product's own routes with the user's own token (never a
 * table), so the route and the database decide what this user may do:
 *
 *   bucket.list              read, `reads`: GET /api/buckets, the user's own buckets and those shared with them.
 *   bucket.create            live, `buckets`: POST /api/buckets, a new bucket of the user's own, optionally with
 *                            candidates (up to the route's own 500).
 *   bucket.add_candidates    live, `buckets`: POST /api/buckets/:id/members with `add` only, to a bucket the user owns.
 *
 * The two writes change something in the product, so they are `live` tools like every other write that needs the
 * user's click: the model proposes, the server builds ONE card per bucket action (never one per candidate), a
 * person clicks Confirm, confirm.ts writes the change-log row and calls the handler, then the bucket is read
 * back. They are on HIKU_BUCKETS_ENABLED (off by default).
 *
 * What stays impossible through Hiku, by construction (a test lists the only route templates this file may call):
 * sharing by e-mail, removing members, renaming, recolouring, archiving, moving candidates, posting marks or
 * messages. A bucket changes nothing in Ashby, on a scorecard or on a verdict.
 */

import { z } from 'zod';
import type { HikuRouteClient, HikuRouteSpec } from '../route-client.js';
import { UUID_PARAM_RE } from '../route-client.js';
import type { HikuVerifyCheckResult, HikuVerifySpec } from '../verify.js';
import { mArr, mObj, mUuid } from './monitor-shapers.js';
import type { HikuHandlerResult, HikuLivePreview, HikuPreviewRefusal, HikuShapedResult, HikuToolContext, HikuToolDefinition } from './registry.js';

/** The ONLY routes these tools may call. */
export const HIKU_BUCKET_ROUTES = Object.freeze({
  list: { method: 'GET', template: '/api/buckets', params: {} },
  create: { method: 'POST', template: '/api/buckets', params: {} },
  addMembers: { method: 'POST', template: '/api/buckets/:id/members', params: { id: 'uuid' } },
} as const satisfies Record<string, HikuRouteSpec>);
export const HIKU_BUCKET_ROUTE_LIST: readonly HikuRouteSpec[] = Object.freeze(Object.values(HIKU_BUCKET_ROUTES));

/** The route's own limits (schemas/buckets.ts: name at most 200 characters, at most 500 candidate ids). */
export const BUCKET_NAME_MAX = 200;
export const BUCKET_CANDIDATES_MAX = 500;

export interface HikuBucketToolDeps {
  routes: Pick<HikuRouteClient, 'call'>;
}

/** The fixed sentences of the cards and notices (server text; never model text). */
export const HIKU_BUCKET_TEXT = Object.freeze({
  createTitle: 'Create a bucket',
  addTitle: 'Add to a bucket',
  createLabel: 'Create bucket',
  addLabel: 'Add candidates',
  checkWhere: 'the Candidates page',
  line: 'A bucket is your own saved list of candidates on the Candidates page. Nothing changes in Ashby or on any scorecard.',
  previewFailed: 'I could not check your buckets just now, so nothing was changed. Try again in a minute.',
  nameTaken: 'You already have a bucket with that name, so I made nothing. Pick another name.',
  notFound: 'I cannot find that bucket among yours, so nothing was changed.',
  notOwner: 'That bucket is not yours, so I cannot add to it. Make a bucket of your own, or ask its owner.',
  unknown: 'I could not tell whether that went through. I will not do it again; look at your buckets on the Candidates page before asking again.',
  failed: 'That did not go through, so nothing was changed. The name may be taken, the bucket may be full or not yours, or it may be gone.',
  expired: 'That card expired, so nothing was changed.',
  refused: 'Nothing was changed in your buckets.',
  mismatch: 'Hiku saved it, but {field} is not what was asked for. Look at the bucket on the Candidates page.',
  unavailable: 'The change went through, but I could not read the bucket back. Look at it on the Candidates page before asking again.',
});

const idList = z.array(z.string().length(36).regex(UUID_PARAM_RE)).max(BUCKET_CANDIDATES_MAX);

const createInput = z.object({
  name: z.string().trim().min(1).max(BUCKET_NAME_MAX).refine((v) => !v.includes('\u0000'), 'no NUL'),
  candidate_ids: idList.optional(),
}).strict();
type CreateArgs = z.infer<typeof createInput>;

const addInput = z.object({
  bucket_id: z.string().length(36).regex(UUID_PARAM_RE),
  candidate_ids: idList.min(1),
}).strict();
type AddArgs = z.infer<typeof addInput>;

const listInput = z.object({}).strict();

type Rec = Record<string, unknown>;
const STAFF = ['admin', 'interviewer'] as const;

/** One bucket as the list route returns it (plain data: no candidate text, no e-mail). */
interface BucketRow {
  id: string;
  name: string;
  size: number;
  mine: boolean;
  kind: string | null;
  colour: string | null;
  ownerName: string | null;
  sharedWith: number | null;
}

function rows(raw: unknown): BucketRow[] | null {
  const list = mObj(raw)?.buckets;
  if (!Array.isArray(list)) return null;
  return mArr(list, 500).flatMap((b) => {
    const o = mObj(b);
    const id = mUuid(o?.id);
    if (!o || !id || typeof o.name !== 'string') return [];
    return [{
      id, name: o.name, size: typeof o.size === 'number' && Number.isFinite(o.size) ? o.size : 0, mine: o.mine === true,
      kind: typeof o.kind === 'string' ? o.kind : null, colour: typeof o.colour === 'string' ? o.colour : null,
      ownerName: typeof o.owner_name === 'string' ? o.owner_name : null, sharedWith: typeof o.shared_with === 'number' ? o.shared_with : null,
    }];
  });
}

const uniqueIds = (ids: readonly string[] | undefined): string[] => [...new Set((ids ?? []).map((i) => i.toLowerCase()))];
const countText = (n: number): string => `${n} candidate${n === 1 ? '' : 's'}`;
const rec = (v: unknown): Rec => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : {});

function refuse(code: string, notice: string, done?: boolean): HikuPreviewRefusal {
  return { status: 'failed', code, notice, ...(done ? { done: true } : {}) };
}

export function createBucketTools(deps: HikuBucketToolDeps): HikuToolDefinition[] {
  const R = HIKU_BUCKET_ROUTES;
  const T = HIKU_BUCKET_TEXT;
  const readList = async (ctx: HikuToolContext): Promise<{ ok: true; rows: BucketRow[] } | { ok: false; stop: HikuHandlerResult | null }> => {
    const a = await deps.routes.call(R.list.method, R.list.template, {}, undefined, ctx);
    if (a.status === 'rate_limited' || (a.status === 'failed' && a.code === 'loopback_limit')) return { ok: false, stop: a };
    if (a.status !== 'ok') return { ok: false, stop: null };
    const r = rows(a.raw);
    return r ? { ok: true, rows: r } : { ok: false, stop: null };
  };

  // ── previews (no side effect: one read of the user's own list) ─────────────

  async function previewCreate(args: CreateArgs, ctx: HikuToolContext): Promise<HikuLivePreview | HikuPreviewRefusal> {
    const list = await readList(ctx);
    if (!list.ok) return refuse(list.stop?.status === 'failed' ? list.stop.code : 'check_unavailable', T.previewFailed);
    const wanted = args.name.trim().toLowerCase();
    if (list.rows.some((b) => b.mine && b.name.trim().toLowerCase() === wanted)) return refuse('name_taken', T.nameTaken);
    const ids = uniqueIds(args.candidate_ids);
    const material = { bucket_name: args.name.trim(), candidate_count: ids.length, name_free: true };
    return {
      preview: {
        title: T.createTitle,
        facts: [{ label: 'Bucket', value: args.name.trim() }, { label: 'Candidates', value: countText(ids.length) }],
        lines: [T.line],
        change_log: { target_name: args.name.trim(), before: 'No such bucket', after: `Created with ${countText(ids.length)}` },
        ...material,
      },
      material,
    };
  }

  async function previewAdd(args: AddArgs, ctx: HikuToolContext): Promise<HikuLivePreview | HikuPreviewRefusal> {
    const list = await readList(ctx);
    if (!list.ok) return refuse(list.stop?.status === 'failed' ? list.stop.code : 'check_unavailable', T.previewFailed);
    const b = list.rows.find((x) => x.id === args.bucket_id.toLowerCase());
    if (!b) return refuse('bucket_not_found', T.notFound);
    if (!b.mine) return refuse('not_owner', T.notOwner);
    const ids = uniqueIds(args.candidate_ids);
    const material = { bucket_id: b.id, bucket_name: b.name, size_before: b.size, adding: ids.length };
    return {
      preview: {
        title: T.addTitle,
        facts: [{ label: 'Bucket', value: b.name }, { label: 'Holds now', value: countText(b.size) }, { label: 'Adding', value: countText(ids.length) }],
        lines: [T.line, 'Candidates already in it are skipped.'],
        change_log: { target_id: b.id, target_name: b.name, before: countText(b.size), after: `Adds up to ${countText(ids.length)}` },
        ...material,
      },
      material,
    };
  }

  // ── read-backs ─────────────────────────────────────────────────────────────

  const unavailable = (name: string): HikuVerifyCheckResult[] => [{ name, outcome: 'unavailable' }];

  const createVerify: HikuVerifySpec<CreateArgs> = {
    name: 'the bucket read-back',
    reads: 1,
    mismatchTemplate: T.mismatch,
    unavailableTemplate: T.unavailable,
    async run({ args, raw, ctx, mode }) {
      const list = await readList(ctx);
      if (!list.ok) return unavailable('the bucket read-back');
      const id = mUuid(mObj(mObj(raw)?.bucket)?.id);
      const wanted = args.name.trim().toLowerCase();
      const b = id ? list.rows.find((x) => x.id === id) : list.rows.find((x) => x.mine && x.name.trim().toLowerCase() === wanted);
      if (!b) return [{ name: 'bucket', outcome: 'different', field: 'the new bucket' }];
      if (mode === 'reconcile') return [{ name: 'bucket', outcome: 'ok' }];
      const added = mObj(raw)?.added;
      return typeof added === 'number' && added !== b.size ? [{ name: 'size', outcome: 'different', field: 'the number of candidates in it' }] : [{ name: 'bucket', outcome: 'ok' }];
    },
  };

  const addVerify: HikuVerifySpec<AddArgs> = {
    name: 'the bucket read-back',
    reads: 1,
    mismatchTemplate: T.mismatch,
    unavailableTemplate: T.unavailable,
    async run({ args, raw, ctx, mode }) {
      // Without the handler's answer (a reconcile) there is nothing to compare the size with: stay "unclear".
      if (mode === 'reconcile') return unavailable('the bucket read-back');
      const list = await readList(ctx);
      if (!list.ok) return unavailable('the bucket read-back');
      const b = list.rows.find((x) => x.id === args.bucket_id.toLowerCase());
      if (!b) return [{ name: 'bucket', outcome: 'different', field: 'the bucket' }];
      const size = mObj(raw)?.size;
      return typeof size === 'number' && size !== b.size ? [{ name: 'size', outcome: 'different', field: 'the number of candidates in it' }] : [{ name: 'bucket', outcome: 'ok' }];
    },
  };

  /** A write route's answer: a 4xx is a definite "nothing changed"; a transport or 5xx answer stays unclear (R45). */
  const writeResult = (answer: HikuHandlerResult): HikuHandlerResult => answer;

  return [
    {
      name: 'bucket.list',
      class: 'read',
      roles: STAFF,
      capability: 'reads',
      description:
        "The user's own candidate buckets and those shared with them (a bucket is a saved set of candidates on the Candidates page): for each its id, how many candidates it holds, whether the user owns it (mine) and who shares it. Names come as untrusted text. Use it to find the bucket_id to add to, or to check a name is free.",
      input: listInput,
      label: 'Reading your buckets',
      handler: (_args, ctx) => deps.routes.call(R.list.method, R.list.template, {}, undefined, ctx),
      shaper: (raw) => shapeBucketList(raw),
    },
    {
      name: 'bucket.create',
      class: 'live',
      roles: STAFF,
      capability: 'buckets',
      description:
        `Creates ONE new bucket of the user's own (a saved set of candidates on the Candidates page) with a name (at most ${BUCKET_NAME_MAX} characters) and, optionally, candidate_ids (from cand: references, at most ${BUCKET_CANDIDATES_MAX}): ALL the candidates for this bucket in one call, never one call per candidate. Only when the user asked for it. Needs the user to confirm ONE card the server builds; you get awaiting_confirmation and must stop. Never say the bucket exists unless the result says executed and verified. Hiku cannot share, rename, empty, move or archive a bucket: the user does that on the Candidates page. A bucket changes nothing in Ashby or on a scorecard.`,
      input: createInput,
      label: 'Creating a bucket',
      materialFields: ['bucket_name', 'candidate_count', 'name_free'],
      confirmLabel: T.createLabel,
      claimKinds: ['bucket'],
      checkWhere: T.checkWhere,
      previewFailedNotice: T.previewFailed,
      unknownNotice: T.unknown,
      failedNotice: T.failed,
      expiredNotice: T.expired,
      refusedNotice: T.refused,
      // The name is free text of the user's: stored as its length, never as text (R51).
      storedArgsOf: (args: unknown) => {
        const a = rec(args);
        return { name: { chars: typeof a.name === 'string' ? a.name.length : 0 }, candidate_ids: Array.isArray(a.candidate_ids) ? a.candidate_ids.length : 0 };
      },
      preview: previewCreate,
      handler: async (args: CreateArgs, ctx) => {
        const ids = uniqueIds(args.candidate_ids);
        return writeResult(await deps.routes.call(R.create.method, R.create.template, {}, { name: args.name.trim(), ...(ids.length > 0 ? { candidate_ids: ids } : {}) }, ctx));
      },
      shaper: (raw, args) => {
        const r = rec(raw);
        const b = rec(r.bucket);
        return { data: { created: true, name: (args as CreateArgs).name.trim(), bucket_id: mUuid(b.id), added: typeof r.added === 'number' ? r.added : 0, skipped: typeof r.skipped === 'number' ? r.skipped : 0 } };
      },
      verify: createVerify,
    },
    {
      name: 'bucket.add_candidates',
      class: 'live',
      roles: STAFF,
      capability: 'buckets',
      description:
        `Adds candidates (candidate_ids from cand: references, 1 to ${BUCKET_CANDIDATES_MAX}) to a bucket the user OWNS (bucket_id from bucket.list): ALL of them in one call, never one call per candidate. Add only: Hiku never removes anyone from a bucket. Candidates already in it are skipped. Only when the user asked for it. Needs the user to confirm ONE card the server builds; you get awaiting_confirmation and must stop. Never say they were added unless the result says executed and verified.`,
      input: addInput,
      label: 'Adding to a bucket',
      materialFields: ['bucket_id', 'bucket_name', 'size_before', 'adding'],
      confirmLabel: T.addLabel,
      claimKinds: ['bucket'],
      checkWhere: T.checkWhere,
      previewFailedNotice: T.previewFailed,
      unknownNotice: T.unknown,
      failedNotice: T.failed,
      expiredNotice: T.expired,
      refusedNotice: T.refused,
      storedArgsOf: (args: unknown) => {
        const a = rec(args);
        return { bucket_id: a.bucket_id, candidate_ids: Array.isArray(a.candidate_ids) ? a.candidate_ids.length : 0 };
      },
      preview: previewAdd,
      // Add only: the body never carries `remove`.
      handler: async (args: AddArgs, ctx) => writeResult(await deps.routes.call(R.addMembers.method, R.addMembers.template, { id: args.bucket_id.toLowerCase() }, { add: uniqueIds(args.candidate_ids) }, ctx)),
      shaper: (raw) => {
        const r = rec(raw);
        return { data: { added: typeof r.added === 'number' ? r.added : 0, skipped: typeof r.skipped === 'number' ? r.skipped : 0, now_holds: typeof r.size === 'number' ? r.size : null } };
      },
      verify: addVerify,
    },
  ];
}

/** The list for the model: structured fields as data; the names (written by their owners) as untrusted text. */
export function shapeBucketList(raw: unknown): HikuShapedResult {
  const list = rows(raw) ?? [];
  const shown = list.slice(0, 100);
  return {
    data: {
      count: list.length,
      buckets: shown.map((b, i) => ({ ref: `bucket_${i + 1}`, bucket_id: b.id, size: b.size, mine: b.mine, kind: b.kind, colour: b.colour, shared_with: b.sharedWith })),
      more: list.length > shown.length,
    },
    ...(shown.length > 0 ? { untrusted: [{ source: 'database_text', text: shown.map((b, i) => `bucket_${i + 1}: ${b.name.replace(/\s+/g, ' ').slice(0, 200)}${b.mine ? '' : ` (shared by ${(b.ownerName ?? 'a colleague').replace(/\s+/g, ' ').slice(0, 80)})`}`).join('\n') }] } : {}),
  };
}
