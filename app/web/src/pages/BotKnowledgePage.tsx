/**
 * Bot knowledge (M057): what Christy and Lexy know when they chat with candidates on WhatsApp, written
 * by staff. Tabs: Knowledge, Sources (admins only, and only while the overview has the key `sources`),
 * Teach the bot, Try it, History, Settings (admins only).
 *
 * Who gets here (rulings 00:30): admins, and interviewers only while an admin has turned on "Let TAs use
 * this page" (the route gate in App.tsx asks the overview; the API answers interviewers 403 otherwise).
 * The page takes the caller's role from the overview: an interviewer makes one-job items live; Pay and
 * all-jobs items need an admin (the API and SQL check again).
 *
 * The editor lives here so both Knowledge and Teach the bot open it. Saves, make live and Try it results
 * are announced in one polite live region; errors use `role="alert"`.
 *
 * A tab, once opened, stays mounted while another is shown (the shared `Tabs` hides it), so the Try it
 * chat and the Knowledge filters survive a trip to another tab.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from '../lib/auth';
import { DEFAULT_LIMITS, readBotKnowledgeOverview } from '../lib/bot-knowledge';
import type { KnowledgeItem, KnowledgeOverview, KnowledgeSettings } from '../lib/bot-knowledge-types';
import { ErrorPanel, GlassPanel, InlineNotice, LoadingPanel, PageHeader, SlideOver, StatusBadge } from '../components/design';
import { Tabs, type TabItem } from '../components/talent/Tabs';
import { BotKnowledgeIcon } from '../components/bot-knowledge/BotKnowledgeIcon';
import { COPY } from '../components/bot-knowledge/botKnowledgeCopy';
import { knowledgeErrorLine } from '../components/bot-knowledge/botKnowledgeErrors';
import { HistoryTab } from '../components/bot-knowledge/HistoryTab';
import { KnowledgeEditor, type EditorTarget } from '../components/bot-knowledge/KnowledgeEditor';
import { KnowledgeTab } from '../components/bot-knowledge/KnowledgeTab';
import { SettingsTab } from '../components/bot-knowledge/SettingsTab';
import { SourcesTab } from '../components/bot-knowledge/SourcesTab';
import { SOURCES_COPY } from '../components/bot-knowledge/botSourcesCopy';
import { TeachTab } from '../components/bot-knowledge/TeachTab';
import { TryItPanel } from '../components/bot-knowledge/TryItPanel';

export type BotKnowledgeTab = 'knowledge' | 'sources' | 'teach' | 'try' | 'history' | 'settings';
const TABS: readonly BotKnowledgeTab[] = ['knowledge', 'sources', 'teach', 'try', 'history', 'settings'];

type ArmedOverview = Extract<KnowledgeOverview, { armed: true }>;
type State =
  | { status: 'loading' }
  | { status: 'ready'; overview: ArmedOverview }
  | { status: 'off' }
  | { status: 'denied' }
  | { status: 'failed'; message: string };

export function BotKnowledgePage() {
  const { user } = useAuth();
  const key = user?.id ?? 'session';
  const [params, setParams] = useSearchParams();
  const [state, setState] = useState<State>({ status: 'loading' });
  const [reload, setReload] = useState<{ n: number; fresh: boolean }>({ n: 0, fresh: false });
  const [listKey, setListKey] = useState(0);
  const [announcement, setAnnouncement] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ open: boolean; target: EditorTarget }>({ open: false, target: { mode: 'new' } });
  const [itemHistory, setItemHistory] = useState<KnowledgeItem | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const historyOpenerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    let live = true;
    if (!reload.fresh) setState({ status: 'loading' });
    void readBotKnowledgeOverview(key, { fresh: reload.fresh }).then((read) => {
      if (!live) return;
      if (read.kind === 'ok') {
        setState(read.overview.armed === true ? { status: 'ready', overview: read.overview } : { status: 'off' });
        return;
      }
      const next: State =
        read.kind === 'denied' ? { status: 'denied' } : { status: 'failed', message: knowledgeErrorLine(read.error, 'load') };
      // A re-read after a change that fails keeps the page as it was (the write itself went through);
      // only a refusal of access takes it down.
      setState((s) => (reload.fresh && s.status === 'ready' && next.status === 'failed' ? s : next));
    });
    return () => {
      live = false;
    };
  }, [key, reload]);

  const refresh = useCallback(() => setReload((r) => ({ n: r.n + 1, fresh: true })), []);
  const retry = useCallback(() => setReload((r) => ({ n: r.n + 1, fresh: true })), []);

  const overview = state.status === 'ready' ? state.overview : null;
  const isAdmin = overview?.role === 'admin';

  const tabParam = params.get('tab');
  let tab: BotKnowledgeTab = TABS.includes(tabParam as BotKnowledgeTab) ? (tabParam as BotKnowledgeTab) : 'knowledge';
  if (tab === 'settings' && overview && !isAdmin) tab = 'knowledge';
  // M067: the tab, its count and its calls exist only while the overview has the key.
  const sources = overview && isAdmin ? (overview.sources ?? null) : null;
  if (tab === 'sources' && overview && !sources) tab = 'knowledge';

  // Tabs opened once stay mounted (hidden) so what was typed or chosen there is still there.
  const [visited, setVisited] = useState<ReadonlySet<BotKnowledgeTab>>(() => new Set([tab]));
  useEffect(() => {
    setVisited((v) => (v.has(tab) ? v : new Set([...v, tab])));
  }, [tab]);
  const mounted = useCallback((id: BotKnowledgeTab) => tab === id || visited.has(id), [tab, visited]);

  const select = useCallback(
    (id: string) => {
      const next = new URLSearchParams(params);
      if (id === 'knowledge') next.delete('tab');
      else next.set('tab', id);
      setParams(next, { replace: true });
    },
    [params, setParams],
  );

  const jobName = useCallback(
    (id: string | null, fallback?: string | null) => {
      if (id === null) return 'All jobs';
      return overview?.jobs.find((j) => j.id === id)?.name || fallback || 'A job no longer in HIKU';
    },
    [overview],
  );

  /** After any write: the lists read again, the overview (counts, meter) too, and the line is said. */
  const changed = useCallback(
    (message: string | null) => {
      setListKey((n) => n + 1);
      refresh();
      if (message) setAnnouncement(message);
    },
    [refresh],
  );

  const openEditor = useCallback((target: EditorTarget, opener: HTMLElement) => {
    openerRef.current = opener;
    setAnnouncement(null);
    setEditor({ open: true, target });
  }, []);

  const openSettings = useCallback(() => select('settings'), [select]);
  const openSourceId = params.get('source');
  /** One source's page has an address of its own, so Back leaves it and a reload keeps it. */
  const openSource = useCallback(
    (id: string | null) =>
      setParams(
        (now) => {
          const next = new URLSearchParams(now);
          if (id === null) next.delete('source');
          else next.set('source', id);
          return next;
        },
        { replace: id === null },
      ),
    [setParams],
  );
  /** Only the counts read again: the other tabs' lists do not change with a source. */
  const sourcesChanged = useCallback(
    (message: string | null) => {
      refresh();
      if (message) setAnnouncement(message);
    },
    [refresh],
  );
  /** A History row or a card found the item changed: every list reads again, nothing is announced. */
  const stale = useCallback(() => {
    setListKey((n) => n + 1);
    refresh();
  }, [refresh]);

  const items: TabItem[] = useMemo(() => {
    if (!overview) return [];
    const list: TabItem[] = [
      {
        id: 'knowledge',
        label: 'Knowledge',
        panel:
          mounted('knowledge') ? (
            <KnowledgeTab
              overview={overview}
              isAdmin={isAdmin}
              jobName={jobName}
              reloadKey={listKey}
              onOpenSettings={openSettings}
              onAdd={(opener, preset) => openEditor({ mode: 'new', preset }, opener)}
              onEdit={(item, opener) => openEditor({ mode: 'edit', item }, opener)}
              onHistory={(item, opener) => {
                historyOpenerRef.current = opener;
                setItemHistory(item);
              }}
              onChanged={changed}
            />
          ) : null,
      },
      {
        id: 'teach',
        label: overview.open_questions > 0 ? `Teach the bot (${overview.open_questions.toLocaleString('en-US')})` : 'Teach the bot',
        panel:
          mounted('teach') ? (
            <TeachTab
              overview={overview}
              jobName={jobName}
              reloadKey={listKey}
              onChanged={changed}
              onEditDraft={(item, opener) => openEditor({ mode: 'edit', item }, opener)}
              onAnswer={(q, g, opener) =>
                openEditor(
                  { mode: 'new', preset: { heading: g.heading, bot: q.bot, job_mapping_id: q.job_mapping_id }, sourceQuestionId: q.id },
                  opener,
                )
              }
            />
          ) : null,
      },
      {
        id: 'try',
        label: 'Try it',
        panel: mounted('try') ? (
          <TryItPanel
            jobs={overview.jobs}
            payAllowed={overview.settings.pay_allowed}
            isAdmin={isAdmin}
            onOpenSettings={openSettings}
          />
        ) : null,
      },
      {
        id: 'history',
        label: 'History',
        panel: mounted('history') ? (
          <HistoryTab jobName={jobName} reloadKey={listKey} onChanged={changed} onStale={stale} />
        ) : null,
      },
    ];
    if (sources) {
      const waiting = sources.waiting ?? 0;
      list.splice(1, 0, {
        id: 'sources',
        label: waiting > 0 ? `${SOURCES_COPY.tab} (${waiting.toLocaleString('en-US')})` : SOURCES_COPY.tab,
        panel: mounted('sources') ? (
          <SourcesTab
            deployed={sources.deployed}
            jobs={overview.jobs}
            jobName={jobName}
            openId={openSourceId}
            onOpen={openSource}
            onChanged={sourcesChanged}
            onAnnounce={setAnnouncement}
            onOpenSettings={openSettings}
          />
        ) : null,
      });
    }
    if (isAdmin) {
      list.push({
        id: 'settings',
        label: 'Settings',
        panel:
          mounted('settings') ? (
            <SettingsTab
              settings={overview.settings}
              onSaved={(settings: KnowledgeSettings, message: string) => {
                setState((s) => (s.status === 'ready' ? { status: 'ready', overview: { ...s.overview, settings } } : s));
                setAnnouncement(message);
                refresh();
              }}
              onStale={refresh}
            />
          ) : null,
      });
    }
    return list;
  }, [overview, isAdmin, jobName, listKey, changed, openEditor, refresh, mounted, openSettings, stale, sources, openSourceId, openSource, sourcesChanged]);

  const enabled = overview?.settings.enabled === true;

  return (
    <div className="min-w-0">
      <PageHeader
        title={
          <span className="inline-flex items-center gap-2">
            <BotKnowledgeIcon className="h-6 w-6 shrink-0" />
            {COPY.title}
          </span>
        }
        description={COPY.subtitle}
      />
      {overview && overview.deployed && (
        <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2">
          <StatusBadge tone={enabled ? 'success' : 'neutral'} wrap>
            {enabled ? COPY.badgeOn : COPY.badgeOff}
          </StatusBadge>
          {!enabled && isAdmin && (
            <button
              type="button"
              onClick={() => select('settings')}
              className="textlink rounded-control text-label font-medium text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
            >
              {COPY.changeInSettings}
            </button>
          )}
        </div>
      )}

      {/* One polite region, mounted before it has anything to say, so the first line is read. */}
      <div aria-live="polite" className="mt-4 empty:hidden">
        {announcement && (
          <InlineNotice tone="success" role="none">
            {announcement}
          </InlineNotice>
        )}
      </div>

      <div className="mt-6 min-w-0">
        {state.status === 'loading' && <LoadingPanel label={COPY.loading} />}
        {state.status === 'failed' && <ErrorPanel message={COPY.loadFailed} onRetry={retry} />}
        {state.status === 'denied' && (
          <GlassPanel padding="md">
            <p className="text-sm text-ink">{COPY.denied}</p>
          </GlassPanel>
        )}
        {state.status === 'off' && (
          <InlineNotice tone="neutral" role="status">
            {COPY.notArmed}
          </InlineNotice>
        )}
        {overview && !overview.deployed && (
          <InlineNotice tone="warning" role="status">
            {COPY.notReady}
          </InlineNotice>
        )}
        {overview && overview.deployed && (
          <Tabs items={items} ariaLabel={COPY.title} selectedId={tab} onSelect={select} />
        )}
      </div>

      {overview && overview.deployed && (
        <KnowledgeEditor
          open={editor.open}
          target={editor.target}
          isAdmin={isAdmin}
          payAllowed={overview.settings.pay_allowed}
          jobs={overview.jobs}
          pools={overview.pools}
          limits={overview.limits ?? DEFAULT_LIMITS}
          jobName={jobName}
          returnFocusRef={openerRef}
          onClose={() => setEditor((e) => ({ ...e, open: false }))}
          onDone={(message) => {
            // A starter card leaves the page once something is written: focus goes to "Add knowledge".
            if (openerRef.current?.closest('[data-bk-starters]')) {
              openerRef.current = document.getElementById('bk-add-knowledge');
            }
            changed(message);
          }}
          onChanged={() => changed(null)}
        />
      )}

      <SlideOver
        open={itemHistory !== null}
        onClose={() => setItemHistory(null)}
        idPrefix="bk-item-history"
        title="History of this knowledge"
        description="Every change, newest first. Restoring makes a draft; the live text does not change."
        returnFocusRef={historyOpenerRef}
      >
        {itemHistory && (
          <HistoryTab
            itemId={itemHistory.id}
            jobName={jobName}
            openNewest
            onChanged={(message) => {
              changed(message);
              setItemHistory(null);
            }}
            onStale={stale}
          />
        )}
      </SlideOver>
    </div>
  );
}
