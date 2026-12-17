/**
 * The vision bundle ("she sees", seams S2 to S6 of the build order): the scene NOTE's closed values,
 * the strict request bodies of the five `/scene/*` routes, the S3 packet relayed to Lexy, and the
 * closed reading of the watcher's look and keep answers. Pure: no I/O, no environment, no log.
 *
 * The NOTE is exactly the normalised dict of the lab's `validate_note`: 15 keys; 13 hold one closed
 * word each; `objects` and `accessories` are sorted lists of distinct closed words; `accessories` is
 * never empty. Every list below equals the shared fixture `app/r1-watch/tests/fixtures/scene_enums.json`
 * (a test reads it), which the watcher and the voice read too.
 *
 * Nothing here is free text: a NOTE carries no name, no id and no sentence.
 */
import { z } from 'zod';

/** The NOTE's single-word fields and their closed values (the fixture's `enums`). */
export const R1_LEXY_SCENE_ENUMS = Object.freeze({
  faces: Object.freeze(['0', '1', '2', '3+'] as const),
  main_face_visible: Object.freeze(['yes', 'no', 'unsure'] as const),
  glasses: Object.freeze(['yes', 'no', 'unsure'] as const),
  facial_hair: Object.freeze(['none', 'stubble', 'beard', 'moustache', 'unsure'] as const),
  top_colour: Object.freeze([
    'black', 'white', 'grey', 'blue', 'green', 'red', 'yellow', 'orange', 'pink', 'purple', 'brown', 'beige',
    'multicoloured', 'unsure',
  ] as const),
  top_type: Object.freeze([
    'collared_shirt', 't_shirt', 'sweater_or_hoodie', 'jacket_or_blazer', 'kurta_or_tunic', 'dress_or_top', 'other',
    'not_visible', 'unsure',
  ] as const),
  background_kind: Object.freeze(['plain_wall', 'room', 'shelves', 'window', 'outdoors', 'virtual_or_blurred', 'unsure'] as const),
  lighting: Object.freeze(['good', 'dim', 'backlit'] as const),
  other_people: Object.freeze(['yes', 'no', 'unsure'] as const),
  smiling: Object.freeze(['yes', 'no', 'unsure'] as const),
  hair: Object.freeze(['short', 'medium', 'long', 'tied_back', 'covered', 'not_visible', 'unsure'] as const),
  overall_look: Object.freeze(['formal', 'smart_casual', 'casual', 'unsure'] as const),
  confidence: Object.freeze(['high', 'low'] as const),
});

/** The NOTE's two list fields and their closed values (the fixture's `lists`). */
export const R1_LEXY_SCENE_LISTS = Object.freeze({
  objects: Object.freeze([
    'phone', 'headphones_or_earbuds', 'papers_or_book', 'second_screen', 'cup_or_bottle', 'microphone', 'plant',
    'picture_or_poster', 'lamp',
  ] as const),
  accessories: Object.freeze(['earrings', 'necklace', 'watch', 'ring', 'bracelet', 'none', 'unsure'] as const),
});

/** What a compliment or a scene answer may be about (the fixture's `subjects`; S7 `subject`). */
export const R1_LEXY_SCENE_SUBJECTS = Object.freeze([
  'glasses', 'top', 'background', 'lighting', 'smile', 'hair', 'facial_hair', 'accessories', 'overall_look',
] as const);
export type R1LexySceneSubject = (typeof R1_LEXY_SCENE_SUBJECTS)[number];

/** A note id and an appearance id (`<n>-<n>`), a look id, and the watcher's machine (as PR 3). */
export const R1_LEXY_SCENE_ID = /^[0-9]{1,6}-[0-9]{1,6}$/;
export const R1_LEXY_SCENE_LOOK_ID = /^[a-z0-9]{1,16}$/;
export const R1_LEXY_SCENE_MACHINE = /^[a-z0-9]{1,32}$/;

/** Why the watcher took a note (S2 `reason`; the stored row's `reason`). */
export const R1_LEXY_SCENE_REASONS = Object.freeze(['first', 'periodic', 'change', 'look', 'second_person'] as const);
export type R1LexySceneReason = (typeof R1_LEXY_SCENE_REASONS)[number];
/** Why a note could not be taken (S2 `failed`). */
export const R1_LEXY_SCENE_FAILED = Object.freeze([
  'timeout', 'refused', 'bad_note', 'forbidden', 'no_frame', 'no_face', 'budget', 'error',
] as const);
/** Why Lexy asked for a fresh look (S4 `reason`). */
export const R1_LEXY_SCENE_LOOK_REASONS = Object.freeze(['question', 'compliment'] as const);

/** A stored frame is at most this large (as `R1_INTEGRITY_MAX_STILL_BYTES`, 300 x 1024; 0221 `frame_bytes`). */
export const R1_LEXY_SCENE_MAX_FRAME_BYTES = 307_200;
const MAX_SEQ = 2_000_000_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A model name as the watcher reports it: printable ASCII, no space, 1 to 64 characters. */
const MODEL = /^[\x21-\x7e]{1,64}$/;

const uuid = z.string().regex(UUID);
const int = (min: number, max: number) => z.number().refine((value) => Number.isSafeInteger(value) && value >= min && value <= max);
const epoch = int(1, 1_000_000);
const sceneId = z.string().regex(R1_LEXY_SCENE_ID);

/** A sorted list of distinct words of one closed list. */
function sortedDistinct(words: readonly string[], nonEmpty: boolean) {
  const allowed: ReadonlySet<string> = new Set(words);
  return z.array(z.string()).max(words.length).refine((list) => {
    if (nonEmpty && list.length === 0) return false;
    for (let i = 0; i < list.length; i += 1) {
      if (!allowed.has(list[i]!)) return false;
      if (i > 0 && !(list[i - 1]! < list[i]!)) return false; // sorted and distinct
    }
    return true;
  });
}

/** The NOTE (strict: exactly the 15 keys; strings only; the lists sorted and distinct). */
export function r1LexySceneNoteSchema() {
  const e = R1_LEXY_SCENE_ENUMS;
  return z.object({
    faces: z.enum(e.faces),
    main_face_visible: z.enum(e.main_face_visible),
    glasses: z.enum(e.glasses),
    facial_hair: z.enum(e.facial_hair),
    top_colour: z.enum(e.top_colour),
    top_type: z.enum(e.top_type),
    background_kind: z.enum(e.background_kind),
    lighting: z.enum(e.lighting),
    other_people: z.enum(e.other_people),
    smiling: z.enum(e.smiling),
    hair: z.enum(e.hair),
    overall_look: z.enum(e.overall_look),
    confidence: z.enum(e.confidence),
    objects: sortedDistinct(R1_LEXY_SCENE_LISTS.objects, false),
    accessories: sortedDistinct(R1_LEXY_SCENE_LISTS.accessories, true),
  }).strict();
}
export type R1LexySceneNote = z.infer<ReturnType<typeof r1LexySceneNoteSchema>>;

/** The note backs a second-person signal: someone else is clearly in view. */
export function r1LexySceneNoteSeesSecondPerson(note: R1LexySceneNote): boolean {
  return note.other_people === 'yes' && note.confidence === 'high' && (note.faces === '2' || note.faces === '3+');
}

/**
 * S2 `POST /scene/note` (watcher). Exactly one of `note` or `failed`. `second_person` (the appearance
 * id, `<n>-<n>`) only beside a note that says `other_people: yes`, `confidence: high` and `faces` 2 or
 * 3+.
 */
export function r1LexySceneNotePostSchema() {
  return z.object({
    booking_id: uuid,
    epoch,
    seq: int(1, MAX_SEQ),
    note_id: sceneId,
    reason: z.enum(R1_LEXY_SCENE_REASONS),
    age_ms: int(0, 60_000),
    machine: z.string().regex(R1_LEXY_SCENE_MACHINE),
    look_id: z.string().regex(R1_LEXY_SCENE_LOOK_ID).optional(),
    note: r1LexySceneNoteSchema().optional(),
    failed: z.enum(R1_LEXY_SCENE_FAILED).optional(),
    second_person: sceneId.optional(),
  })
    .strict()
    .refine((value) => (value.note === undefined) !== (value.failed === undefined), { path: ['note'] })
    .refine((value) => value.second_person === undefined
      || (value.note !== undefined && r1LexySceneNoteSeesSecondPerson(value.note)), { path: ['second_person'] });
}
export type R1LexySceneNotePost = z.infer<ReturnType<typeof r1LexySceneNotePostSchema>>;

/** S4 `POST /scene/look` (worker). */
export function r1LexySceneLookSchema() {
  return z.object({
    session_id: uuid,
    epoch,
    machine: z.string().regex(R1_LEXY_SCENE_MACHINE),
    look_id: z.string().regex(R1_LEXY_SCENE_LOOK_ID),
    reason: z.enum(R1_LEXY_SCENE_LOOK_REASONS),
  }).strict();
}

/** S5 `POST /scene/keep` (worker). */
export function r1LexySceneKeepSchema() {
  return z.object({
    session_id: uuid,
    epoch,
    machine: z.string().regex(R1_LEXY_SCENE_MACHINE),
    note_id: sceneId,
  }).strict();
}

/** S6 `POST /scene/still-url` (watcher). */
export function r1LexySceneStillUrlSchema() {
  return z.object({
    booking_id: uuid,
    epoch,
    note_id: sceneId,
    bytes: int(1, R1_LEXY_SCENE_MAX_FRAME_BYTES),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  }).strict();
}

/** S6 `POST /scene/still-done` (watcher): the kept note, written once with its frame. */
export function r1LexySceneStillDoneSchema() {
  return z.object({
    booking_id: uuid,
    epoch,
    note_id: sceneId,
    reason: z.enum(R1_LEXY_SCENE_REASONS),
    note: r1LexySceneNoteSchema(),
    model: z.string().regex(MODEL),
    latency_ms: int(0, 60_000),
    tokens_in: int(0, 100_000),
    tokens_out: int(0, 10_000),
  }).strict();
}

/** The S3 packet relayed to Lexy on topic `r1scene` (to the agent identity only). */
export interface R1LexyScenePacket {
  readonly v: 1;
  readonly kind: 'scene';
  readonly epoch: number;
  readonly seq: number;
  readonly note_id: string;
  readonly reason: R1LexySceneReason;
  readonly age_ms: number;
  readonly machine: string;
  readonly look_id?: string;
  readonly note?: R1LexySceneNote;
  readonly failed?: string;
  readonly second_person?: string;
  readonly compliments?: true;
}

/**
 * S3: the packet of one posted note. `look_id`, `note`, `failed` and `second_person` only when posted;
 * `second_person` is stripped unless `R1_LEXY_SECOND_PERSON` is on; `"compliments": true` only while
 * `R1_LEXY_COMPLIMENTS` is on (otherwise the key is absent). Pure.
 */
export function r1LexyScenePacket(
  post: R1LexySceneNotePost,
  switches: { readonly secondPerson: boolean; readonly compliments: boolean },
): R1LexyScenePacket {
  return Object.freeze({
    v: 1 as const,
    kind: 'scene' as const,
    epoch: post.epoch,
    seq: post.seq,
    note_id: post.note_id,
    reason: post.reason,
    age_ms: post.age_ms,
    machine: post.machine,
    ...(post.look_id === undefined ? {} : { look_id: post.look_id }),
    ...(post.note === undefined ? {} : { note: post.note }),
    ...(post.failed === undefined ? {} : { failed: post.failed }),
    ...(post.second_person === undefined || !switches.secondPerson ? {} : { second_person: post.second_person }),
    ...(switches.compliments ? { compliments: true as const } : {}),
  });
}

/** S4/S5 answers: every outcome is 200 `{asked, why?}`. */
export type R1LexySceneWhy = 'not_here' | 'stale_machine' | 'unreachable' | 'capped' | 'no_face' | 'off' | 'gone';
export interface R1LexySceneAsked {
  readonly asked: boolean;
  readonly why?: R1LexySceneWhy;
}

const LOOK_PASS: ReadonlySet<string> = new Set(['capped', 'no_face', 'off']);
const KEEP_PASS: ReadonlySet<string> = new Set(['gone', 'capped', 'off']);

/**
 * The closed reading of one watcher answer to `/v1/scene/look` or `/v1/scene/keep`: 200
 * `{queued:true}` is asked; 200 `{queued:false, why}` passes the watcher's closed word through (look:
 * capped, no_face, off; keep: gone, capped, off); 404 (no socket for that booking and epoch on that
 * machine) is `not_here`; a timeout, a network failure or anything else is `unreachable`. Pure.
 */
export function r1LexySceneWatcherAnswer(
  kind: 'look' | 'keep',
  reply: { readonly status: number; readonly body: unknown; readonly bodyOk: boolean } | 'unreachable',
): R1LexySceneAsked {
  if (reply === 'unreachable') return { asked: false, why: 'unreachable' };
  if (reply.status === 404) return { asked: false, why: 'not_here' };
  if (reply.status !== 200 || !reply.bodyOk) return { asked: false, why: 'unreachable' };
  const body = reply.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { asked: false, why: 'unreachable' };
  const { queued, why } = body as { queued?: unknown; why?: unknown };
  if (queued === true) return { asked: true };
  const pass = kind === 'look' ? LOOK_PASS : KEEP_PASS;
  if (queued === false && typeof why === 'string' && pass.has(why)) return { asked: false, why: why as R1LexySceneWhy };
  return { asked: false, why: 'unreachable' };
}
