/**
 * Ask Hiku and candidate buckets (owner, 2026-12-19: "isnt hiku an actual copilot and is supposed to help in
 * works like these?"). A bucket is a person's own saved set of candidates on the Candidates page
 * (routes/buckets.ts). Three tools, all through the product's own routes with the user's own token (never a
 * table), so the route and the database decide what this user may do:
 *
 *   bucket.list              read, `reads`: GET /api/buckets, the user's own buckets and those shared with them.
 *   bucket.create            live, `buckets`: POST /api/buckets, a new bucket of the user's own, optionally with
 *                            candidates (at most 500 in the call).
 *   bucket.add_candidates    live, `buckets`: POST /api/buckets/:id/members with `add` only, to a bucket the user owns.
 *
 * The two writes change something in the product, so they are `live` tools like every other write that needs the
 * user's click: the model proposes, the server builds ONE card per bucket action (never one per candidate), naming
 * up to 10 of the candidates, a person clicks Confirm, confirm.ts writes the change-log row and calls the handler,
 * then the bucket is read back. They are on HIKU_BUCKETS_ENABLED (off by default).
 *
 * The database's own limits are the tool's (migration 0225): a name of 1 to 60 characters with no control
 * characters, no two buckets of one owner with the same name (case ignored), at most 100 buckets per owner and 500
 * candidates per bucket. The route's refusal reasons arrive as their own codes (`reasonOnError`) and each has its own
 * plain sentence.
 *
 * What stays impossible through Hiku, by construction: the route client's closed list holds only the three bucket
 * routes below (a test asserts it), so sharing by e-mail, removing members, renaming, recolouring, archiving, moving
 * candidates, posting marks or messages cannot be reached. A bucket changes nothing in Ashby, on a scorecard or on a
 * verdict.
 */

import { z } from 'zod';
import type { HikuRouteClient, HikuRouteSpec } from '../route-client.js';
import { UUID_PARAM_RE } from '../route-client.js';
import type { HikuVerifyCheckResult, HikuVerifySpec } from '../verify.js';
import { mArr, mObj, mUuid } from './monitor-shapers.js';
import { HIKU_MONITOR_ROUTES } from './monitor-tools.js';
import { personName } from './person-text.js';
import type { HikuHandlerResult, HikuLivePreview, HikuPreviewRefusal, HikuShapedResult, HikuToolContext, HikuToolDefinition } from './registry.js';

/** The bucket routes (each answers its refusal reason, `reasonOnError`). The ONLY ones Hiku's route client holds. */
export const HIKU_BUCKET_ROUTES = Object.freeze({
  list: { method: 'GET', template: '/api/buckets', params: {}, reasonOnError: true },
  create: { method: 'POST', template: '/api/buckets', params: {}, reasonOnError: true },
  addMembers: { method: 'POST', template: '/api/buckets/:id/members', params: { id: 'uuid' }, reasonOnError: true },
} as const satisfies Record<string, HikuRouteSpec>);
export const HIKU_BUCKET_ROUTE_LIST: readonly HikuRouteSpec[] = Object.freeze(Object.values(HIKU_BUCKET_ROUTES));

/** The candidate read the card's names come from (one candidate; the same read candidate.brief starts from). */
const CANDIDATE_GET = HIKU_MONITOR_ROUTES.candidateGet;

/** The database's limits (migration 0225 `candidate_bucket_create`, `chk_candidate_buckets_name`, `edit_members`). */
export const BUCKET_NAME_MAX = 60;
export const BUCKETS_PER_USER_MAX = 100;
export const BUCKET_CANDIDATES_MAX = 500;
/** The card names this many candidates and counts the rest. */
export const BUCKET_CARD_NAMES = 10;

/** The database's name rule: 1 to 60 characters (code points), already trimmed, no control characters. */
export function bucketNameOk(name: string): boolean {
  if (name !== name.trim()) return false;
  const length = Array.from(name).length;
  return length >= 1 && length <= BUCKET_NAME_MAX && !/[\u0000-\u001F\u007F-\u009F]/.test(name);
}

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
  skipLine: 'Candidates you cannot see, and ones already in the bucket, are skipped.',
  previewFailed: 'I could not check your buckets just now, so nothing was changed. Try again in a minute.',
  nameTaken: 'You already have a bucket with that name, so I made nothing. Pick another name.',
  invalidName: 'That name is not allowed: a bucket name is 1 to 60 characters with no control characters. Nothing was made.',
  bucketLimit: 'You already have 100 buckets, the most one person can have, so nothing was made. Archive one on the Candidates page first.',
  bucketFull: 'That bucket would go over 500 candidates, the most it can hold, so nothing was added.',
  autoBucket: 'That bucket fills itself from its filters, so candidates cannot be added to it by hand. Nothing was changed.',
  notFound: 'I cannot find that bucket among yours, so nothing was changed.',
  notOwner: 'That bucket is not yours, so I cannot add to it. Make a bucket of your own, or ask its owner.',
  forbidden: 'Your login cannot change buckets (a shared view cannot), so nothing was changed.',
  nothingAdded: 'Nothing was added: those candidates were already in the bucket, or you cannot see them. The bucket is unchanged.',
  rejected: 'The bucket service did not accept that, so nothing was changed.',
  unknown: 'I could not tell whether that went through. I will not do it again; look at your buckets on the Candidates page before asking again.',
  giveUp: 'I could not confirm whether that went through. Check the bucket on the Candidates page; I will not do it again.',
  failed: 'That did not go through, so nothing was changed. The bucket may be full or not yours, or it may be gone.',
  expired: 'That card expired, so nothing was changed.',
  refused: 'Nothing was changed in your buckets.',
  mismatch: 'Hiku saved it, but {field} is not what was asked for. Look at the bucket on the Candidates page.',
  unavailable: 'The change went through, but I could not read the bucket back. Look at it on the Candidates page before asking again.',
});

/** Each route reason (and the handler's own) with its plain sentence. */
export const HIKU_BUCKET_FAILURES: Readonly<Record<string, string>> = Object.freeze({
  invalid_name: HIKU_BUCKET_TEXT.invalidName,
  bucket_limit: HIKU_BUCKET_TEXT.bucketLimit,
  name_taken: HIKU_BUCKET_TEXT.nameTaken,
  bucket_full: HIKU_BUCKET_TEXT.bucketFull,
  auto_bucket: HIKU_BUCKET_TEXT.autoBucket,
  not_found: HIKU_BUCKET_TEXT.notFound,
  forbidden: HIKU_BUCKET_TEXT.forbidden,
  nothing_added: HIKU_BUCKET_TEXT.nothingAdded,
  invalid_request: HIKU_BUCKET_TEXT.rejected,
});

const idList = z.array(z.string().length(36).regex(UUID_PARAM_RE)).max(BUCKET_CANDIDATES_MAX);

const createInput = z.object({
  name: z.string().trim().refine(bucketNameOk, `a name of 1 to ${BUCKET_NAME_MAX} characters with no control characters`),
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
  /** null for a bucket that fills itself (0228): it is not counted on the list. */
  size: number | null;
  mine: boolean;
  kind: string | null;
  colour: string | null;
  ownerName: string | null;
  sharedWith: number | null;
}

function rows(raw: unknown): BucketRow[] | null {
  const list = mObj(raw)?.buckets;
  if (!Array.isArray(list)) return null;
  return mArr(list, 1_000).flatMap((b) => {
    const o = mObj(b);
    const id = mUuid(o?.id);
    if (!o || !id || typeof o.name !== 'string') return [];
    return [{
      id, name: o.name, size: typeof o.size === 'number' && Number.isFinite(o.size) ? o.size : null, mine: o.mine === true,
      kind: typeof o.kind === 'string' ? o.kind : null, colour: typeof o.colour === 'string' ? o.colour : null,
      ownerName: typeof o.owner_name === 'string' ? o.owner_name : null, sharedWith: typeof o.shared_with === 'number' ? o.shared_with : null,
    }];
  });
}

const uniqueIds = (ids: readonly string[] | undefined): string[] => [...new Set((ids ?? []).map((i) => i.toLowerCase()))];
const countText = (n: number): string => `${n} candidate${n === 1 ? '' : 's'}`;
const rec = (v: unknown): Rec => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : {});
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);

function refuse(code: string, notice: string): HikuPreviewRefusal {
  return { status: 'failed', code, notice };
}

/** What a write really did, from the route's answer and what was asked (never negative). */
function tally(raw: unknown, requested: number): { added: number; skipped: number; present: number; size: number | null } {
  const r = rec(raw);
  const added = num(r.added);
  const skipped = num(r.skipped);
  return { added, skipped, present: Math.max(0, requested - added - skipped), size: typeof r.size === 'number' ? r.size : null };
}

export function createBucketTools(deps: HikuBucketToolDeps): HikuToolDefinition[] {
  const R = HIKU_BUCKET_ROUTES;
  const T = HIKU_BUCKET_TEXT;
  const isStop = (a: HikuHandlerResult): boolean => a.status === 'rate_limited' || (a.status === 'failed' && a.code === 'loopback_limit');

  const readList = async (ctx: HikuToolContext): Promise<{ ok: true; rows: BucketRow[] } | { ok: false; stop: HikuHandlerResult | null }> => {
    const a = await deps.routes.call(R.list.method, R.list.template, {}, undefined, ctx);
    if (isStop(a)) return { ok: false, stop: a };
    if (a.status !== 'ok') return { ok: false, stop: null };
    const r = rows(a.raw);
    return r ? { ok: true, rows: r } : { ok: false, stop: null };
  };

  /**
   * The names the card shows: the first 10 candidates, each through the product's own candidate read with the user's
   * token (at most 10 lookups; the rest are only counted). A candidate the user cannot see is left off the list (the
   * bucket would skip them too).
   */
  const nameList = async (ids: readonly string[], ctx: HikuToolContext): Promise<{ ok: true; text: string | null } | { ok: false; stop: HikuHandlerResult }> => {
    const first = ids.slice(0, BUCKET_CARD_NAMES);
    const found = await Promise.all(first.map((id) => deps.routes.call(CANDIDATE_GET.method, CANDIDATE_GET.template, { id }, undefined, ctx)));
    const stop = found.find(isStop);
    if (stop) return { ok: false, stop };
    const names = found.flatMap((a) => {
      if (a.status !== 'ok') return [];
      const n = personName(mObj(mObj(a.raw)?.candidate)?.name);
      return [n.name ?? 'a candidate'];
    });
    const more = ids.length - first.length;
    if (names.length === 0 && more === 0) return { ok: true, text: null };
    return { ok: true, text: `${names.join(', ')}${more > 0 ? `${names.length > 0 ? ' ' : ''}and ${more} more` : ''}`.trim() };
  };

  // ── previews (no side effect: reads only) ──────────────────────────────────

  async function previewCreate(args: CreateArgs, ctx: HikuToolContext): Promise<HikuLivePreview | HikuPreviewRefusal> {
    const list = await readList(ctx);
    if (!list.ok) return refuse(list.stop?.status === 'failed' ? list.stop.code : 'check_unavailable', T.previewFailed);
    const mine = list.rows.filter((b) => b.mine);
    const wanted = args.name.trim().toLowerCase();
    if (mine.some((b) => b.name.trim().toLowerCase() === wanted)) return refuse('name_taken', T.nameTaken);
    if (mine.length >= BUCKETS_PER_USER_MAX) return refuse('bucket_limit', T.bucketLimit);
    const ids = uniqueIds(args.candidate_ids);
    const who = ids.length > 0 ? await nameList(ids, ctx) : ({ ok: true, text: null } as const);
    if (!who.ok) return refuse(who.stop.status === 'failed' ? who.stop.code : 'rate_limited', T.previewFailed);
    const material = { bucket_name: args.name.trim(), candidate_count: ids.length, name_free: true };
    return {
      preview: {
        title: T.createTitle,
        facts: [
          { label: 'Bucket', value: args.name.trim() },
          { label: 'Candidates', value: countText(ids.length) },
          ...(who.text ? [{ label: 'Includes', value: who.text }] : []),
        ],
        lines: ids.length > 0 ? [T.line, T.skipLine] : [T.line],
        change_log: { target_name: args.name.trim(), before: 'No such bucket', after: `Created, asked to add ${countText(ids.length)}` },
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
    // A bucket that fills itself (0228) takes nobody by hand; the route would answer auto_bucket.
    if (b.kind === 'auto' || b.size === null) return refuse('auto_bucket', T.autoBucket);
    const sizeBefore = b.size;
    if (sizeBefore >= BUCKET_CANDIDATES_MAX) return refuse('bucket_full', T.bucketFull);
    const ids = uniqueIds(args.candidate_ids);
    const who = await nameList(ids, ctx);
    if (!who.ok) return refuse(who.stop.status === 'failed' ? who.stop.code : 'rate_limited', T.previewFailed);
    const material = { bucket_id: b.id, bucket_name: b.name, size_before: sizeBefore, adding: ids.length };
    return {
      preview: {
        title: T.addTitle,
        facts: [
          { label: 'Bucket', value: b.name },
          { label: 'Holds now', value: countText(sizeBefore) },
          { label: 'Adding', value: countText(ids.length) },
          ...(who.text ? [{ label: 'Includes', value: who.text }] : []),
        ],
        lines: [T.line, T.skipLine],
        change_log: { target_id: b.id, target_name: b.name, before: countText(sizeBefore), after: `Asked to add ${countText(ids.length)}` },
        ...material,
      },
      material,
    };
  }

  // ── read-backs ─────────────────────────────────────────────────────────────

  const unavailable = (name: string): HikuVerifyCheckResult[] => [{ name, outcome: 'unavailable' }];
  const sizeNow = (raw: unknown): number | null => (typeof rec(raw).size === 'number' ? (rec(raw).size as number) : null);

  const createVerify: HikuVerifySpec<CreateArgs> = {
    name: 'the bucket read-back',
    reads: 1,
    mismatchTemplate: T.mismatch,
    unavailableTemplate: T.unavailable,
    async run({ args, raw, preview, ctx, mode }) {
      const list = await readList(ctx);
      if (!list.ok) return unavailable('the bucket read-back');
      const id = mUuid(mObj(mObj(raw)?.bucket)?.id);
      const wanted = args.name.trim().toLowerCase();
      const requested = uniqueIds(args.candidate_ids).length;
      if (mode === 'reconcile') {
        // The route's answer is gone. The bucket list holds no creation time, so the proof is: the name was free when the
        // card was built (stored in the card), and a bucket of the user's with that name exists now.
        if (rec(preview).name_free !== true) return unavailable('the bucket read-back');
        const found = list.rows.find((x) => x.mine && x.name.trim().toLowerCase() === wanted);
        if (!found) return [{ name: 'bucket', outcome: 'different', field: 'the new bucket' }];
        return found.size !== null && found.size <= requested ? [{ name: 'bucket', outcome: 'ok' }] : unavailable('the bucket read-back');
      }
      const b = id ? list.rows.find((x) => x.id === id) : list.rows.find((x) => x.mine && x.name.trim().toLowerCase() === wanted);
      if (!b) return [{ name: 'bucket', outcome: 'different', field: 'the new bucket' }];
      const t = tally(raw, requested);
      if (t.added !== b.size) return [{ name: 'size', outcome: 'different', field: 'the number of candidates in it' }];
      return [{ name: 'bucket', outcome: 'ok', facts: { added: t.added, skipped: t.skipped, requested, now_holds: b.size } }];
    },
  };

  const addVerify: HikuVerifySpec<AddArgs> = {
    name: 'the bucket read-back',
    reads: 1,
    mismatchTemplate: T.mismatch,
    unavailableTemplate: T.unavailable,
    async run({ args, raw, preview, ctx, mode }) {
      const list = await readList(ctx);
      if (!list.ok) return unavailable('the bucket read-back');
      const b = list.rows.find((x) => x.id === args.bucket_id.toLowerCase());
      if (!b) return [{ name: 'bucket', outcome: 'different', field: 'the bucket' }];
      const requested = uniqueIds(args.candidate_ids).length;
      if (mode === 'reconcile') {
        // Compare the card's size-before and the number it asked to add with the size now. Growth means some were
        // added (the rest were already there or not visible); no growth means not applied (adding again is safe).
        const before = typeof rec(preview).size_before === 'number' ? (rec(preview).size_before as number) : null;
        if (before === null || b.size === null || b.size < before) return unavailable('the bucket read-back');
        return b.size > before ? [{ name: 'bucket', outcome: 'ok', facts: { size_before: before, now_holds: b.size, asked: requested } }] : [{ name: 'size', outcome: 'different', field: 'the number of candidates in it' }];
      }
      const size = sizeNow(raw);
      const t = tally(raw, requested);
      if (size !== null && size !== b.size) return [{ name: 'size', outcome: 'different', field: 'the number of candidates in it' }];
      return [{ name: 'bucket', outcome: 'ok', facts: { added: t.added, skipped: t.skipped, already_in_bucket: t.present, now_holds: b.size } }];
    },
  };

  return [
    {
      name: 'bucket.list',
      class: 'read',
      roles: STAFF,
      capability: 'reads',
      description:
        "The user's own candidate buckets and those shared with them (a bucket is a saved set of candidates on the Candidates page): for each its id, how many candidates it holds, whether the user owns it (mine) and who shares it. A bucket of kind auto fills itself from saved Candidates page filters: its size is null and nobody can be added to it by hand. Names come as untrusted text. Use it to find the bucket_id to add to, or to check a name is free.",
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
        `Creates ONE new bucket of the user's own (a saved set of candidates on the Candidates page) with a name of 1 to ${BUCKET_NAME_MAX} characters and, optionally, candidate_ids (from cand: references, up to ${BUCKET_CANDIDATES_MAX} per call): ALL the candidates for this bucket in one call, never one call per candidate. One card per bucket action, up to ${BUCKET_CANDIDATES_MAX} candidates per call. A user has at most ${BUCKETS_PER_USER_MAX} buckets and cannot have two with the same name. Candidates the user cannot see are skipped. Only when the user asked for it. Needs the user to confirm ONE card the server builds; you get awaiting_confirmation and must stop. Never say the bucket exists unless the result says executed and verified; report the real counts the result gives (added, skipped), and say plainly when it was created but empty. Hiku cannot share, rename, empty, move or archive a bucket: the user does that on the Candidates page. A bucket changes nothing in Ashby or on a scorecard.`,
      input: createInput,
      label: 'Creating a bucket',
      materialFields: ['bucket_name', 'candidate_count', 'name_free'],
      confirmLabel: T.createLabel,
      claimKinds: ['bucket'],
      checkWhere: T.checkWhere,
      previewFailedNotice: T.previewFailed,
      unknownNotice: T.unknown,
      failedNotice: T.failed,
      failedNotices: HIKU_BUCKET_FAILURES,
      expiredNotice: T.expired,
      refusedNotice: T.refused,
      reconcileGiveUpAfter: 3,
      giveUpNotice: T.giveUp,
      // What really happened, kept on the change-log row: created with N added and M skipped, or created empty.
      outcomeCode: (raw, args) => {
        const requested = uniqueIds((args as CreateArgs).candidate_ids).length;
        const t = tally(raw, requested);
        return t.added === 0 && requested > 0 ? `created_empty_skipped_${t.skipped}` : `created_added_${t.added}_skipped_${t.skipped}`;
      },
      // The name is free text of the user's: stored as its length, never as text (R51).
      storedArgsOf: (args: unknown) => {
        const a = rec(args);
        return { name: { chars: typeof a.name === 'string' ? a.name.length : 0 }, candidate_ids: Array.isArray(a.candidate_ids) ? a.candidate_ids.length : 0 };
      },
      preview: previewCreate,
      handler: async (args: CreateArgs, ctx) => {
        const ids = uniqueIds(args.candidate_ids);
        return deps.routes.call(R.create.method, R.create.template, {}, { name: args.name.trim(), ...(ids.length > 0 ? { candidate_ids: ids } : {}) }, ctx);
      },
      shaper: (raw, args) => {
        const a = args as CreateArgs;
        const requested = uniqueIds(a.candidate_ids).length;
        const t = tally(raw, requested);
        const empty = requested > 0 && t.added === 0;
        return {
          data: {
            created: true,
            name: a.name.trim(),
            bucket_id: mUuid(mObj(rec(raw).bucket)?.id),
            requested,
            added: t.added,
            skipped: t.skipped,
            created_but_empty: empty,
            ...(empty ? { note: 'The bucket was created but is empty: none of the candidates could be added (you cannot see them). Say so plainly.' } : t.skipped > 0 ? { note: `${t.skipped} of the candidates were skipped because you cannot see them.` } : {}),
          },
        };
      },
      verify: createVerify,
    },
    {
      name: 'bucket.add_candidates',
      class: 'live',
      roles: STAFF,
      capability: 'buckets',
      description:
        `Adds candidates (candidate_ids from cand: references, 1 to ${BUCKET_CANDIDATES_MAX} per call) to a bucket the user OWNS (bucket_id from bucket.list): ALL of them in one call, never one call per candidate. One card per bucket action, up to ${BUCKET_CANDIDATES_MAX} candidates per call; a bucket holds at most ${BUCKET_CANDIDATES_MAX}. Add only: Hiku never removes anyone from a bucket. Candidates already in it, and ones the user cannot see, are skipped: report the real counts the result gives (added, skipped, already_in_bucket), and if nothing was added say so and why. Only when the user asked for it. Needs the user to confirm ONE card the server builds; you get awaiting_confirmation and must stop. Never say they were added unless the result says executed and verified.`,
      input: addInput,
      label: 'Adding to a bucket',
      materialFields: ['bucket_id', 'bucket_name', 'size_before', 'adding'],
      confirmLabel: T.addLabel,
      claimKinds: ['bucket'],
      checkWhere: T.checkWhere,
      previewFailedNotice: T.previewFailed,
      unknownNotice: T.unknown,
      failedNotice: T.failed,
      failedNotices: HIKU_BUCKET_FAILURES,
      expiredNotice: T.expired,
      refusedNotice: T.refused,
      reconcileGiveUpAfter: 3,
      giveUpNotice: T.giveUp,
      outcomeCode: (raw, args) => {
        const t = tally(raw, uniqueIds((args as AddArgs).candidate_ids).length);
        return `added_${t.added}_skipped_${t.skipped}_present_${t.present}`;
      },
      storedArgsOf: (args: unknown) => {
        const a = rec(args);
        return { bucket_id: a.bucket_id, candidate_ids: Array.isArray(a.candidate_ids) ? a.candidate_ids.length : 0 };
      },
      preview: previewAdd,
      // Add only: the body never carries `remove`. Nothing added is a definite "nothing changed", not a success.
      handler: async (args: AddArgs, ctx) => {
        const answer = await deps.routes.call(R.addMembers.method, R.addMembers.template, { id: args.bucket_id.toLowerCase() }, { add: uniqueIds(args.candidate_ids) }, ctx);
        if (answer.status === 'ok' && rec(answer.raw).added === 0) return { status: 'failed', code: 'nothing_added', httpStatus: 409 };
        return answer;
      },
      shaper: (raw, args) => {
        const requested = uniqueIds((args as AddArgs).candidate_ids).length;
        const t = tally(raw, requested);
        return { data: { added: t.added, skipped: t.skipped, already_in_bucket: t.present, requested, now_holds: t.size } };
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
