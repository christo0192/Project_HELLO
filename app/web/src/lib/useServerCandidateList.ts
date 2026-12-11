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
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiErrorCopy } from './api-error-copy';
import {
  anchorFor,
  fetchCandidateFacets,
  fetchCandidatePage,
  forgetAnchors,
  isShownError,
  isUnsupportedListQuery,
  markUnsupportedListQuery,
  pageLimitOf,
  ServerListUnsupported,
  rememberAnchor,
  type CandidateFacetsAnswer,
  type CandidatePageAnswer,
} from './candidate-list-server';
import type { CandidateListView } from '../components/talent/candidateFilters';

/** How long a read with `pending_refresh` waits before it is asked once more. */
export const PENDING_REFRESH_RETRY_MS = 2000;

export interface ServerRead<T> {
  /** The latest answer; it stays while a newer read is out. */
  answer: T | null;
  /** The key the answer was read for. */
  answerKey: string | null;
  /** A read for the current key is out. */
  loading: boolean;
  /** The current key's read failed: copy for the page. */
  error: string | null;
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
  /** Candidates whose facts were still being refreshed when the newest answer was read. */
  pending: number;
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
}

const EMPTY_READ = { answer: null, answerKey: null, loading: false, error: null };

export function useServerCandidateList({ enabled: on, filterQuery, view, userKey, unsupportedKey }: ServerCandidateListArgs): ServerCandidateList {
  // A query the server cannot filter is the legacy list's (the page reads `useUnsupportedListQuery`).
  const enabled = on && !isUnsupportedListQuery(unsupportedKey);
  const [pageNonce, setPageNonce] = useState(0);
  const [facetsNonce, setFacetsNonce] = useState(0);
  const [page, setPage] = useState<ServerPageRead>({ ...EMPTY_READ, effectivePage: view.page });
  const [facets, setFacets] = useState<ServerRead<CandidateFacetsAnswer>>(EMPTY_READ);

  // Not asking (off, waiting for the jobs, or a query shown from the legacy list): no answer is kept,
  // so the next query the server answers never opens on this one's rows or counts.
  useEffect(() => {
    if (enabled) return;
    setPage((current) => (current.answer === null && current.error === null && !current.loading ? current : { ...EMPTY_READ, effectivePage: view.page }));
    setFacets((current) => (current.answer === null && current.error === null && !current.loading ? current : EMPTY_READ));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);

  const listKey = `${userKey ?? ''}|${filterQuery}|${view.size}|${view.sort ?? ''}|${view.dir}`;
  const pageKey = `${listKey}|${view.page}`;
  const facetsKey = filterQuery;

  // ── Rows ───────────────────────────────────────────────────────────
  useEffect(() => {
    if (!enabled) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    const key = pageKey;
    setPage((current) => ({ ...current, loading: true, error: null }));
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
    const byNumber = (target: number) => fetchCandidatePage(paramsFor(target), {}, signal);

    (async () => {
      let target = view.page;
      let answer: CandidatePageAnswer;
      if (target > limit) {
        const after = anchorFor(listKey, target);
        answer = after ? await fetchCandidatePage(paramsFor(null), { after }, signal) : await byNumber(limit);
        if (!after) target = limit;
        else if (answer.anchor_missing || answer.capped) {
          // The row the page was read after has gone (or is no longer this user's): start again from
          // the last numbered page.
          forgetAnchors(listKey);
          target = limit;
          answer = await byNumber(limit);
        }
      } else {
        answer = await byNumber(target);
        const counted = answer.total ?? 0;
        if (answer.rows.length === 0 && counted > 0 && target > 1) {
          const last = Math.min(Math.max(1, Math.ceil(counted / view.size)), limit);
          if (last < target) {
            target = last;
            answer = await byNumber(last);
          }
        }
      }
      const lastRow = answer.rows[answer.rows.length - 1];
      if (lastRow) rememberAnchor(listKey, target, lastRow.id);
      if (signal.aborted) return;
      // A page past row 2,000 is answered without counting (`total: null`): the last known total stays.
      setPage((current) => ({
        answer: answer.total === null ? { ...answer, total: current.answer?.total ?? null } : answer,
        answerKey: key,
        loading: false,
        error: null,
        effectivePage: target,
      }));
    })().catch((error: unknown) => {
      if (signal.aborted) return;
      if (error instanceof ServerListUnsupported) markUnsupportedListQuery(unsupportedKey);
      if (!isShownError(error)) return;
      setPage((current) => ({ ...current, loading: false, error: apiErrorCopy(error) }));
    });
    return () => controller.abort();
    // `view.*` and `filterQuery` are inside `pageKey` / `listKey`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, pageKey, pageNonce]);

  // ── Counts ─────────────────────────────────────────────────────────
  useEffect(() => {
    if (!enabled) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    const key = facetsKey;
    setFacets((current) => ({ ...current, loading: true, error: null }));
    fetchCandidateFacets(new URLSearchParams(filterQuery), signal)
      .then((answer) => {
        if (signal.aborted) return;
        setFacets({ answer, answerKey: key, loading: false, error: null });
      })
      .catch((error: unknown) => {
        if (signal.aborted) return;
        if (error instanceof ServerListUnsupported) markUnsupportedListQuery(unsupportedKey);
        if (!isShownError(error)) return;
        setFacets((current) => ({ ...current, loading: false, error: apiErrorCopy(error) }));
      });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, facetsKey, facetsNonce]);

  // ── Counts a few seconds behind: ask once more after 2 s ───────────
  const pageCurrent = page.answerKey === pageKey ? page.answer : null;
  const facetsCurrent = facets.answerKey === facetsKey ? facets.answer : null;
  const pending = Math.max(pageCurrent?.pending_refresh ?? 0, facetsCurrent?.pending_refresh ?? 0);
  const retriedFor = useRef<string | null>(null);
  const pendingKey = `${pageKey}#${facetsKey}`;
  useEffect(() => {
    if (!enabled || pending <= 0 || retriedFor.current === pendingKey) return undefined;
    const timer = window.setTimeout(() => {
      retriedFor.current = pendingKey;
      setPageNonce((n) => n + 1);
      setFacetsNonce((n) => n + 1);
    }, PENDING_REFRESH_RETRY_MS);
    return () => window.clearTimeout(timer);
  }, [enabled, pending, pendingKey]);

  const reloadPage = useCallback(() => setPageNonce((n) => n + 1), []);
  const reloadFacets = useCallback(() => setFacetsNonce((n) => n + 1), []);
  const reload = useCallback(() => {
    setPageNonce((n) => n + 1);
    setFacetsNonce((n) => n + 1);
  }, []);

  return { page, facets, pageKey, facetsKey, pending, reload, reloadPage, reloadFacets };
}
