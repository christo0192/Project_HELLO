/**
 * Bot knowledge (M057), the Knowledge tab: every item, grouped under the eight headings, with filters
 * (bot, job, show archived), a rail of headings with counts, and a meter of what reaches the model for
 * the chosen bot and job. "Make live" and "Archive" ask first; Make live says who will see it.
 *
 * Empty (nothing written yet): the starter questions, which open the editor with the text EMPTY.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api';
import { DEFAULT_LIMITS } from '../../lib/bot-knowledge';
import type { KnowledgeHeading, KnowledgeItem, KnowledgeOverview } from '../../lib/bot-knowledge-types';
import { Button, Dialog, EmptyPanel, ErrorPanel, GlassPanel, InlineNotice, LoadingPanel, SectionHeader } from '../design';
import { BOT_LABELS, COPY, HEADINGS, HEADING_LABELS } from './botKnowledgeCopy';
import { errorCode, knowledgeErrorLine, overLimitLine } from './botKnowledgeErrors';
import { KnowledgeFilterBar, type BotFilter } from './KnowledgeFilterBar';
import { KnowledgeItemCard } from './KnowledgeItemCard';
import { KnowledgeMeter } from './KnowledgeMeter';
import { KnowledgeStarterCards } from './KnowledgeStarterCards';

type ArmedOverview = Extract<KnowledgeOverview, { armed: true }>;
type State = { status: 'loading' } | { status: 'ready'; items: KnowledgeItem[] } | { status: 'failed'; message: string };

export interface KnowledgeTabProps {
  overview: ArmedOverview;
  isAdmin: boolean;
  jobName: (id: string | null, fallback?: string | null) => string;
  /** Bumped by the page after any write, so the list reads again. */
  reloadKey: number;
  onAdd: (opener: HTMLElement, preset?: { heading?: KnowledgeHeading; question?: string }) => void;
  onEdit: (item: KnowledgeItem, opener: HTMLElement) => void;
  onHistory: (item: KnowledgeItem, opener: HTMLElement) => void;
  /** A write landed here (make live, archive): the page re-reads the overview and announces. */
  onChanged: (message: string | null) => void;
}

function sentenceWho(item: KnowledgeItem, jobName: KnowledgeTabProps['jobName']): string {
  const who = BOT_LABELS[item.bot];
  const verb = item.bot === 'both' ? 'use' : 'uses';
  if (item.heading === 'pay') {
    return `${who} ${item.bot === 'both' ? 'send' : 'sends'} this word for word when a candidate asks about pay${
      item.job_mapping_id === null ? ' for any job' : ` for ${jobName(item.job_mapping_id, item.job_title)}`
    }, only while an admin allows pay.`;
  }
  const where = item.job_mapping_id === null ? 'every job' : jobName(item.job_mapping_id, item.job_title);
  return `${who} ${verb} this with candidates for ${where}, from the next reply.`;
}

export function KnowledgeTab({ overview, isAdmin, jobName, reloadKey, onAdd, onEdit, onHistory, onChanged }: KnowledgeTabProps) {
  const [bot, setBot] = useState<BotFilter>('all');
  const [job, setJob] = useState<string | null>(null);
  const [archived, setArchived] = useState(false);
  const [state, setState] = useState<State>({ status: 'loading' });
  const [reload, setReload] = useState(0);
  const [confirm, setConfirm] = useState<{ kind: 'live' | 'archive'; item: KnowledgeItem } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  const filterKey = `${bot}|${job ?? ''}|${archived ? 1 : 0}`;
  const lastFilterKey = useRef<string | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    // A new filter shows loading; a reload after a write keeps the cards on screen until the answer.
    const filterChanged = lastFilterKey.current !== filterKey;
    lastFilterKey.current = filterKey;
    setState((s) => (s.status === 'ready' && !filterChanged ? s : { status: 'loading' }));
    Promise.resolve()
      .then(() =>
        api.listBotKnowledgeItems(
          { ...(bot !== 'all' ? { bot } : {}), ...(job ? { job } : {}), ...(archived ? { archived: true } : {}) },
          ctrl.signal,
        ),
      )
      .then((res) => {
        if (!ctrl.signal.aborted) setState({ status: 'ready', items: Array.isArray(res?.items) ? res.items : [] });
      })
      .catch((e: unknown) => {
        if (!ctrl.signal.aborted) setState({ status: 'failed', message: errorCode(e) ? knowledgeErrorLine(e, 'load') : COPY.listFailed });
      });
    return () => ctrl.abort();
  }, [bot, job, archived, reload, reloadKey, filterKey]);

  const items = useMemo(() => (state.status === 'ready' ? state.items : []), [state]);
  const groups = useMemo(() => {
    const map = new Map<KnowledgeHeading, KnowledgeItem[]>();
    for (const h of HEADINGS) map.set(h, []);
    for (const item of items) map.get(item.heading)?.push(item);
    return map;
  }, [items]);

  const counts = overview.counts;
  const nothingWritten = counts.draft + counts.live + counts.archived === 0;
  const limits = overview.limits ?? DEFAULT_LIMITS;

  async function act() {
    if (!confirm) return;
    const { kind, item } = confirm;
    setBusy(true);
    setError(null);
    try {
      if (kind === 'live') {
        const res = await api.makeBotKnowledgeItemLive(item.id, item.version);
        // "Make live" leaves the card once it is live: focus goes to the card's Edit button instead.
        const edit = openerRef.current?.closest('article')?.querySelector<HTMLElement>('button');
        if (edit) openerRef.current = edit;
        setConfirm(null);
        onChanged(res.unchanged ? COPY.alreadyLive : COPY.madeLive);
      } else {
        await api.archiveBotKnowledgeItem(item.id, item.version);
        // The card leaves the list: focus goes to "Add knowledge".
        openerRef.current = document.getElementById('bk-add-knowledge');
        setConfirm(null);
        onChanged('Archived. The bots stop using it from their next reply.');
      }
    } catch (e) {
      setConfirm(null);
      const code = errorCode(e);
      if (code === 'over_limit') setError(overLimitLine(e, (id) => jobName(id)));
      else setError(knowledgeErrorLine(e, kind === 'live' ? 'live' : 'archive'));
      if (code === 'version_conflict') setReload((n) => n + 1);
    } finally {
      setBusy(false);
    }
  }

  function scrollTo(heading: KnowledgeHeading) {
    const el = document.getElementById(`bk-group-${heading}`);
    if (!el) return;
    el.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
    el.focus({ preventScroll: true });
  }

  return (
    <div className="min-w-0 space-y-5">
      <div className="flex min-w-0 flex-wrap items-end justify-between gap-3">
        <KnowledgeFilterBar
          bot={bot}
          onBot={setBot}
          job={job}
          onJob={setJob}
          jobs={overview.jobs}
          archived={archived}
          onArchived={setArchived}
        />
        <Button id="bk-add-knowledge" variant="primary" onClick={(e) => onAdd(e.currentTarget)}>
          {COPY.addKnowledge}
        </Button>
      </div>

      {error && (
        <InlineNotice tone="danger" role="alert">
          {error}
        </InlineNotice>
      )}

      <div className="grid min-w-0 gap-6 lg:grid-cols-[15rem_minmax(0,1fr)]">
        <nav aria-label="Headings" className="min-w-0 space-y-5 lg:sticky lg:top-4 lg:self-start">
          <ul className="space-y-1">
            {HEADINGS.map((h) => {
              const n = groups.get(h)?.length ?? 0;
              return (
                <li key={h}>
                  <button
                    type="button"
                    disabled={n === 0}
                    onClick={() => scrollTo(h)}
                    className="flex w-full items-center justify-between gap-2 rounded-control px-2 py-1.5 text-left text-label text-ink transition-colors duration-hover hover:bg-surface-secondary focus:outline-none focus-visible:ring-2 focus-visible:ring-ink disabled:cursor-default disabled:text-ink-tertiary disabled:hover:bg-transparent"
                  >
                    <span className="min-w-0 break-words">{HEADING_LABELS[h]}</span>
                    <span className="tabular-nums text-ink-tertiary">{n}</span>
                  </button>
                </li>
              );
            })}
          </ul>
          <KnowledgeMeter pools={overview.pools} limits={limits} bot={bot} job={job} jobName={(id) => jobName(id)} />
        </nav>

        <div className="min-w-0 space-y-4">
          {state.status === 'loading' && <LoadingPanel label={COPY.listLoading} compact />}
          {state.status === 'failed' && (
            <ErrorPanel message={state.message} onRetry={() => setReload((n) => n + 1)} compact />
          )}
          {state.status === 'ready' && items.length === 0 && nothingWritten && !archived && (
            <GlassPanel padding="md">
              <KnowledgeStarterCards onPick={(s, opener) => onAdd(opener, { heading: s.heading, question: s.question })} />
            </GlassPanel>
          )}
          {state.status === 'ready' && items.length === 0 && !(nothingWritten && !archived) && (
            <EmptyPanel compact title={COPY.noMatch} />
          )}
          {state.status === 'ready' &&
            HEADINGS.filter((h) => (groups.get(h)?.length ?? 0) > 0).map((h) => {
              const list = groups.get(h) ?? [];
              return (
                <GlassPanel
                  key={h}
                  id={`bk-group-${h}`}
                  tabIndex={-1}
                  padding="md"
                  as="section"
                  aria-labelledby={`bk-section-${h}`}
                  className="min-w-0 scroll-mt-4 space-y-3 outline-none focus-visible:ring-2 focus-visible:ring-ink"
                >
                  <SectionHeader
                    level={2}
                    id={`bk-section-${h}`}
                    title={HEADING_LABELS[h]}
                    meta={list.length}
                  />
                  <div className="space-y-3">
                    {list.map((item) => (
                      <KnowledgeItemCard
                        key={item.id}
                        item={item}
                        isAdmin={isAdmin}
                        jobName={jobName}
                        busy={busy}
                        onEdit={onEdit}
                        onHistory={onHistory}
                        onMakeLive={(it, opener) => {
                          openerRef.current = opener;
                          setConfirm({ kind: 'live', item: it });
                        }}
                        onArchive={(it, opener) => {
                          openerRef.current = opener;
                          setConfirm({ kind: 'archive', item: it });
                        }}
                      />
                    ))}
                  </div>
                </GlassPanel>
              );
            })}
        </div>
      </div>

      <Dialog
        open={confirm !== null}
        onClose={() => (busy ? undefined : setConfirm(null))}
        idPrefix="bk-confirm"
        title={confirm?.kind === 'archive' ? 'Archive this knowledge?' : 'Make this live?'}
        description={
          confirm
            ? confirm.kind === 'archive'
              ? confirm.item.status === 'live'
                ? 'The bots stop using it from their next reply. You can restore it later from History.'
                : 'It leaves the list. You can restore it later from History.'
              : sentenceWho(confirm.item, jobName)
            : undefined
        }
        returnFocusRef={openerRef}
        busy={busy}
      >
        {confirm && (
          <p className="mb-4 whitespace-pre-wrap break-words text-body text-ink [overflow-wrap:anywhere]">{confirm.item.body}</p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={() => setConfirm(null)} disabled={busy}>
            Cancel
          </Button>
          <Button variant={confirm?.kind === 'archive' ? 'danger' : 'primary'} onClick={() => void act()} loading={busy}>
            {confirm?.kind === 'archive' ? 'Archive' : 'Make live'}
          </Button>
        </div>
      </Dialog>
    </div>
  );
}
