/**
 * Lexy vision (migration 0219): the voice worker records what Lexy said during a face or camera
 * episode, and which candidate turns were held meanwhile, so the R1 assessment leaves them out of the
 * scorer input. Mounted at `/api/internal/r1/integrity-utterances/v1` before recruiter auth, beside
 * the integrity routes (its own prefix: the integrity router answers every unknown path under its
 * prefix with 404):
 *
 *   POST /utterances   WORKER bearer   1 to 20 rows of one session, idempotent on
 *                                      (session, speaker, transcript turn index)
 *
 * RULES
 *  - `R1_MEET_INTEGRITY` off (unset, `off` or malformed): 404 `{"error":"not_found"}` BEFORE anything
 *    else, having read nothing (as routes/r1-integrity.ts).
 *  - The worker's EXISTING credential, exactly as `/api/internal/r1/recording/*` (`workerAuth`,
 *    routes/r1.ts).
 *  - The body is strict and mirrors 0219's checks, so a bad row is a 400
 *    `{"error":"invalid_request","field":"<name>"}`, never a database error: a lower-case `session_id`
 *    uuid and 1 to 20 `rows`, no `transcript_turn_index` twice (one turn counter serves both
 *    speakers); `episode_id` `^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$`; `kind` from the closed list
 *    (`candidate_held` is the only candidate kind, every other kind is hers); `transcript_turn_index`
 *    0 to 100,000; a bot row REQUIRES `text` (1 to 2,000 characters; anything past 400 is cut off
 *    before the insert, so the turn is still recorded and left out of scoring) and `source`
 *    (generated, fixed or frozen), a candidate row FORBIDS both; optional `flag_id` (uuid),
 *    `spoken_at` (ISO UTC, within the last 7 days and at most 5 minutes ahead), `played_ms` (0 to
 *    3,600,000) and `interrupted`.
 *  - Vision bundle (0221): two more bot kinds, `scene_answer` and `compliment`, and two optional bot
 *    fields with 0221's pairing: `note_id` (`^[0-9]{1,6}-[0-9]{1,6}$`) only on `scene_answer`,
 *    `compliment`, `second_person_ask` and `step_out`; `subject` (the closed subject list) only on
 *    `scene_answer` and `compliment`; a `compliment` needs both. A row that breaks a pairing is a 400
 *    field `rows`. Rows without them are stored exactly as before (the store names 0221's columns only
 *    when some row of the post carries them), so the route works before 0221 is applied. If the table
 *    does not know a scene kind or column yet (0221 not applied: PGRST204, 42703 or 23514), the post
 *    is retried ONCE with only the rows of 0219's kinds and 0219's twelve columns (a note kind's
 *    `note_id` dropped): 200 with the count stored, and one closed alert
 *    `r1_integrity_scene_rows_dropped` carrying the dropped count only. A post of scene rows only
 *    stores nothing and still answers 200 (never a 5xx the voice would retry).
 *  - The round is the session's own (`call_sessions.interview_round_id`), never the body's.
 *  - Answers: 200 `{"ok":true,"inserted":n}` (a duplicate is not new and not an error), 400 field
 *    `flag_id` for a flag of another session or no such flag (a retry cannot help), 404 for an
 *    unknown session or one with no R1 attempt, 409 `{"error":"erased"}` when the attempt's recording
 *    is erased or asked to be, 503 `service_unavailable` on a database failure. `Cache-Control:
 *    no-store` on every answer.
 *  - LOGS: closed words only; never the text of a line, an id or a value.
 */
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { workerAuth } from './r1.js';
import { supabase } from '../lib/supabase.js';
import { createLogger } from '../lib/logger.js';
import { r1IntegrityFieldOf } from '../lib/r1/meet/integrity/wire.js';
import { isR1IntegrityStoreError } from '../lib/r1/meet/integrity/store.js';
import { R1_MEET_INTEGRITY_SWITCH_INVALID, r1IntegritySwitch } from '../lib/r1/meet/integrity/switch.js';
import { R1_LEXY_SCENE_ID, R1_LEXY_SCENE_SUBJECTS } from '../lib/r1/meet/integrity/scene.js';
import {
  R1_INTEGRITY_UTTERANCE_BOT_KINDS,
  R1_INTEGRITY_UTTERANCE_NOTE_KINDS,
  R1_INTEGRITY_UTTERANCE_SUBJECT_KINDS,
  R1_INTEGRITY_UTTERANCE_CANDIDATE_KIND,
  R1_INTEGRITY_UTTERANCE_SOURCES,
  createR1IntegrityUtterancesStore,
  type R1IntegrityUtterance,
  type R1IntegrityUtterancesStore,
} from '../lib/r1/meet/integrity/utterances-store.js';

export interface R1IntegrityUtterancesLog {
  error(meta: { readonly error_category: string; readonly error_type?: string; readonly count?: number }): void;
}

const baseLogger = createLogger('r1-integrity-utterances');
const logger: R1IntegrityUtterancesLog = Object.freeze({
  error: (meta: { readonly error_category: string; readonly error_type?: string; readonly count?: number }) => baseLogger.error('unknown_event', meta),
});

export const R1_INTEGRITY_UTTERANCES_ROUTE_ERROR = 'r1_integrity_utterances_route_error';
/** D1: migration 0221 is not applied yet, so the post's scene rows were left out (count only). */
export const R1_INTEGRITY_SCENE_ROWS_DROPPED = 'r1_integrity_scene_rows_dropped';
/** A0 P4: migration 0224 is not applied yet, so the post's identity rows were left out (count only). */
export const R1_INTEGRITY_IDENTITY_ROWS_DROPPED = 'r1_integrity_identity_rows_dropped';
/** At most this many rows per post. */
export const R1_INTEGRITY_UTTERANCES_MAX_ROWS = 20;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EPISODE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const FUTURE_SLACK_MS = 5 * 60_000;
const PAST_LIMIT_MS = 7 * 24 * 60 * 60_000;
/** 0219: `transcript_turn_index between 0 and 100000`, `played_ms between 0 and 3600000`. */
const MAX_TURN_INDEX = 100_000;
const MAX_PLAYED_MS = 3_600_000;
/**
 * 0219: `char_length(text) between 1 and 400` (characters, so counted by code point here). A longer
 * line is NOT refused: it is cut to 400 characters and stored, so the turn is still recorded and left
 * out of scoring. The body is bounded by a hard cap of 2,000 characters per line.
 */
export const R1_INTEGRITY_UTTERANCE_TEXT_STORED_CHARS = 400;
export const R1_INTEGRITY_UTTERANCE_TEXT_MAX_CHARS = 2000;

/**
 * The mount's body limit. The largest body the schema accepts is 20 rows of 2,000 characters; sent
 * with every character escaped (Python's `json.dumps` default, `ensure_ascii`), an astral character
 * is 12 bytes on the wire ("\ud83d\ude00"), so 20 x 2,000 x 12 = 480,000 bytes plus the other fields.
 * Mounted ahead of `/api/internal/r1` (whose 64 kB parser would otherwise read this body first).
 */
export const R1_INTEGRITY_UTTERANCES_BODY_LIMIT = '512kb';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * A line made well-formed (each lone UTF-16 surrogate, which JSON allows and Postgres text refuses,
 * becomes U+FFFD, so such a line is stored rather than becoming a 503 a client retries forever), then
 * cut to the stored length by code point (never half a surrogate pair).
 */
export function r1IntegrityStoredText(raw: string): string {
  const value = raw.replace(LONE_SURROGATE, '\uFFFD');
  const chars = [...value];
  return chars.length <= R1_INTEGRITY_UTTERANCE_TEXT_STORED_CHARS
    ? value
    : chars.slice(0, R1_INTEGRITY_UTTERANCE_TEXT_STORED_CHARS).join('');
}

function integer(min: number, max: number) {
  return z.number().refine((value) => Number.isSafeInteger(value) && value >= min && value <= max);
}

/** The body's schema (strict; see the header). */
export function r1IntegrityUtterancesSchema(nowMs: () => number) {
  const spokenAt = z.string().regex(ISO_UTC).refine((value) => {
    const ms = Date.parse(value);
    return Number.isFinite(ms) && ms <= nowMs() + FUTURE_SLACK_MS && ms >= nowMs() - PAST_LIMIT_MS;
  });
  const common = {
    episode_id: z.string().regex(EPISODE_ID),
    // The flag the episode reached, when it reached one (the database refuses a flag of another session).
    flag_id: z.string().regex(UUID).nullable().optional(),
    transcript_turn_index: integer(0, MAX_TURN_INDEX),
    spoken_at: spokenAt.nullable().optional(),
    played_ms: integer(0, MAX_PLAYED_MS).nullable().optional(),
    interrupted: z.boolean().optional(),
  };
  const text = z.string().refine((value) => {
    const chars = [...value].length;
    // A NUL cannot be stored in a Postgres text column.
    return chars >= 1 && chars <= R1_INTEGRITY_UTTERANCE_TEXT_MAX_CHARS && !value.includes('\u0000');
  });
  const noteKinds: ReadonlySet<string> = new Set(R1_INTEGRITY_UTTERANCE_NOTE_KINDS);
  const subjectKinds: ReadonlySet<string> = new Set(R1_INTEGRITY_UTTERANCE_SUBJECT_KINDS);
  const botRow = z.object({
    ...common,
    speaker: z.literal('bot'),
    kind: z.enum(R1_INTEGRITY_UTTERANCE_BOT_KINDS),
    text,
    source: z.enum(R1_INTEGRITY_UTTERANCE_SOURCES),
    note_id: z.string().regex(R1_LEXY_SCENE_ID).optional(),
    subject: z.enum(R1_LEXY_SCENE_SUBJECTS).optional(),
  }).strict()
    // 0221's pairing checks, so a bad row is a 400 and never a database error.
    .refine((row) => row.note_id === undefined || noteKinds.has(row.kind), { path: ['note_id'] })
    .refine((row) => row.subject === undefined || subjectKinds.has(row.kind), { path: ['subject'] })
    .refine((row) => row.kind !== 'compliment' || (row.note_id !== undefined && row.subject !== undefined), { path: ['subject'] });
  const candidateRow = z.object({
    ...common,
    speaker: z.literal('candidate'),
    kind: z.literal(R1_INTEGRITY_UTTERANCE_CANDIDATE_KIND),
  }).strict();
  return z.object({
    session_id: z.string().regex(UUID),
    rows: z.array(z.discriminatedUnion('speaker', [botRow, candidateRow]))
      .min(1)
      .max(R1_INTEGRITY_UTTERANCES_MAX_ROWS)
      // One turn counter per session serves both speakers, while the table's key includes the speaker:
      // the same index twice in one post (whatever the speakers) is refused, so a single post can never
      // store one turn as two rows.
      .refine((rows) => new Set(rows.map((row) => row.transcript_turn_index)).size === rows.length),
  }).strict();
}

type Body = z.infer<ReturnType<typeof r1IntegrityUtterancesSchema>>;

function toUtterance(row: Body['rows'][number]): R1IntegrityUtterance {
  const shared = {
    episodeId: row.episode_id,
    flagId: row.flag_id ?? null,
    transcriptTurnIndex: row.transcript_turn_index,
    spokenAt: row.spoken_at ?? null,
    playedMs: row.played_ms ?? null,
    interrupted: row.interrupted ?? false,
  };
  return row.speaker === 'bot'
    ? {
      ...shared,
      speaker: 'bot',
      kind: row.kind,
      text: r1IntegrityStoredText(row.text),
      source: row.source,
      ...(row.note_id === undefined ? {} : { noteId: row.note_id }),
      ...(row.subject === undefined ? {} : { subject: row.subject }),
    }
    : { ...shared, speaker: 'candidate', kind: row.kind };
}

export interface R1IntegrityUtterancesRouteDeps {
  readonly store?: R1IntegrityUtterancesStore;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly log?: R1IntegrityUtterancesLog;
  /** The worker's authentication; production is the shared `workerAuth` of routes/r1.ts. */
  readonly workerAuth?: RequestHandler;
}

function send(res: Response, status: number, body: Record<string, unknown>): void {
  res.set('Cache-Control', 'no-store');
  res.status(status).json(body);
}

export function createR1IntegrityUtterancesRouter(deps: R1IntegrityUtterancesRouteDeps = {}): Router {
  const router = Router();
  const store = deps.store ?? createR1IntegrityUtterancesStore(supabase);
  const env = (): NodeJS.ProcessEnv => deps.env ?? process.env;
  const now = deps.now ?? ((): number => Date.now());
  const log = deps.log ?? logger;
  const worker = deps.workerAuth ?? workerAuth;

  // The switch first: off answers 404 having read nothing, before any authentication.
  router.use((_req: Request, res: Response, next: NextFunction) => {
    const value = r1IntegritySwitch(env());
    if (value.invalid) log.error({ error_category: R1_MEET_INTEGRITY_SWITCH_INVALID });
    if (value.setting === 'off') {
      send(res, 404, { error: 'not_found' });
      return;
    }
    next();
  });

  router.post('/utterances', worker, (req: Request, res: Response, next: NextFunction): void => {
    const parsed = r1IntegrityUtterancesSchema(now).safeParse(req.body ?? {});
    if (!parsed.success) {
      send(res, 400, { error: 'invalid_request', field: r1IntegrityFieldOf(parsed.error) });
      return;
    }
    store.record(parsed.data.session_id, parsed.data.rows.map(toUtterance)).then((answer) => {
      if (answer.status === 'not_found') return send(res, 404, { error: 'not_found' });
      if (answer.status === 'erased') return send(res, 409, { error: 'erased' });
      // A flag of another session (or no such flag): the post itself is wrong, so a retry cannot help.
      if (answer.status === 'flag_mismatch') return send(res, 400, { error: 'invalid_request', field: 'flag_id' });
      if (answer.sceneRowsDropped !== undefined) {
        log.error({ error_category: R1_INTEGRITY_SCENE_ROWS_DROPPED, count: answer.sceneRowsDropped });
      }
      if (answer.identityRowsDropped !== undefined) {
        log.error({ error_category: R1_INTEGRITY_IDENTITY_ROWS_DROPPED, count: answer.identityRowsDropped });
      }
      send(res, 200, { ok: true, inserted: answer.inserted });
    }).catch((error: unknown) => {
      if (isR1IntegrityStoreError(error)) {
        log.error({ error_category: R1_INTEGRITY_UTTERANCES_ROUTE_ERROR, error_type: error.code });
        if (!res.headersSent) send(res, 503, { error: 'service_unavailable' });
        return;
      }
      next(error);
    });
  });

  // Anything else under the prefix (switch on): 404, no store.
  router.use((_req: Request, res: Response) => send(res, 404, { error: 'not_found' }));
  return router;
}

export const r1IntegrityUtterancesRouter = createR1IntegrityUtterancesRouter();
