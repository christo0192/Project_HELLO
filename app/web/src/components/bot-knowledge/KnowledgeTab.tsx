/**
 * Bot knowledge (M057), the Knowledge tab: every item, grouped under the eight headings, with filters
 * (bot, job, show archived), a rail of headings with counts, and a meter of what reaches the model for
 * the chosen bot and job. "Make live", "Archive" and "Restore" ask first; Make live says who will see it.
 *
 * Empty (nothing written yet): the starter questions, which open the editor with the text EMPTY. Empty
 * because everything is archived: says so, with a button that shows the archived items. An archived
 * card's "Restore" asks once and brings the item back as a draft (two clicks).
 *
 * After a write the list reads again and focus goes to the changed card (its first button), or to "Add
 * knowledge" when the card left the list.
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
type ConfirmKind = 'live' | 'archive' | 'restore';

export interface KnowledgeTabProps {
  overview: ArmedOverview;
  isAdmin: boolean;
  jobName: (id: string | null, fallback?: string | null) => string;
  /** Bumped by the page after any write, so the list reads again. */
  reloadKey: number;
  onAdd: (opener: HTMLElement, preset?: { heading?: KnowledgeHeading; question?: string }) => void;
  onEdit: (item: KnowledgeItem, opener: HTMLElement) => void;
  onHistory: (item: KnowledgeItem, opener: HTMLElement) => void;
  /** A write landed here (make live, archive, restore): the page re-reads the lists and the overview. */
  onChanged: (message: string | null) => void;
  /** Admins: the Settings tab (from the "pay is switched off" line on a Pay card). */
  onOpenSettings?: () => void;
}

function sentenceWho(
  item: Pick<KnowledgeItem, 'bot' | 'heading' | 'job_mapping_id' | 'job_title'>,
  jobName: KnowledgeTabProps['jobName'],
): string {
  const who = BOT_LABELS[item.bot];
  const verb = item.bot === 'both' ? 'use' : 'uses';
  if (item.heading === 'pay') {
    return `${who} ${item.bot === 'both' ? 'send' : 'sends'} this word for word when a candidate asks about pay${
      item.job_mapping_id === null ? ' for any job' : ` for ${jobName(item.job_mapping_id, item.job_title)}`
    }, only while pay is switched on in Settings.`;
  }
  const where = item.job_mapping_id === null ? 'every job' : jobName(item.job_mapping_id, item.job_title);
  return `${who} ${verb} this with candidates for ${where}, from the next reply.`;
}

export function KnowledgeTab({ overview, isAdmin, jobName, reloadKey, onAdd, onEdit, onHistory, onChanged, onOpenSettings }: KnowledgeTabProps) {
  const [bot, setBot] = useState<BotFilter>('all');
  const [job, setJob] = useState<string | null>(null);
  const [archived, setArchived] = useState(false);
  const [state, setState] = useState<State>({ status: 'loading' });
  const [reload, setReload] = useState(0);
  const [confirm, setConfirm] = useState<{ kind: ConfirmKind; item: KnowledgeItem } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  /** After a write: the card to focus once the list has read again ("Add knowledge" when it left). */
  const focusAfter = useRef<{ itemId: string } | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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

  // Focus after a write, once the list has read again: the changed card, or "Add knowledge" when it left.
  useEffect(() => {
    if (state.status !== 'ready' || !focusAfter.current) return;
    const { itemId } = focusAfter.current;
    focusAfter.current = null;
    const card = Array.from(rootRef.current?.querySelectorAll<HTMLElement>('article[data-item-id]') ?? []).find(
      (el) => el.dataset.itemId === itemId,
    );
    const target = card?.querySelector<HTMLElement>('button:not([disabled])') ?? document.getElementById('bk-add-knowledge');
    target?.focus();
  }, [state]);

  const items = useMemo(() => (state.status === 'ready' ? state.items : []), [state]);
  const groups = useMemo(() => {
    const map = new Map<KnowledgeHeading, KnowledgeItem[]>();
    for (const h of HEADINGS) map.set(h, []);
    for (const item of items) map.get(item.heading)?.push(item);
    return map;
  }, [items]);

  const counts = overview.counts;
  const nothingWritten = counts.draft + counts.live + counts.archived === 0;
  const onlyArchived = counts.archived > 0 && counts.draft + counts.live === 0;
  const narrowed = bot !== 'all' || job !== null;
  const limits = overview.limits ?? DEFAULT_LIMITS;
  const payAllowed = overview.settings.pay_allowed;

  function showArchived() {
    setArchived(true);
    // The button leaves with the empty message: focus goes to the "Show archived" box it ticked.
    rootRef.current?.querySelector<HTMLElement>('[data-bk-show-archived]')?.focus();
  }

  async function act() {
    if (!confirm) return;
    const { kind, item } = confirm;
    setBusy(true);
    setError(null);
    try {
      let message: string;
      if (kind === 'live') {
        const res = await api.makeBotKnowledgeItemLive(item.id, item.version);
        message = res?.unchanged ? COPY.alreadyLive : COPY.madeLive;
      } else if (kind === 'archive') {
        await api.archiveBotKnowledgeItem(item.id, item.version);
        message = COPY.archived;
      } else {
        // An archived item comes back with its newest text (archiving left the text as it was).
        const history = await api.getBotKnowledgeItemHistory(item.id, null);
        const newest = Array.isArray(history?.items) ? history.items[0] : undefined;
        if (!newest) {
          throw Object.assign(new Error('not_found'), { status: 404, code: 'not_found', body: { error: 'not_found', what: 'revision' } });
        }
        const res = await api.restoreBotKnowledgeItem(item.id, newest.id, item.version);
        message = res?.item?.status === 'live' ? COPY.restoredLive : COPY.restored;
      }
      if (!mountedRef.current) return;
      focusAfter.current = { itemId: item.id };
      setConfirm(null);
      onChanged(message);
    } catch (e) {
      if (!mountedRef.current) return;
      setConfirm(null);
      const code = errorCode(e);
      if (code === 'over_limit') setError(overLimitLine(e, (id) => jobName(id)));
      else setError(knowledgeErrorLine(e, kind));
      if (code === 'version_conflict') {
        // Someone else changed it: every list reads again (the counts too) and the card keeps focus.
        focusAfter.current = { itemId: item.id };
        onChanged(null);
        setReload((n) => n + 1);
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  function scrollTo(heading: KnowledgeHeading) {
    const el = document.getElementById(`bk-group-${heading}`);
    if (!el) return;
    el.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
    el.focus({ preventScroll: true });
  }

  const dialogTitle =
    confirm?.kind === 'archive' ? 'Archive this knowledge?' : confirm?.kind === 'restore' ? COPY.restoreCardTitle : 'Make this live?';
  const dialogBody = !confirm
    ? undefined
    : confirm.kind === 'archive'
      ? confirm.item.status === 'live'
        ? 'The bots stop using it from their next reply. To bring it back, tick Show archived and press Restore.'
        : 'It leaves the list. To bring it back, tick Show archived and press Restore.'
      : confirm.kind === 'restore'
        ? COPY.restoreCardBody
        : sentenceWho(confirm.item, jobName);
  const dialogButton = confirm?.kind === 'archive' ? 'Archive' : confirm?.kind === 'restore' ? COPY.restoreCardConfirm : 'Make live';
  const showArchivedOffer = !archived && counts.archived > 0;

  return (
    <div ref={rootRef} className="min-w-0 space-y-5">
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
        <div className="min-w-0 space-y-5 lg:sticky lg:top-4 lg:self-start">
          {/* The jump list only helps beside the cards; on a phone it would push them below eight buttons. */}
          <nav aria-label="Headings" className="hidden min-w-0 lg:block">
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
          </nav>
          <KnowledgeMeter pools={overview.pools} limits={limits} bot={bot} job={job} jobName={(id) => jobName(id)} />
        </div>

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
            <EmptyPanel
              compact
              title={!archived && !narrowed && onlyArchived ? COPY.allArchived : COPY.noMatch}
              hint={showArchivedOffer ? COPY.allArchivedHint : undefined}
              action={
                showArchivedOffer ? (
                  <Button variant="secondary" onClick={showArchived}>
                    {COPY.showArchivedButton}
                  </Button>
                ) : undefined
              }
            />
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
                  <SectionHeader level={2} id={`bk-section-${h}`} title={HEADING_LABELS[h]} meta={list.length} />
                  <div className="space-y-3">
                    {list.map((item) => (
                      <KnowledgeItemCard
                        key={item.id}
                        item={item}
                        isAdmin={isAdmin}
                        payAllowed={payAllowed}
                        jobName={jobName}
                        busy={busy}
                        onEdit={onEdit}
                        onHistory={onHistory}
                        onOpenSettings={onOpenSettings}
                        onMakeLive={(it, opener) => {
                          openerRef.current = opener;
                          setConfirm({ kind: 'live', item: it });
                        }}
                        onArchive={(it, opener) => {
                          openerRef.current = opener;
                          setConfirm({ kind: 'archive', item: it });
                        }}
                        onRestore={(it, opener) => {
                          openerRef.current = opener;
                          setConfirm({ kind: 'restore', item: it });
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
        title={dialogTitle}
        description={dialogBody}
        returnFocusRef={openerRef}
        busy={busy}
      >
        {confirm && (
          <p className="mb-4 whitespace-pre-wrap break-words text-body text-ink [overflow-wrap:anywhere]">{confirm.item.body}</p>
        )}
        {confirm?.kind === 'live' && confirm.item.heading === 'pay' && !payAllowed && (
          <InlineNotice tone="warning" role="none" className="mb-4">
            {COPY.payOff} {isAdmin ? COPY.payOffAdminHint : COPY.payOffTeamHint}
          </InlineNotice>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={() => setConfirm(null)} disabled={busy}>
            Cancel
          </Button>
          <Button variant={confirm?.kind === 'archive' ? 'danger' : 'primary'} onClick={() => void act()} loading={busy}>
            {dialogButton}
          </Button>
        </div>
      </Dialog>
    </div>
  );
}
