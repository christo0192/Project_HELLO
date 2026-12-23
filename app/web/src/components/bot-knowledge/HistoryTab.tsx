/**
 * Bot knowledge (M057), History: who changed what and when, newest first, with "Load more". A row opens
 * to the text after the change and the earlier text, as a word diff: removed words struck through, added
 * words underlined (never colour alone). "Restore this text" (not on an item's newest change, unless
 * that change archived it) asks
 * first. On a live item the restored text waits as changes not live yet; on an archived item it comes
 * back as a draft. The settings never change.
 *
 * With `itemId` it shows one item's history (opened from a card); `openNewest` opens its newest row.
 * The word diff is worked out only for an open row. A reload keeps the rows on screen until the answer,
 * so focus stays where it was. Someone else changing the item first: the list reloads and says so.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { api } from '../../api';
import { formatDateTime, formatRelative } from '../../lib/datetime';
import { wordDiff } from '../../lib/bot-knowledge';
import type { KnowledgeRevision } from '../../lib/bot-knowledge-types';
import { Button, Dialog, EmptyPanel, ErrorPanel, InlineNotice, LoadingPanel } from '../design';
import { BOT_LABELS, COPY, HEADING_LABELS, HISTORY_ACTION_WORDS } from './botKnowledgeCopy';
import { errorCode, knowledgeErrorLine, overLimitLine } from './botKnowledgeErrors';

type State =
  | { status: 'loading' }
  | { status: 'ready'; items: KnowledgeRevision[]; next: string | null; more: 'idle' | 'loading' | 'failed' }
  | { status: 'failed'; message: string };

export interface HistoryTabProps {
  itemId?: string | null;
  /** Open the newest row once it has loaded (an item's history opened from its card). */
  openNewest?: boolean;
  jobName: (id: string | null, fallback?: string | null) => string;
  reloadKey?: number;
  onChanged: (message: string | null) => void;
  /** The item changed under us (a version conflict): the page's other lists should read again. */
  onStale?: () => void;
  now?: Date;
}

function Diff({ before, after }: { before: string; after: string }) {
  const parts = wordDiff(before, after);
  return (
    <p className="whitespace-pre-wrap break-words text-body text-ink [overflow-wrap:anywhere]">
      {parts.map((p, i) => {
        const space = i > 0 ? ' ' : '';
        if (p.kind === 'removed') {
          return (
            <span key={i}>
              {space}
              <del className="text-ink-secondary line-through">
                <span className="sr-only">removed: </span>
                {p.text}
              </del>
            </span>
          );
        }
        if (p.kind === 'added') {
          return (
            <span key={i}>
              {space}
              <ins className="underline decoration-2 underline-offset-2">
                <span className="sr-only">added: </span>
                {p.text}
              </ins>
            </span>
          );
        }
        return (
          <span key={i}>
            {space}
            {p.text}
          </span>
        );
      })}
    </p>
  );
}

export function HistoryTab({ itemId = null, openNewest = false, jobName, reloadKey = 0, onChanged, onStale, now }: HistoryTabProps) {
  const [state, setState] = useState<State>({ status: 'loading' });
  const [reload, setReload] = useState(0);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [restoring, setRestoring] = useState<{ rev: KnowledgeRevision; version: number; current: KnowledgeRevision } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const uid = useId().replace(/:/g, '');
  const openedNewest = useRef(false);
  const lastItem = useRef<string | null | undefined>(undefined);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const read = (cursor: string | null, signal?: AbortSignal) =>
    itemId ? api.getBotKnowledgeItemHistory(itemId, cursor, signal) : api.getBotKnowledgeHistory(cursor, signal);

  useEffect(() => {
    const ctrl = new AbortController();
    // A new item shows loading; a reload of the same list keeps the rows on screen until the answer.
    const sameList = lastItem.current === itemId;
    lastItem.current = itemId;
    setState((s) => (sameList && s.status === 'ready' ? s : { status: 'loading' }));
    Promise.resolve()
      .then(() => read(null, ctrl.signal))
      .then((res) => {
        if (!ctrl.signal.aborted) {
          const items = Array.isArray(res?.items) ? res.items : [];
          setState({ status: 'ready', items, next: res?.next_cursor ?? null, more: 'idle' });
          if (openNewest && !openedNewest.current && items[0]) {
            openedNewest.current = true;
            setOpen((o) => new Set(o).add(items[0].id));
          }
        }
      })
      .catch((e: unknown) => {
        if (!ctrl.signal.aborted) {
          const line = knowledgeErrorLine(e, 'load');
          setState({ status: 'failed', message: line === COPY.loadFailed ? COPY.historyFailed : line });
        }
      });
    return () => ctrl.abort();
    // `read` closes over itemId only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemId, reload, reloadKey]);

  async function loadMore() {
    if (state.status !== 'ready' || !state.next) return;
    const cursor = state.next;
    setState({ ...state, more: 'loading' });
    try {
      const res = await read(cursor);
      if (!mountedRef.current) return;
      setState((s) =>
        s.status === 'ready'
          ? { status: 'ready', items: [...s.items, ...(Array.isArray(res?.items) ? res.items : [])], next: res?.next_cursor ?? null, more: 'idle' }
          : s,
      );
    } catch {
      if (mountedRef.current) setState((s) => (s.status === 'ready' ? { ...s, more: 'failed' } : s));
    }
  }

  async function restore() {
    if (!restoring) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.restoreBotKnowledgeItem(restoring.rev.item_id, restoring.rev.id, restoring.version);
      if (!mountedRef.current) return;
      setRestoring(null);
      onChanged(res?.item?.status === 'live' ? COPY.restoredLive : COPY.restored);
      setReload((n) => n + 1);
    } catch (e) {
      if (!mountedRef.current) return;
      setRestoring(null);
      setError(errorCode(e) === 'over_limit' ? overLimitLine(e, (id) => jobName(id)) : knowledgeErrorLine(e, 'restore'));
      if (errorCode(e) === 'version_conflict') onStale?.();
      setReload((n) => n + 1);
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  // The newest change of each item (the list is newest first): its version is the item's version now,
  // and it is the text in force, so it offers no restore.
  const newest = new Map<string, KnowledgeRevision>();
  if (state.status === 'ready') {
    for (const r of state.items) if (!newest.has(r.item_id)) newest.set(r.item_id, r);
  }

  return (
    <div className="min-w-0 space-y-4">
      {error && (
        <InlineNotice tone="danger" role="alert">
          {error}
        </InlineNotice>
      )}
      {state.status === 'loading' && <LoadingPanel label={COPY.historyLoading} compact />}
      {state.status === 'failed' && <ErrorPanel message={state.message} onRetry={() => setReload((n) => n + 1)} compact />}
      {state.status === 'ready' && state.items.length === 0 && <EmptyPanel compact title={COPY.historyEmpty} />}
      {state.status === 'ready' && state.items.length > 0 && (
        <ol className="space-y-2">
          {state.items.map((r) => {
            const expanded = open.has(r.id);
            const who = r.actor_name ?? 'Someone';
            const job = r.job_mapping_id === null ? 'All jobs' : jobName(r.job_mapping_id, r.job_title);
            const isNewest = newest.get(r.item_id)?.id === r.id;
            const current = newest.get(r.item_id);
            const panelId = `bk-rev-${uid}-${r.id}`;
            return (
              <li key={r.id} className="glass-sunken min-w-0 space-y-2 rounded-control p-3">
                <button
                  type="button"
                  aria-expanded={expanded}
                  aria-controls={panelId}
                  onClick={() =>
                    setOpen((s) => {
                      const next = new Set(s);
                      if (next.has(r.id)) next.delete(r.id);
                      else next.add(r.id);
                      return next;
                    })
                  }
                  className="flex w-full min-w-0 items-start justify-between gap-3 rounded-control text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
                >
                  <span className="min-w-0 break-words text-label text-ink [overflow-wrap:anywhere]">
                    {who} {HISTORY_ACTION_WORDS[r.action] ?? 'changed'} &lsquo;{HEADING_LABELS[r.heading]}&rsquo; ({BOT_LABELS[r.bot]}, {job}){' '}
                    <span className="text-ink-tertiary">
                      <time dateTime={r.at} title={formatDateTime(r.at)}>
                        {formatRelative(r.at, now)}
                      </time>
                    </span>
                  </span>
                  <span aria-hidden="true" className="shrink-0 text-ink-tertiary">
                    {expanded ? '▴' : '▾'}
                  </span>
                </button>
                <div id={panelId} hidden={!expanded} className="min-w-0 space-y-3 pt-1">
                  {r.question && (
                    <p className="break-words text-label text-ink-secondary [overflow-wrap:anywhere]">Candidates ask: {r.question}</p>
                  )}
                  {!expanded ? null : r.previous ? (
                    <>
                      <p className="text-meta text-ink-tertiary">Changes (struck through: removed; underlined: added)</p>
                      <Diff before={r.previous.body} after={r.body} />
                      <div className="space-y-1">
                        <p className="text-meta text-ink-tertiary">Earlier text</p>
                        <p className="whitespace-pre-wrap break-words text-label text-ink-secondary [overflow-wrap:anywhere]">{r.previous.body}</p>
                      </div>
                    </>
                  ) : (
                    <p className="whitespace-pre-wrap break-words text-body text-ink [overflow-wrap:anywhere]">{r.body}</p>
                  )}
                  {(!isNewest || r.status === 'archived') && current && (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={(e) => {
                        openerRef.current = e.currentTarget;
                        setRestoring({ rev: r, version: current.item_version, current });
                      }}
                    >
                      {COPY.restoreText}
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}
      {state.status === 'ready' && state.next && (
        <div className="flex flex-col items-center gap-2">
          {state.more === 'failed' && (
            <InlineNotice tone="danger" role="alert">
              {COPY.historyFailed}
            </InlineNotice>
          )}
          <Button variant="secondary" onClick={() => void loadMore()} loading={state.more === 'loading'}>
            {COPY.loadMore}
          </Button>
        </div>
      )}
      <Dialog
        open={restoring !== null}
        onClose={() => (busy ? undefined : setRestoring(null))}
        idPrefix={itemId ? 'bk-restore-item' : 'bk-restore'}
        title={COPY.restoreTitle}
        description={restoring?.current.status === 'archived' ? COPY.restoreBodyArchived : COPY.restoreBody}
        returnFocusRef={openerRef}
        busy={busy}
      >
        {restoring && (
          <p className="mb-4 whitespace-pre-wrap break-words text-body text-ink [overflow-wrap:anywhere]">{restoring.rev.body}</p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={() => setRestoring(null)} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void restore()} loading={busy}>
            {COPY.restoreConfirm}
          </Button>
        </div>
      </Dialog>
    </div>
  );
}
