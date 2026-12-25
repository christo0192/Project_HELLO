/**
 * The editor's draft and its autosave (design v3, section 7.4).
 *
 * - Every change is applied at once on screen and saved 1200 ms after the last change, or as soon as a
 *   field loses focus (`saveSoon`).
 * - Single flight: one save at a time; changes made while a save is out are sent, newest only, right
 *   after it lands.
 * - The save is conditional on the draft revision. A 409 `revision_conflict` stops saving: someone else
 *   changed the bot, and the page says to reload.
 * - A failed save never stops autosave for good. A failure that may pass (no connection, a 5xx such as a
 *   deploy restart, a 429) is retried by itself with a growing wait; any failure is tried again on the
 *   next change or blur. Only an answer that cannot succeed as sent (a 4xx) waits for that change.
 * - Every save that lands is reported (`onSaved`) so the page can write it into the cached bot.
 * - The scorecard is kept in step with the script on every change (the API does the same on save).
 * - Leaving the page with unsaved changes asks first (`beforeunload`).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../../lib/api-client';
import {
  isRevisionConflict,
  LEXY_RETIRED_MAX_MINUTES,
  lexyBotErrorCopy,
  saveLexyDraft,
} from '../../lib/lexy-bots';
import type { DraftSaveAnswer, LexyBot, LexyBotSettings, LexyIssues, LexyScorecard, LexyScript } from '../../lib/lexy-bots';
import { syncScorecard } from './script-model';

export const AUTOSAVE_DELAY_MS = 1200;
/** Waits before retrying a save that may pass on its own: 2, 4, 8, 16, then every 30 seconds. */
export const SAVE_RETRY_MS = [2000, 4000, 8000, 16000, 30000];

/** True for a failure that may pass with no change: no connection, a 5xx, a 429. */
export function saveFailureMayPass(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  return error.status === 0 || error.status >= 500 || error.status === 429;
}

export interface BotDraft {
  script: LexyScript;
  scorecard: LexyScorecard;
  settings: LexyBotSettings;
}

export type SaveState = 'saved' | 'pending' | 'saving' | 'error' | 'conflict';

export interface BotDraftApi {
  draft: BotDraft;
  /** Apply a change to the draft (and keep the scorecard in step). */
  update: (change: (draft: BotDraft) => BotDraft) => void;
  saveState: SaveState;
  /** The sentence for a failed save (not a conflict). */
  saveError: string | null;
  /** Save now if anything is waiting (a field lost focus). */
  saveSoon: () => void;
  /** Retry a failed save. */
  retry: () => void;
  /** Save everything that is waiting and resolve once the draft on the server is this one. False on failure. */
  flush: () => Promise<boolean>;
  /** The draft revision the next save is conditional on. */
  revision: () => number;
  /** The issues of the last save (or of the bot as loaded). */
  issues: LexyIssues;
  /** The server's estimate of the last save, in seconds, or null. */
  serverEstimateSeconds: number | null;
  /** The issues of the newest save, read now (for code that awaited `flush`). */
  currentIssues: () => LexyIssues;
  /** Show these issues (a refused publish's own list). */
  replaceIssues: (issues: LexyIssues) => void;
  /** The save count, read now. */
  currentSaveCount: () => number;
  /** True while a change is not yet on the server. */
  hasUnsaved: () => boolean;
  /** How many changes were made, read now (the next change is this plus one). */
  changeCount: () => number;
  /** The change the server holds, read now: changes after it are not in the last save's answer. */
  savedChangeCount: () => number;
  /**
   * The retired `max_minutes` the draft on the server holds, read now: the bot's own value until a save
   * lands (the page shows and sends 30, but an untouched bot is never saved just for being opened).
   */
  serverMaxMinutes: () => number;
  /** How many saves landed since the page loaded (each one may make the draft differ from the published version). */
  saveCount: number;
}

/**
 * The scorecard kept in step with the script, and the retired `max_minutes` held at 30: the page always
 * sends 30, whatever the server last had (accepted by the API before and after it was retired).
 */
function normalise(draft: BotDraft): BotDraft {
  const settings = draft.settings.max_minutes === LEXY_RETIRED_MAX_MINUTES
    ? draft.settings
    : { ...draft.settings, max_minutes: LEXY_RETIRED_MAX_MINUTES };
  return { ...draft, settings, scorecard: syncScorecard(draft.script, draft.scorecard) };
}

export interface BotDraftOptions {
  /** A save landed: the revision and the draft the server now holds. */
  onSaved?: (saved: { answer: DraftSaveAnswer; draft: BotDraft }) => void;
}

export function useBotDraft(bot: LexyBot, canEdit: boolean, options: BotDraftOptions = {}): BotDraftApi {
  const onSavedRef = useRef(options.onSaved);
  onSavedRef.current = options.onSaved;
  const retryCount = useRef(0);
  const [draft, setDraft] = useState<BotDraft>(() => normalise({ script: bot.script, scorecard: bot.scorecard, settings: bot.settings }));
  const draftRef = useRef(draft);
  const [saveState, setSaveState] = useState<SaveState>('saved');
  const stateRef = useRef<SaveState>('saved');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [issues, setIssues] = useState<LexyIssues>(bot.issues);
  const [serverEstimateSeconds, setServerEstimate] = useState<number | null>(bot.estimate_seconds);
  const [saveCount, setSaveCount] = useState(0);
  const issuesRef = useRef<LexyIssues>(bot.issues);
  const saveCountRef = useRef(0);
  const revisionRef = useRef(bot.revision);
  const serverMaxMinutesRef = useRef(bot.settings.max_minutes);
  /** Bumped on every change; `savedSeq` is the change the server holds. */
  const seq = useRef(0);
  const savedSeq = useRef(0);
  const inFlight = useRef<Promise<void> | null>(null);
  const queued = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useRef(true);

  const setState = useCallback((next: SaveState) => {
    stateRef.current = next;
    if (mounted.current) setSaveState(next);
  }, []);


  const runSave = useCallback((): Promise<void> => {
    if (inFlight.current) {
      queued.current = true;
      return inFlight.current;
    }
    if (!canEdit || stateRef.current === 'conflict' || seq.current === savedSeq.current) return Promise.resolve();
    if (retryTimer.current) {
      clearTimeout(retryTimer.current);
      retryTimer.current = null;
    }
    const sentSeq = seq.current;
    const sent = draftRef.current;
    setState('saving');
    const run = (async () => {
      try {
        const answer = await saveLexyDraft(bot.id, { revision: revisionRef.current, ...sent });
        revisionRef.current = answer.revision;
        savedSeq.current = sentSeq;
        serverMaxMinutesRef.current = sent.settings.max_minutes;
        issuesRef.current = { errors: answer.errors, warnings: answer.warnings };
        saveCountRef.current += 1;
        // The API keeps the scorecard in step with the script; adopt its copy unless something newer was typed.
        if (answer.scorecard && seq.current === sentSeq) {
          const adopted = { ...draftRef.current, scorecard: answer.scorecard };
          draftRef.current = adopted;
          if (mounted.current) setDraft(adopted);
        }
        retryCount.current = 0;
        onSavedRef.current?.({ answer, draft: draftRef.current });
        if (mounted.current) {
          setIssues({ errors: answer.errors, warnings: answer.warnings });
          setServerEstimate(answer.estimate_seconds);
          setSaveCount((n) => n + 1);
          setSaveError(null);
        }
        setState(seq.current === sentSeq ? 'saved' : 'pending');
      } catch (error) {
        if (isRevisionConflict(error)) {
          setState('conflict');
        } else if (saveFailureMayPass(error)) {
          const wait = SAVE_RETRY_MS[Math.min(retryCount.current, SAVE_RETRY_MS.length - 1)] as number;
          retryCount.current += 1;
          if (mounted.current) setSaveError(`Not saved. ${lexyBotErrorCopy(error)} Trying again in ${Math.round(wait / 1000)} seconds.`);
          setState('error');
          if (mounted.current) {
            retryTimer.current = setTimeout(() => {
              retryTimer.current = null;
              if (stateRef.current === 'error') void runSave();
            }, wait);
          }
        } else {
          // As sent, this cannot succeed (a name already used, too many topics...): it waits for a change.
          if (mounted.current) setSaveError(`Not saved. ${lexyBotErrorCopy(error)}`);
          setState('error');
        }
      } finally {
        inFlight.current = null;
        if (queued.current) {
          queued.current = false;
          if (stateRef.current !== 'conflict' && stateRef.current !== 'error' && seq.current !== savedSeq.current) void runSave();
        }
      }
    })();
    inFlight.current = run;
    return run;
  }, [bot.id, canEdit, setState]);

  // Leaving the page (another route) sends what is waiting instead of dropping it.
  const runSaveRef = useRef(runSave);
  runSaveRef.current = runSave;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timer.current) clearTimeout(timer.current);
      if (retryTimer.current) clearTimeout(retryTimer.current);
      // Sent even after a failed save: leaving must not drop the edits. Only a conflict is never sent.
      if (stateRef.current !== 'conflict' && seq.current !== savedSeq.current) void runSaveRef.current();
    };
  }, []);

  const schedule = useCallback((delay: number) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      if (stateRef.current !== 'conflict') void runSave();
    }, delay);
  }, [runSave]);

  const update = useCallback((change: (draft: BotDraft) => BotDraft) => {
    if (!canEdit) return;
    const next = normalise(change(draftRef.current));
    draftRef.current = next;
    setDraft(next);
    seq.current += 1;
    // After a conflict the text stays on screen (the TA can copy it), but nothing is sent until Reload.
    if (stateRef.current === 'conflict') return;
    // A new change is a new attempt, after a failure too.
    if (stateRef.current !== 'saving') setState('pending');
    schedule(AUTOSAVE_DELAY_MS);
  }, [canEdit, schedule, setState]);

  const saveSoon = useCallback(() => {
    if (seq.current !== savedSeq.current && stateRef.current !== 'conflict') schedule(0);
  }, [schedule]);

  const retry = useCallback(() => {
    if (stateRef.current !== 'error') return;
    setState('pending');
    schedule(0);
  }, [schedule, setState]);

  const flush = useCallback(async (): Promise<boolean> => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    if (stateRef.current === 'error') setState('pending');
    // At most a few rounds: a change typed during a save is sent right after it.
    for (let round = 0; round < 5; round += 1) {
      if (inFlight.current) await inFlight.current;
      if (stateRef.current === 'conflict' || stateRef.current === 'error') return false;
      if (seq.current === savedSeq.current) return true;
      await runSave();
    }
    return seq.current === savedSeq.current;
  }, [runSave, setState]);

  // Leaving with unsaved changes asks first.
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (stateRef.current === 'saved' || stateRef.current === 'conflict') return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  return {
    draft,
    update,
    saveState,
    saveError,
    saveSoon,
    retry,
    flush,
    revision: () => revisionRef.current,
    issues,
    serverEstimateSeconds,
    saveCount,
    currentIssues: () => issuesRef.current,
    replaceIssues: (next: LexyIssues) => {
      issuesRef.current = next;
      setIssues(next);
    },
    currentSaveCount: () => saveCountRef.current,
    hasUnsaved: () => seq.current !== savedSeq.current,
    changeCount: () => seq.current,
    savedChangeCount: () => savedSeq.current,
    serverMaxMinutes: () => serverMaxMinutesRef.current,
  };
}
