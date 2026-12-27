/**
 * whatsapp/source-queue.ts: the reading queue of "Sources" in Bot knowledge (M067). Add and Read again answer the
 * person at once; the reading itself happens here, after the answer.
 *
 * One reading at a time on this server and at most three waiting, so a source never crowds out the résumés (S12).
 * A place is reserved BEFORE anything is saved: with no place free nothing is written and staff are told so. A
 * file is held in memory only until it is read, and is never stored.
 *
 * Every reading ends with exactly one result in the database: the sections, or a code. Three nets keep a row from
 * staying at "Reading": a time limit here, a code for every error, and the database's own 10-minute limit.
 * The attempt number (S13) makes a late result of an older reading harmless.
 *
 * The daily check (source-watch.ts) reads here too, in the same one place and only when nobody of the staff
 * reads, waits or has a place; who comes during a check is next.
 *
 * A page that was read is judged before it is saved (source-judge.ts, ruling S39): only text that was not judged
 * before, and at night only new and changed text. Without an answer the section is saved as "not judged".
 *
 * Logs hold a code and nothing else: never an address, a file name, a text or an id.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { createLogger } from '../../lib/logger.js';
import { supabase } from '../../lib/supabase.js';
import type { SourceKind } from '../../routes/whatsapp-sources-types.js';
import { createSourceJudge, SOURCE_JUDGE_LIMIT_MS, SOURCE_JUDGE_MARK, type SourceJudge } from './source-judge.js';
import { createSupabaseSourceStore, type SourceAnswer, type SourceCheckItem, type SourceReadSection, type SourceReadStore } from './source-store.js';

export const SOURCE_QUEUE_MAX_WAITING = 3;
/** With the judge's own limit under the database's 10 minutes, so the code staff see is ours and not "interrupted". */
export const SOURCE_READ_LIMIT_MS = 8 * 60_000;
/** Waits before a result is sent again when the database did not take it. */
const RETRY_MS: readonly number[] = [1_000, 5_000];
/** At a shutdown: how long to wait for the database before leaving. Its own limits then say "interrupted". */
export const SOURCE_STOP_LIMIT_MS = 5_000;
/** The daily check holds the one place while it claims a link: a database that does not answer gives it back. */
export const SOURCE_CLAIM_LIMIT_MS = 30_000;

/** Codes of this file, next to the reader's own. */
export const SOURCE_READ_ERROR = 'read_error';
export const SOURCE_READ_INTERRUPTED = 'interrupted';
export const SOURCE_READ_TOO_SLOW = 'too_slow';

export interface SourceFile { buffer: Buffer; originalname: string }

export type SourceReading =
  | { ok: true; kind: SourceKind; sections: SourceReadSection[]; cut: boolean }
  | { ok: false; code: string; host?: string | null };

/** What turns an address or a file into sections. The real one is source-reader.ts; tests give a fake. */
export interface SourceReader {
  readLink(url: string, options: { allJobs: boolean }): Promise<SourceReading>;
  readFile(file: SourceFile, options: { allJobs: boolean }): Promise<SourceReading>;
}

export interface SourceReadJob {
  id: string;
  attempt: number;
  /** Null: a link; its address comes from the database when the reading starts. */
  file: SourceFile | null;
  /** The name shown for the file (null for a link). */
  fileLabel: string | null;
}

/** A place in the queue. Use it once: `start`, or `release` when nothing was saved. */
export interface SourceQueuePlace {
  start(job: SourceReadJob): void;
  release(): void;
}

export interface SourceQueue {
  /** A place, or null while one runs and three wait, and after `stop`. */
  reserve(): SourceQueuePlace | null;
  /**
   * The daily check: claim one link and read it. Resolves when it is done, or at a shutdown. False: nothing was
   * claimed, or staff are using the queue and `claim` was not called.
   */
  check(claim: () => Promise<SourceCheckItem | null>): Promise<boolean>;
  /** Close the queue and mark what waits or runs as interrupted. Resolves in at most SOURCE_STOP_LIMIT_MS. */
  stop(): Promise<void>;
  /** Resolves when nothing runs or waits. */
  idle(): Promise<void>;
}

export interface SourceQueueDeps {
  store: SourceReadStore;
  reader: SourceReader;
  /** Absent (tests): every section is saved as not judged. */
  judge?: SourceJudge;
  clock?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  log?: (code: string) => void;
  readLimitMs?: number;
  stopLimitMs?: number;
  claimLimitMs?: number;
}

/** A reading in the one place; `check`: started by the daily check. */
type Reading = SourceReadJob & { check?: true };

const delay = (ms: number): Promise<void> => new Promise((done) => { setTimeout(done, ms); });

/** `work`, or `late` after `ms`. The work itself cannot be stopped: its result is then ignored. */
async function within<T>(work: Promise<T>, ms: number, late: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<T>((done) => { timer = setTimeout(() => done(late), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** A code as the database takes it; anything else is our own fault and says so. */
const codeOf = (code: unknown): string => (typeof code === 'string' && /^[a-z_]{1,40}$/.test(code) ? code : SOURCE_READ_ERROR);

export function createSourceQueue(deps: SourceQueueDeps): SourceQueue {
  const { store, reader } = deps;
  const now = (): string => (deps.clock?.() ?? new Date()).toISOString();
  const sleep = deps.sleep ?? delay;
  const log = deps.log ?? (() => undefined);
  const waiting: SourceReadJob[] = [];
  let reserved = 0;
  /** 'claim': the daily check holds the place and asks the database for a link. */
  let running: Reading | 'claim' | null = null;
  /** The claim on its way, with the mark a shutdown needs when a link still comes back. */
  let claiming: Promise<unknown> = Promise.resolve();
  let stopped = false;
  let leave: () => void = () => undefined;
  const left = new Promise<false>((done) => { leave = () => done(false); });
  let idlers: Array<() => void> = [];

  /** Sent again when the database could not be reached. A result it did take answers `stale_attempt` the second time. */
  async function persist<T>(send: () => Promise<SourceAnswer<T>>): Promise<SourceAnswer<T>> {
    let answer = await send();
    for (const ms of RETRY_MS) {
      if (answer.ok || (answer.status !== 'db_error' && answer.status !== 'bad_answer')) break;
      await sleep(ms);
      answer = await send();
    }
    return answer;
  }

  async function read(job: SourceReadJob): Promise<void> {
    const started = await persist(() => store.readStart(job.id, job.attempt, now()));
    if (!started.ok) {
      log(`start_${codeOf(started.status)}`);
      // A newer attempt or a deleted source is the end of it. Anything else must not leave the row at "Waiting".
      if (started.status !== 'stale_attempt' && started.status !== 'not_found') await fail(job, SOURCE_READ_ERROR, null);
      return;
    }
    await readText(job, started.url, started.all_jobs);
  }

  async function readText(job: Reading, url: string | null, allJobs: boolean): Promise<void> {
    let result: SourceReading;
    try {
      const options = { allJobs };
      const work = job.file !== null ? reader.readFile(job.file, options)
        : url !== null ? reader.readLink(url, options)
          : Promise.resolve<SourceReading>({ ok: false, code: SOURCE_READ_ERROR });
      result = await within(work, deps.readLimitMs ?? SOURCE_READ_LIMIT_MS, { ok: false, code: SOURCE_READ_TOO_SLOW });
    } catch {
      // Only a broken deploy (a parser file is missing) or a fault of ours: the log says it apart from a bad page.
      log('reader_fault');
      result = { ok: false, code: SOURCE_READ_ERROR };
    }
    // `stop` has already said "interrupted" for this one.
    if (stopped) return;
    if (!result.ok) {
      const code = codeOf(result.code);
      await fail(job, code, code === 'other_site' ? result.host ?? null : null);
      return;
    }
    const { kind, cut } = result;
    const sections = await judged(job, result.sections, allJobs);
    if (stopped) return;
    const done = await persist(() => store.readDone({
      id: job.id, attempt: job.attempt, kind, fileLabel: job.fileLabel, sections, cut, now: now(),
    }));
    if (!done.ok && done.status !== 'stale_attempt' && done.status !== 'not_found') {
      log(`done_${codeOf(done.status)}`);
      await fail(job, SOURCE_READ_ERROR, null);
    }
  }

  /** The sections with the judge's codes. Whatever goes wrong here leaves a section "not judged", never the reading undone. */
  async function judged(job: Reading, sections: SourceReadSection[], allJobs: boolean): Promise<SourceReadSection[]> {
    if (deps.judge === undefined) return sections;
    try {
      const before = await store.judged(job.id, sections);
      if (!before.ok) log(`judged_${codeOf(before.status)}`);
      const known = before.ok && before.sections.length === sections.length ? before.sections : [];
      const old = (i: number): boolean => Array.isArray(known[i]?.judged) && !known[i]!.judged!.includes(SOURCE_JUDGE_MARK);
      // Staff who read a page again get another try for what was not judged; the night's check does not repeat it.
      // An answer to an older question is asked again by both (S67); while there is no new one the old one stays, locked.
      const ask = sections.flatMap((s, i) => (
        s.body === null || (!old(i) && (Array.isArray(known[i]?.judged) || (job.check === true && known[i]?.known === true))) ? [] : [i]));
      const answers = ask.length === 0 || stopped ? []
        : await within(deps.judge.judge(ask.map((i) => sections[i]!), { allJobs }), SOURCE_JUDGE_LIMIT_MS + 5_000, []);
      const fresh = new Map(ask.map((i, k) => [i, answers[k] ? [...answers[k], SOURCE_JUDGE_MARK] : null]));
      return sections.map((s, i) => ({ ...s, judged: s.body === null ? null : fresh.get(i) ?? known[i]?.judged ?? null }));
    } catch {
      log('judge_fault');
      return sections;
    }
  }

  async function fail(job: Reading, code: string, host: string | null): Promise<void> {
    log(`${job.check === true ? 'check_' : ''}failed_${code}`);
    await persist(() => store.readFailed(job.id, job.attempt, code, host, now()));
  }

  function next(): void {
    if (running !== null) return;
    const job = waiting.shift();
    if (job === undefined) {
      const done = idlers;
      idlers = [];
      for (const f of done) f();
      return;
    }
    running = job;
    void read(job).catch(() => { log('failed_throw'); }).then(() => {
      running = null;
      next();
    });
  }

  const interrupt = async (job: SourceReadJob): Promise<void> => {
    await store.readFailed(job.id, job.attempt, SOURCE_READ_INTERRUPTED, null, now()).catch(() => undefined);
  };

  /** Claim a link and put it in the one place, or null. One that comes back after `stop` has begun is marked, not read. */
  async function take(claim: () => Promise<SourceCheckItem | null>): Promise<{ job: Reading; item: SourceCheckItem } | null> {
    const item = await within(claim().catch(() => null), deps.claimLimitMs ?? SOURCE_CLAIM_LIMIT_MS, null);
    if (item === null) return null;
    const job: Reading = { id: item.id, attempt: item.attempt, file: null, fileLabel: null, check: true };
    if (stopped) {
      await interrupt(job);
      return null;
    }
    running = job;
    return { job, item };
  }

  async function checkOne(claim: () => Promise<SourceCheckItem | null>): Promise<boolean> {
    const taking = take(claim);
    claiming = taking;
    const taken = await taking;
    if (taken === null || stopped) return false;
    await readText(taken.job, taken.item.url, taken.item.all_jobs);
    return true;
  }

  return {
    reserve() {
      if (stopped || reserved + waiting.length + (running === null ? 0 : 1) > SOURCE_QUEUE_MAX_WAITING) return null;
      reserved += 1;
      let open = true;
      const close = (): boolean => {
        if (!open) return false;
        open = false;
        reserved -= 1;
        return true;
      };
      return {
        start(job) {
          if (!close()) return;
          if (stopped) {
            void interrupt(job);
            return;
          }
          waiting.push(job);
          next();
        },
        release() { close(); },
      };
    },
    async check(claim) {
      if (stopped || running !== null || reserved > 0 || waiting.length > 0) return false;
      running = 'claim';
      try {
        // A page cannot be stopped: at a shutdown the check is left behind, so the loop that waits for it can end.
        return await Promise.race([checkOne(claim), left]);
      } catch {
        log('check_failed_throw');
        return false;
      } finally {
        running = null;
        next();
      }
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      const open = [...(running === null || running === 'claim' ? [] : [running]), ...waiting.splice(0)];
      if (open.length > 0) log('interrupted');
      await within(Promise.all([claiming, ...open.map(interrupt)]).then(() => undefined), deps.stopLimitMs ?? SOURCE_STOP_LIMIT_MS, undefined);
      leave();
    },
    idle: () => (running === null && waiting.length === 0 ? Promise.resolve() : new Promise((done) => { idlers.push(done); })),
  };
}

let shared: SourceQueue | null = null;
/** The one queue of this process, for staff and the daily check, built on first use (only while WHATSAPP_SOURCES_ENABLED is on). */
export function sharedSourceQueue(reader: SourceReader): SourceQueue {
  const logger = createLogger('whatsapp');
  const log = (code: string): void => { logger.warn('unknown_event', { error_category: 'whatsapp_source_read', error_type: code.slice(0, 48) }); };
  shared ??= createSourceQueue({
    store: createSupabaseSourceStore(supabase as unknown as SupabaseClient), reader, judge: createSourceJudge({ log }), log,
  });
  return shared;
}

/** At a shutdown (index.ts): nothing to do when no source was ever read here. */
export async function stopSharedSourceQueue(): Promise<void> {
  await shared?.stop();
}
