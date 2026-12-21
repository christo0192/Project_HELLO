/**
 * The Candidates page's reads in server mode (M045 S11, design 3d and 3m): one page of rows from
 * `/api/candidates/page` and the counts from `/api/candidates/facets`, asked IN PARALLEL whenever the
 * URL changes, each with its own loading and error state, so a failed count read never blanks the
 * table and a failed page never blanks the counts.
 *
 *   - The URL stays the single source of state: the caller passes the filters' canonical query and the
 *     view (page, size, sort). Counts do not depend on the view, so a page turn reads only rows.
 *   - A newer read cancels the one in flight (AbortController), and an answer is kept only when it
 *     belongs to the read asked last, so an out-of-order answer never overwrites a newer one.
 *   - While a new read is out, the last answer stays on screen (the list does not blank on every tick),
 *     and `loading` says so (the page marks the region busy).
 *   - Page numbers reach row 2,000 (`page_limit` = 2000 / size). Past it each page is read `after` the
 *     last row of the page before (keyset; lib/candidate-list-server.ts keeps those anchors in memory).
 *     A page past the limit with no anchor (a reload or a pasted link) opens the last numbered page, as
 *     a page past the end opens the last page: `effectivePage` says which page is shown.
 *   - `pending_refresh` above 0 (counts may be seconds behind the newest change): the reads are asked
 *     once more after 2 s.
 *   - A 404 (the API was switched back) is not an error: the tab has switched to the legacy list and
 *     the caller's mode flips with it.
 *   - M045 S14, the data cache: every answer is kept in the tab's cache (lib/query, keys
 *     `candidatePage` / `candidateFacets` under the signed-in person's prefix). A visit or a URL whose
 *     answer is held and fresh (30 s) shows it at once and asks nothing; a held answer that is not fresh
 *     shows at once while it is read again. Retry, Refresh and the pending re-ask always read again.
 *     These reads may refresh the read model's rows while answering, so they are never prefetched and
 *     never refetched on focus. Outside the cache's provider nothing is held: every read is made, as before.
 *     An answer whose filters hold a typed search term (a candidate's name, email or phone) is held only
 *     for this visit: when the page goes, every searched page and count is forgotten (keys.ts
 *     `isSearchedCandidateListKey`), so a search term and its answer never sit in memory after it.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiErrorCopy } from './api-error-copy';
import {
  anchorFor,
  fetchCandidateFacets,
  fetchCandidatePage,
  forgetAnchors,
  isFullRubricGroup,
  isShownError,
  isUnsupportedListQuery,
  markBucketFilterRefused,
  markUnsupportedListQuery,
  pageLimitOf,
  ServerListUnsupported,
  rememberAnchor,
  type CandidateFacetsAnswer,
  type CandidatePageAnswer,
  type ServerRubricGroup,
} from './candidate-list-server';
import type { CandidateListView } from '../components/talent/candidateFilters';
import { FRESH, isSearchedCandidateListKey, queryKeys } from './query/keys';
import { cachedAnswer, cancelRead, fetchThroughCache, useAppQueryClient, useQueryPrefix } from './query/scope';

/** What the cache holds for one page address: the answer and the page it settled on. */
interface HeldPage {
  answer: CandidatePageAnswer;
  target: number;
}

/** How long a read with `pending_refresh` waits before it is asked once more. */
export const PENDING_REFRESH_RETRY_MS = 2000;
/** A held Rubric group older than this is counted again on the next counts read. */
export const RUBRIC_GROUP_MAX_AGE_MS = 60_000;

/** One held Rubric group: when it was counted, and whether it may stand in for a recount. */
interface HeldGroup {
  group: ServerRubricGroup;
  at: number;
  /** False when its answer said the facts were still catching up (or a re-ask asked for fresh counts). */
  settled: boolean;
}

export interface ServerRead<T> {
  /** The latest answer; it stays while a newer read is out. */
  answer: T | null;
  /** The key the answer was read for. */
  answerKey: string | null;
  /** A read for the current key is out. */
  loading: boolean;
  /** The last read that failed: copy for the page (kept until a read succeeds). */
  error: string | null;
  /** The key the failed read was for (an error is this address's only when this is its key). */
  errorKey?: string | null;
}

export interface ServerPageRead extends ServerRead<CandidatePageAnswer> {
  /** The page the answer shows (a page past the end or past reach opens the last one it can). */
  effectivePage: number;
}

export interface ServerCandidateList {
  page: ServerPageRead;
  facets: ServerRead<CandidateFacetsAnswer>;
  /** The keys the reads are for now: an answer is current when its key is this. */
  pageKey: string;
  facetsKey: string;
  /** Candidates (in the caller's whole scope, capped) whose facts were still being refreshed. */
  pending: number;
  /** What the page says about it: nothing, "Updating counts…", or "Counts may be a few seconds behind." */
  pendingState: 'none' | 'updating' | 'behind';
  /**
   * The Rubric group for the current `rubricGroupKey`, as last counted in full; null when none is held
   * yet for this key (the page then hides the group, as the legacy page does before its data). Never
   * another key's group, and never read from another address's counts answer.
   */
  rubricGroup: ServerRubricGroup | null;
  /** Ask both again (Retry, after an upload). */
  reload: () => void;
  reloadPage: () => void;
  reloadFacets: () => void;
}

export interface ServerCandidateListArgs {
  /** Server mode and nothing to wait for (a `job` in the URL waits for the jobs read). */
  enabled: boolean;
  /** The filters' canonical query string (buildCandidateSearch). */
  filterQuery: string;
  view: CandidateListView;
  /** The signed-in user: keyset anchors are kept per user. */
  userKey: string | null;
  /**
   * The page's own key for this query (its canonical filter string). A 422 `unsupported_filter` marks
   * it, and the page then shows this query from the legacy list; nothing is asked for it here.
   */
  unsupportedKey: string;
  /**
   * The Rubric group's own key (scope, role, job, job state) when the applied job's agent has a rubric,
   * else null. Its counts depend on nothing else, so the group is asked once per key and kept here; every
   * other counts read tells the server not to count it (`rubric_group=0`).
   */
  rubricGroupKey?: string | null;
}

const EMPTY_READ = { answer: null, answerKey: null, loading: false, error: null };

/**
 * A 422: a refusal naming `bucket` (an API or database before 0227) turns the bucket filter off for the
 * tab (the page drops it from the address and asks again); any other is that query's (the legacy list).
 */
function refuse(error: ServerListUnsupported, unsupportedKey: string): void {
  if (error.keys.includes('bucket')) markBucketFilterRefused();
  else markUnsupportedListQuery(unsupportedKey);
}

export function useServerCandidateList({ enabled: on, filterQuery, view, userKey, unsupportedKey, rubricGroupKey = null }: ServerCandidateListArgs): ServerCandidateList {
  /** The last full Rubric group per key (memory only, this page's life); a Retry or Refresh lets go. */
  const groups = useRef(new Map<string, HeldGroup>());
  /** Bumped when a group is stored, so the page draws it. */
  const [, setGroupsVersion] = useState(0);
  // A query the server cannot filter is the legacy list's (the page reads `useUnsupportedListQuery`).
  const enabled = on && !isUnsupportedListQuery(unsupportedKey);
  const [pageNonce, setPageNonce] = useState(0);
  const [facetsNonce, setFacetsNonce] = useState(0);
  // M045 S14: the tab's cache, and the keys this address's answers are held under.
  const cache = useAppQueryClient();
  const prefix = useQueryPrefix();
  const pageCacheKey = queryKeys.candidatePage(prefix, filterQuery, { size: view.size, sort: view.sort ?? null, dir: view.dir, page: view.page });
  const facetsCacheKey = queryKeys.candidateFacets(prefix, filterQuery);
  const [page, setPage] = useState<ServerPageRead>(() => {
    const held = on ? cachedAnswer<HeldPage>(cache, pageCacheKey, FRESH.candidateList) : undefined;
    return held
      ? { answer: held.data.answer, answerKey: pageKeyOf(userKey, filterQuery, view), loading: false, error: null, effectivePage: held.data.target }
      : { ...EMPTY_READ, effectivePage: view.page };
  });
  const [facets, setFacets] = useState<ServerRead<CandidateFacetsAnswer>>(() => {
    const held = on ? cachedAnswer<CandidateFacetsAnswer>(cache, facetsCacheKey, FRESH.candidateList) : undefined;
    if (!held) return EMPTY_READ;
    if (rubricGroupKey !== null && isFullRubricGroup(held.data.rubric)) {
      groups.current.set(rubricGroupKey, { group: held.data.rubric, at: Date.now(), settled: held.data.pending_refresh === 0 });
    }
    return { answer: held.data, answerKey: filterQuery, loading: false, error: null, errorKey: null };
  });
  /** The nonces the last reads were made for: a new nonce (Retry, Refresh, the re-ask) always reads again. */
  const pageNonceRead = useRef(pageNonce);
  const facetsNonceRead = useRef(facetsNonce);

  // Not asking (off, waiting for the jobs, or a query shown from the legacy list): no answer is kept,
  // so the next query the server answers never opens on this one's rows or counts.
  useEffect(() => {
    if (enabled) return;
    setPage((current) => (current.answer === null && current.error === null && !current.loading ? current : { ...EMPTY_READ, effectivePage: view.page }));
    setFacets((current) => (current.answer === null && current.error === null && !current.loading ? current : EMPTY_READ));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);

  const listKey = listKeyOf(userKey, filterQuery, view);
  const pageKey = pageKeyOf(userKey, filterQuery, view);
  const facetsKey = filterQuery;

  /**
   * The page a read settled on when it is not the address's (past the end, or past row 2,000 with no
   * way to reach it). The page rewrites its address to that page (`effectivePage`), and that address's
   * read then takes this answer instead of asking again.
   */
  const settledRef = useRef<{ listKey: string; page: number; answer: CandidatePageAnswer } | null>(null);

  // ── Rows ───────────────────────────────────────────────────────────
  useEffect(() => {
    if (!enabled) return undefined;
    const key = pageKey;
    const settled = settledRef.current;
    settledRef.current = null;
    if (settled && settled.listKey === listKey && settled.page === view.page) {
      setPage({ answer: settled.answer, answerKey: key, loading: false, error: null, effectivePage: view.page });
      return undefined;
    }
    const forced = pageNonce !== pageNonceRead.current;
    pageNonceRead.current = pageNonce;
    const cacheKey = pageCacheKey;
    let cancelled = false;
    const apply = ({ answer, target }: HeldPage) => {
      if (target !== view.page) settledRef.current = { listKey, page: target, answer };
      // A page past row 2,000 is answered without counting (`total: null`): the last known total stays.
      setPage((current) => ({
        answer: answer.total === null ? { ...answer, total: current.answer?.total ?? null } : answer,
        answerKey: key,
        loading: false,
        error: null,
        effectivePage: target,
      }));
    };
    const held = forced ? undefined : cachedAnswer<HeldPage>(cache, cacheKey, FRESH.candidateList);
    if (held?.fresh) {
      apply(held.data);
      return undefined;
    }
    // A held answer for this address shows at once while it is read again; otherwise the last one stays.
    setPage((current) =>
      held
        ? { answer: held.data.answer, answerKey: key, loading: true, error: null, effectivePage: held.data.target }
        : { ...current, loading: true, error: null },
    );
    const filterParams = new URLSearchParams(filterQuery);
    const paramsFor = (target: number | null) => {
      const params = new URLSearchParams(filterParams);
      if (view.sort) {
        params.set('sort', view.sort);
        if (view.dir === 'asc') params.set('dir', 'asc');
      }
      if (view.size !== 10) params.set('size', String(view.size));
      if (target !== null && target > 1) params.set('page', String(target));
      return params;
    };
    const limit = pageLimitOf(view.size);
    /** The last page that holds rows, by number (never past the page-number limit). */
    const lastPageOf = (total: number | null) => Math.min(Math.max(1, Math.ceil((total ?? 0) / view.size)), limit);

    const readPage = async (signal: AbortSignal): Promise<HeldPage> => {
      const byNumber = (target: number) => fetchCandidatePage(paramsFor(target), {}, signal);
      let target = view.page;
      let answer: CandidatePageAnswer;
      if (target > limit) {
        const after = anchorFor(listKey, target);
        if (after) {
          answer = await fetchCandidatePage(paramsFor(null), { after }, signal);
          if (answer.anchor_missing || answer.capped) {
            // The row the page was read after has gone (or is no longer this user's): start again from
            // the last numbered page.
            forgetAnchors(listKey);
            target = limit;
            answer = await byNumber(limit);
          }
        } else {
          target = limit;
          answer = await byNumber(limit);
        }
      } else {
        answer = await byNumber(target);
      }
      // Past the end (rows removed since, or a link to a page the list no longer has): the last page
      // that holds rows, so the reader always lands on rows or on the real empty state.
      if (answer.rows.length === 0 && (answer.total ?? 0) > 0 && target > 1) {
        const last = lastPageOf(answer.total);
        if (last < target || answer.page === null) {
          target = last;
          answer = await byNumber(last);
        }
      }
      const lastRow = answer.rows[answer.rows.length - 1];
      if (lastRow) rememberAnchor(listKey, target, lastRow.id);
      return { answer, target };
    };
    fetchThroughCache(cache, cacheKey, readPage, { staleTime: FRESH.candidateList, fresh: forced })
      .then((value) => {
        if (cancelled) return;
        // Facts still catching up: held, but read again on the next visit.
        if (value.answer.pending_refresh > 0) void cache.client.invalidateQueries({ queryKey: cacheKey, exact: true, refetchType: 'none' });
        apply(value);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (error instanceof ServerListUnsupported) refuse(error, unsupportedKey);
        if (!isShownError(error)) return;
        setPage((current) => ({ ...current, loading: false, error: apiErrorCopy(error) }));
      });
    // A newer read cancels this one: its request is aborted (the cache keeps any answer held before it).
    return () => {
      cancelled = true;
      cancelRead(cache, cacheKey);
    };
    // `view.*` and `filterQuery` are inside `pageKey` / `listKey`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, pageKey, pageNonce]);

  // ── Counts ─────────────────────────────────────────────────────────
  useEffect(() => {
    if (!enabled) return undefined;
    const key = facetsKey;
    const groupKey = rubricGroupKey;
    const forced = facetsNonce !== facetsNonceRead.current;
    facetsNonceRead.current = facetsNonce;
    const cacheKey = facetsCacheKey;
    let cancelled = false;
    const apply = (answer: CandidateFacetsAnswer) => {
      // A newly counted group is held (a skipped answer carries the held one, which keeps its age).
      const current = groupKey !== null ? groups.current.get(groupKey) : undefined;
      if (groupKey !== null && isFullRubricGroup(answer.rubric) && answer.rubric !== current?.group) {
        groups.current.set(groupKey, { group: answer.rubric, at: Date.now(), settled: answer.pending_refresh === 0 });
      }
      setGroupsVersion((n) => n + 1);
      setFacets({ answer, answerKey: key, loading: false, error: null, errorKey: null });
    };
    const cached = forced ? undefined : cachedAnswer<CandidateFacetsAnswer>(cache, cacheKey, FRESH.candidateList);
    if (cached?.fresh) {
      apply(cached.data);
      return undefined;
    }
    // A failure stays on screen until a read succeeds: the notice is not taken down and put back (and
    // so announced again) on every keystroke while the counts keep failing. A held answer for this
    // address shows at once while it is read again.
    setFacets((current) => (cached ? { ...current, answer: cached.data, answerKey: key, loading: true } : { ...current, loading: true }));
    const held = groupKey !== null ? groups.current.get(groupKey) : undefined;
    // The group may be skipped only when it is held, settled (its facts were not catching up) and
    // younger than a minute; otherwise it is counted again with this read.
    const reusable = held !== undefined && held.settled && Date.now() - held.at < RUBRIC_GROUP_MAX_AGE_MS;
    const readFacets = async (signal: AbortSignal): Promise<CandidateFacetsAnswer> => {
      let answer = await fetchCandidateFacets(new URLSearchParams(filterQuery), signal, { skipGroup: reusable });
      if (answer.rubric && !isFullRubricGroup(answer.rubric)) {
        // Not counted this time: the group held for this job, never a blank one; none usable, so asked
        // once in full.
        answer = held && reusable
          ? { ...answer, rubric: held.group }
          : await fetchCandidateFacets(new URLSearchParams(filterQuery), signal);
      }
      return answer;
    };
    fetchThroughCache(cache, cacheKey, readFacets, { staleTime: FRESH.candidateList, fresh: forced })
      .then((answer) => {
        if (cancelled) return;
        // Facts still catching up: held, but read again on the next visit.
        if (answer.pending_refresh > 0) void cache.client.invalidateQueries({ queryKey: cacheKey, exact: true, refetchType: 'none' });
        apply(answer);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (error instanceof ServerListUnsupported) refuse(error, unsupportedKey);
        if (!isShownError(error)) return;
        setFacets((current) => ({ ...current, loading: false, error: apiErrorCopy(error), errorKey: key }));
      });
    return () => {
      cancelled = true;
      cancelRead(cache, cacheKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, facetsKey, facetsNonce, rubricGroupKey]);

  // ── Searched answers are held for this visit only ─────────────────
  // When the page goes, every page and count asked with a typed search term is forgotten (a read still
  // in flight is cancelled with it); unsearched answers stay and paint on a revisit.
  useEffect(() => {
    if (!cache.caching) return undefined;
    const { client } = cache;
    return () => {
      client.removeQueries({ predicate: (query) => isSearchedCandidateListKey(query.queryKey) });
    };
  }, [cache]);

  // ── Counts a few seconds behind: ask once more after 2 s ───────────
  const pageCurrent = page.answerKey === pageKey ? page.answer : null;
  const facetsCurrent = facets.answerKey === facetsKey ? facets.answer : null;
  const pending = Math.max(pageCurrent?.pending_refresh ?? 0, facetsCurrent?.pending_refresh ?? 0);
  const [retriedFor, setRetriedFor] = useState<string | null>(null);
  const pendingKey = `${pageKey}#${facetsKey}`;
  useEffect(() => {
    if (!enabled || pending <= 0 || retriedFor === pendingKey) return undefined;
    const timer = window.setTimeout(() => {
      setRetriedFor(pendingKey);
      // The re-ask counts the Rubric group afresh too: its numbers caught up with the rows.
      const held = rubricGroupKey !== null ? groups.current.get(rubricGroupKey) : undefined;
      if (held) held.settled = false;
      setPageNonce((n) => n + 1);
      setFacetsNonce((n) => n + 1);
    }, PENDING_REFRESH_RETRY_MS);
    return () => window.clearTimeout(timer);
  }, [enabled, pending, pendingKey, retriedFor, rubricGroupKey]);
  /**
   * `pending_refresh` counts the caller's whole scope (capped), not this view, so no number is shown:
   * `updating` until the one re-ask, then `behind` while the answer still says so (the page offers a
   * manual refresh).
   */
  const pendingState: 'none' | 'updating' | 'behind' =
    !enabled || pending <= 0 ? 'none' : retriedFor === pendingKey ? 'behind' : 'updating';

  const reloadPage = useCallback(() => setPageNonce((n) => n + 1), []);
  const reloadFacets = useCallback(() => {
    groups.current.clear();
    setFacetsNonce((n) => n + 1);
  }, []);
  const reload = useCallback(() => {
    groups.current.clear();
    setPageNonce((n) => n + 1);
    setFacetsNonce((n) => n + 1);
  }, []);

  const rubricGroup = rubricGroupKey !== null ? groups.current.get(rubricGroupKey)?.group ?? null : null;

  return { page, facets, pageKey, facetsKey, pending, pendingState, rubricGroup, reload, reloadPage, reloadFacets };
}

/** The list's own key (user, filters, size, sort): keyset anchors are kept per list. */
function listKeyOf(userKey: string | null, filterQuery: string, view: CandidateListView): string {
  return `${userKey ?? ''}|${filterQuery}|${view.size}|${view.sort ?? ''}|${view.dir}`;
}

/** One page's key within its list. */
function pageKeyOf(userKey: string | null, filterQuery: string, view: CandidateListView): string {
  return `${listKeyOf(userKey, filterQuery, view)}|${view.page}`;
}
