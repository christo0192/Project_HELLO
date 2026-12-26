/**
 * Sources (M067), a tab of Bot knowledge for admins: web pages and files the WhatsApp bots may answer from,
 * once somebody has read them and pressed Make live. The list, one source with its sections, and the switch.
 *
 * - The page asks the server again every 5 seconds only while a source is being read. What a reading brought
 *   is said once, in the page's one live region; a source that did not change is never announced again.
 * - Every question about a source names the version that was on the screen when it was asked.
 * - A button that leaves (a reading starts, a source is archived) hands its focus to the same source's first
 *   button, or to the source's heading, or to "Add link": focus never falls to the top of the page.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api';
import { fullestSourcePool, isBeingRead, readNews, usePollWhile } from '../../lib/bot-sources';
import type { KnowledgeJob } from '../../lib/bot-knowledge-types';
import type { SourceLimits, SourceList, SourceRow } from '../../lib/bot-sources-types';
import { formatDate } from '../../lib/datetime';
import { Button, Dialog, EmptyPanel, ErrorPanel, GlassPanel, InlineNotice, LoadingPanel, SectionHeader, Switch } from '../design';
import { SOURCES_COPY, keepOldBody, makeLiveBody, newsLine, openCountLine, poolWho, readWords, switchOnBody } from './botSourcesCopy';
import { isSourceGone, screenIsOld, sourcesErrorLine, type SourceAction } from './botSourcesErrors';
import { errorCode } from './botKnowledgeErrors';
import { SourceCard, type SourceActions } from './SourceCard';
import { SourceAddDialog, SourceJobDialog, type AddMode } from './SourceDialogs';
import { LONG_TEXT, SourceMeter, sourceJob, type JobName } from './SourceParts';
import { SourceReview } from './SourceReview';

const SWITCH_ID = 'bk-sources-switch';
const ADD_ID = 'bk-sources-add-link';

/** Until the list has said (it always does): what the server allows. */
const LIMITS: SourceLimits = {
  max_open: 30,
  max_sections: 60,
  max_live_chars: 24_000,
  label_max: 120,
  url_max: 2_000,
  file_max_bytes: 10 * 1024 * 1024,
  page_max_bytes: 5 * 1024 * 1024,
  reads_per_hour: 10,
};

type State = { status: 'loading' } | { status: 'failed'; message: string } | { status: 'ready'; list: SourceList };

type Ask =
  | { kind: 'archive' | 'restore' | 'delete'; row: SourceRow }
  | { kind: 'live'; row: SourceRow; versionId: string; on: number; chars: number }
  | { kind: 'keep' | 'discard'; row: SourceRow; versionId: string };

export interface SourcesTabProps {
  /** From the overview: false before the server's tables are there. */
  deployed: boolean;
  jobs: readonly KnowledgeJob[];
  jobName: JobName;
  /** The source whose page is open (in the address bar), or null for the list. */
  openId: string | null;
  onOpen: (id: string | null) => void;
  /** Something changed: the page reads its counts again and says the line. */
  onChanged: (message: string | null) => void;
  onAnnounce: (message: string | null) => void;
  onOpenSettings: () => void;
}

export function SourcesTab(props: SourcesTabProps) {
  if (!props.deployed) {
    return (
      <InlineNotice tone="warning" role="status">
        {SOURCES_COPY.notDeployed}
      </InlineNotice>
    );
  }
  return <Sources {...props} />;
}

function Sources({ jobs, jobName, openId, onOpen, onChanged, onAnnounce, onOpenSettings }: SourcesTabProps) {
  const [state, setState] = useState<State>({ status: 'loading' });
  const [archived, setArchived] = useState(false);
  const [reviewKey, setReviewKey] = useState(0);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [switchTo, setSwitchTo] = useState<boolean | null>(null);
  const [adding, setAdding] = useState<{ mode: AddMode; row: SourceRow | null } | null>(null);
  const [jobFor, setJobFor] = useState<SourceRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ id: string; message: string } | null>(null);
  const [topError, setTopError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const rows = useRef<ReadonlyMap<string, SourceRow>>(new Map());
  const archivedRef = useRef(archived);
  /** Reads can overlap (a poll and a save): only the newest answer is drawn. */
  const readNo = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(
    async (options: { quiet?: boolean } = {}): Promise<boolean> => {
      const no = ++readNo.current;
      if (!options.quiet) setState({ status: 'loading' });
      try {
        const list = await api.listBotSources({ archived: archivedRef.current });
        if (!mountedRef.current || no !== readNo.current) return true;
        const before = rows.current;
        const said: string[] = [];
        for (const row of list.sources) {
          const news = readNews(before.get(row.id), row);
          if (news) said.push(newsLine(news, row.label, news === 'failed' ? readWords(row.read.code, row.kind, row.read.host) : ''));
        }
        rows.current = new Map(list.sources.map((r) => [r.id, r]));
        setState({ status: 'ready', list });
        if (said.length > 0) {
          setReviewKey((n) => n + 1);
          onChanged(said.join(' '));
        }
        return true;
      } catch (e) {
        if (!mountedRef.current || no !== readNo.current) return false;
        const code = errorCode(e);
        const closed = code === 'not_armed' || code === 'not_deployed';
        // The list on the screen stays when only a second look failed.
        setState((s) => (s.status === 'ready' && !closed ? s : { status: 'failed', message: sourcesErrorLine(e, 'load') }));
        if (code === 'not_armed') onChanged(null);
        return false;
      }
    },
    [onChanged],
  );

  // The first read, and again when "Show archived" is ticked (the cards stay until the answer).
  const first = useRef(true);
  useEffect(() => {
    archivedRef.current = archived;
    const quiet = !first.current;
    first.current = false;
    void load({ quiet });
    // `load` changes with the page's callbacks only; the list must not be read again for that.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [archived]);

  const list = state.status === 'ready' ? state.list : null;
  const shown = useMemo(() => (list?.sources ?? []).filter((r) => archived || r.status !== 'archived'), [list, archived]);
  usePollWhile(
    (list?.sources ?? []).some(isBeingRead),
    useCallback(() => load({ quiet: true }), [load]),
  );

  const patch = useCallback((row: SourceRow) => {
    rows.current = new Map(rows.current).set(row.id, row);
    setState((s) =>
      s.status === 'ready' ? { status: 'ready', list: { ...s.list, sources: s.list.sources.map((r) => (r.id === row.id && row.version >= r.version ? row : r)) } } : s,
    );
  }, []);

  const showProblem = useCallback((id: string, message: string | null) => {
    setProblem(message === null ? null : { id, message });
  }, []);

  const gone = useCallback(() => {
    setTopError(SOURCES_COPY.sourceGone);
    onOpen(null);
    void load({ quiet: true });
  }, [load, onOpen]);

  // ── Focus ───────────────────────────────────────────────────────────────
  /** The last thing here that had focus, and the source it belonged to. */
  const lastFocus = useRef<{ el: HTMLElement; id: string | null } | null>(null);
  const focusCard = useCallback((id: string | null) => {
    const cards = Array.from(rootRef.current?.querySelectorAll<HTMLElement>('article[data-source-id]') ?? []);
    const button = cards.find((el) => el.dataset.sourceId === id)?.querySelector<HTMLElement>('button');
    (button ?? document.getElementById(ADD_ID))?.focus();
  }, []);
  // Whenever something here is taken off the page: if it had focus, hand focus on. A moment later, so that a
  // question that closes can give focus back to the button it came from first.
  const openIdRef = useRef(openId);
  /** The source the last question was about ('' while a new one is added). */
  const aboutRef = useRef<string | null>(null);
  const about = ask?.row.id ?? jobFor?.id ?? (adding ? (adding.row?.id ?? '') : null);
  useEffect(() => {
    openIdRef.current = openId;
    if (about !== null) aboutRef.current = about;
  }, [openId, about]);
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Where focus ends up when its place is gone: the browser's body, or the page area (a question that
    // closes and finds its button gone).
    const nowhere = (el: Element | null) => el === null || el === document.body || el.id === 'main-content';
    const watch = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const last = lastFocus.current;
        if (!last || last.el.isConnected || root.closest('[hidden]') || !nowhere(document.activeElement)) return;
        lastFocus.current = null;
        if (openIdRef.current) document.getElementById('bk-source-heading')?.focus();
        else focusCard(last.id);
      }, 0);
    });
    // The questions are drawn at the end of the page, outside this tab, so the whole page is watched.
    watch.observe(document.body, { childList: true, subtree: true });
    // The browser's own event: React is silent while it draws, and a question that closes gives focus back
    // just then. Focus that went somewhere else (the menu, another tab) is no longer ours to hand on.
    const note = (e: globalThis.FocusEvent) => {
      const el = e.target as HTMLElement;
      if (nowhere(el)) return;
      const here = root.contains(el);
      const asking = !here && !root.closest('[hidden]') && el.closest('[role="dialog"]') !== null;
      lastFocus.current = here || asking ? { el, id: el.closest<HTMLElement>('[data-source-id]')?.dataset.sourceId ?? aboutRef.current } : null;
    };
    document.addEventListener('focusin', note);
    return () => {
      document.removeEventListener('focusin', note);
      clearTimeout(timer);
      watch.disconnect();
    };
  }, [focusCard]);
  // Opening a source goes to its name; closing it goes back to its card.
  const openedBefore = useRef(openId);
  useEffect(() => {
    const before = openedBefore.current;
    openedBefore.current = openId;
    if (before === openId || rootRef.current?.closest('[hidden]')) return;
    if (openId) document.getElementById('bk-source-heading')?.focus();
    else focusCard(before);
  }, [openId, focusCard]);

  // ── Writes ──────────────────────────────────────────────────────────────
  /** One write about one source: the answer is drawn at once, then the list and the counts are read again. */
  async function write(row: SourceRow, action: SourceAction, send: () => Promise<{ source: SourceRow } | null>, done: string): Promise<boolean> {
    setBusy(true);
    setProblem(null);
    setTopError(null);
    onAnnounce(null);
    try {
      const res = await send();
      if (res) patch(res.source);
      if (!mountedRef.current) return true;
      setReviewKey((n) => n + 1);
      onChanged(done);
      void load({ quiet: true });
      return true;
    } catch (e) {
      if (!mountedRef.current) return false;
      if (isSourceGone(e)) {
        gone();
        return false;
      }
      setProblem({ id: row.id, message: sourcesErrorLine(e, action, { othersHaveOwn: (list?.pools ?? []).some((p) => p.job_mapping_id !== null) }) });
      if (screenIsOld(e)) {
        setReviewKey((n) => n + 1);
        onChanged(null);
      }
      // The counts of a refusal over the limit are newer than the ones on the screen.
      void load({ quiet: true });
      return false;
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  async function act() {
    if (!ask || busy) return;
    const { row } = ask;
    const { id, version } = row;
    const usedNow = row.in_use;
    if (ask.kind === 'live') {
      const body = { waiting_version_id: ask.versionId, expected_version: version };
      await write(row, 'change', () => api.makeBotSourceLive(id, body), list?.switches.in_use ? SOURCES_COPY.madeLive : SOURCES_COPY.madeReady);
    } else if (ask.kind === 'keep' || ask.kind === 'discard') {
      const body = { waiting_version_id: ask.versionId, expected_version: version };
      const done = ask.kind === 'discard' ? SOURCES_COPY.discarded : row.kind === 'link' ? SOURCES_COPY.keptOld : SOURCES_COPY.keptOldFile;
      await write(row, 'change', () => api.keepOldBotSource(id, body), done);
    } else if (ask.kind === 'archive') {
      const ok = await write(row, 'change', () => api.archiveBotSource(id, version), usedNow ? SOURCES_COPY.archived : SOURCES_COPY.archivedNotInUse);
      if (ok && openId === id) onOpen(null);
    } else if (ask.kind === 'restore') {
      await write(row, 'change', () => api.restoreBotSource(id, version), SOURCES_COPY.restored);
    } else {
      const ok = await write(row, 'change', () => api.deleteBotSource(id, version).then(() => null), SOURCES_COPY.deleted);
      if (ok && openId === id) onOpen(null);
    }
    if (mountedRef.current) setAsk(null);
  }

  async function saveSwitch() {
    if (switchTo === null || busy || !list) return;
    setBusy(true);
    setTopError(null);
    onAnnounce(null);
    try {
      const { switches } = await api.saveBotSourcesSwitch(switchTo, list.switches.version);
      if (!mountedRef.current) return;
      setState((s) => (s.status === 'ready' ? { status: 'ready', list: { ...s.list, switches } } : s));
      onChanged(!switchTo ? SOURCES_COPY.switchedOffDone : switches.in_use ? SOURCES_COPY.switchedOnDone : SOURCES_COPY.switchedOnHeld);
    } catch (e) {
      if (!mountedRef.current) return;
      setTopError(sourcesErrorLine(e, 'switch'));
      onChanged(null);
    } finally {
      if (mountedRef.current) {
        setBusy(false);
        setSwitchTo(null);
        void load({ quiet: true });
      }
    }
  }

  const question = (kind: 'archive' | 'restore' | 'delete') => (row: SourceRow, opener: HTMLElement) => {
    openerRef.current = opener;
    setAsk({ kind, row });
  };
  const actions: SourceActions = {
    onOpen: (row) => {
      setProblem(null);
      onOpen(row.id);
    },
    onReadAgain: (row) => void write(row, 'read', () => api.readBotSourceAgain(row.id), SOURCES_COPY.readingStarted),
    onNewCopy: (row, opener) => {
      openerRef.current = opener;
      setAdding({ mode: 'copy', row });
    },
    onChooseJob: (row, opener) => {
      openerRef.current = opener;
      setJobFor(row);
    },
    onArchive: question('archive'),
    onRestore: question('restore'),
    onDelete: question('delete'),
  };

  const limits = { ...LIMITS, ...(list?.limits ?? {}) };
  const switches = list?.switches ?? null;
  const switchedOn = switches?.in_use === true;
  const fullest = fullestSourcePool(list?.pools ?? []);
  const othersHaveOwn = (list?.pools ?? []).some((p) => p.job_mapping_id !== null);
  const liveCount = (list?.sources ?? []).filter((r) => r.live && !r.job_removed && r.status !== 'archived').length;
  const full = list !== null && list.open >= limits.max_open;
  const openRow = openId ? ((list?.sources ?? []).find((r) => r.id === openId) ?? null) : null;

  function add(mode: AddMode, opener: HTMLElement) {
    openerRef.current = opener;
    onAnnounce(null);
    setTopError(null);
    setAdding({ mode, row: null });
  }

  const dialog = ask ? askWords(ask, switchedOn, jobName) : null;

  return (
    <div ref={rootRef} className="min-w-0 space-y-5">
      {topError && (
        <InlineNotice tone="danger" role="alert">
          {topError}
        </InlineNotice>
      )}

      {openId && (
        <SourceReview
          key={openId}
          id={openId}
          row={openRow}
          switchedOn={switchedOn}
          pools={list?.pools ?? null}
          maxChars={limits.max_live_chars}
          jobName={jobName}
          busy={busy}
          problem={problem?.id === openId ? problem.message : null}
          reloadKey={reviewKey}
          actions={actions}
          onBack={() => {
            onOpen(null);
            void load({ quiet: true });
          }}
          onMakeLive={(source, on, chars, opener) => {
            if (!source.waiting) return;
            openerRef.current = opener;
            setAsk({ kind: 'live', row: source, versionId: source.waiting.version_id, on, chars });
          }}
          onKeepOld={(source, opener) => {
            if (!source.waiting) return;
            openerRef.current = opener;
            setAsk({ kind: source.waiting.same_text_as_live ? 'discard' : 'keep', row: source, versionId: source.waiting.version_id });
          }}
          onEdit={(source) => void write(source, 'change', () => api.editLiveBotSource(source.id, source.version), SOURCES_COPY.editing)}
          onRow={patch}
          onProblem={showProblem}
          onGone={gone}
          onAnnounce={onAnnounce}
        />
      )}

      {!openId && (
        <>
          <GlassPanel padding="md" className="min-w-0 space-y-4">
            <SectionHeader level={2} title={SOURCES_COPY.title} description={SOURCES_COPY.intro} />
            {switches && (
              <Switch
                id={SWITCH_ID}
                checked={switches.enabled}
                aria-disabled={busy || undefined}
                onCheckedChange={(next) => {
                  if (busy) return;
                  openerRef.current = document.getElementById(SWITCH_ID);
                  setSwitchTo(next);
                }}
                label={SOURCES_COPY.switchLabel}
                description={!switches.enabled ? SOURCES_COPY.switchOffLine : switches.in_use ? SOURCES_COPY.switchOnLine : SOURCES_COPY.switchHeldLine}
              />
            )}
            {switches && switches.enabled && !switches.in_use && (
              <Button size="sm" variant="secondary" onClick={onOpenSettings}>
                {SOURCES_COPY.openSettings}
              </Button>
            )}
            {fullest && (
              <SourceMeter
                id="bk-sources-meter"
                prefix={(list?.pools ?? []).length > 1 ? SOURCES_COPY.fullest : ''}
                who={poolWho(fullest.bot, fullest.job_mapping_id ? jobName(fullest.job_mapping_id) : null, othersHaveOwn)}
                chars={fullest.chars}
                max={limits.max_live_chars}
              />
            )}
            <p className="text-label text-ink-secondary">{SOURCES_COPY.rules}</p>
          </GlassPanel>

          <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap gap-2">
              <Button id={ADD_ID} variant="primary" disabled={full} aria-describedby={list ? 'bk-sources-open' : undefined} onClick={(e) => add('link', e.currentTarget)}>
                {SOURCES_COPY.addLink}
              </Button>
              <Button variant="secondary" disabled={full} aria-describedby={list ? 'bk-sources-open' : undefined} onClick={(e) => add('file', e.currentTarget)}>
                {SOURCES_COPY.uploadFile}
              </Button>
            </div>
            <div className="flex items-center gap-2">
              <input
                id="bk-sources-archived"
                type="checkbox"
                checked={archived}
                onChange={(e) => setArchived(e.target.checked)}
                className="h-4 w-4 rounded border-[var(--control)] accent-[var(--info)] focus:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-2"
              />
              <label htmlFor="bk-sources-archived" className="text-sm text-ink">
                {SOURCES_COPY.showArchived}
              </label>
            </div>
          </div>
          {list && (
            <p id="bk-sources-open" className="text-label tabular-nums text-ink-secondary">
              {openCountLine(list.open, limits.max_open)}
            </p>
          )}

          {state.status === 'loading' && <LoadingPanel label={SOURCES_COPY.listLoading} compact />}
          {state.status === 'failed' && <ErrorPanel message={state.message} onRetry={() => void load()} compact />}
          {list && shown.length === 0 && (
            <EmptyPanel
              compact
              title={list.archived > 0 ? SOURCES_COPY.allArchived : SOURCES_COPY.empty}
              hint={list.archived > 0 ? SOURCES_COPY.allArchivedHint : SOURCES_COPY.emptyHint}
            />
          )}
          {shown.length > 0 && (
            <div className="min-w-0 space-y-3">
              {shown.map((row) => (
                <SourceCard
                  key={row.id}
                  row={row}
                  switchedOn={switchedOn}
                  jobName={jobName}
                  busy={busy}
                  problem={problem?.id === row.id ? problem.message : null}
                  actions={actions}
                />
              ))}
            </div>
          )}
        </>
      )}

      <SourceAddDialog
        mode={adding?.mode ?? null}
        row={adding?.row ?? null}
        jobs={jobs}
        limits={limits}
        returnFocusRef={openerRef}
        onClose={() => setAdding(null)}
        onDone={(row, mode) => {
          patch(row);
          setReviewKey((n) => n + 1);
          onChanged(mode === 'copy' ? SOURCES_COPY.copyAdded : SOURCES_COPY.added);
          void load({ quiet: true });
        }}
        onOpenSource={onOpen}
      />
      <SourceJobDialog
        row={jobFor}
        jobs={jobs}
        returnFocusRef={openerRef}
        busy={busy}
        onClose={() => setJobFor(null)}
        onSave={(row, jobId) => {
          const again = row.all_jobs && row.kind === 'link';
          void write(row, 'change', () => api.setBotSourceJob(row.id, jobId, row.version), again ? SOURCES_COPY.jobSavedReadAgain : SOURCES_COPY.jobSaved).then(() => {
            if (mountedRef.current) setJobFor(null);
          });
        }}
      />
      <Dialog
        open={ask !== null}
        onClose={() => (busy ? undefined : setAsk(null))}
        idPrefix="bk-source-ask"
        title={dialog?.title ?? ''}
        description={dialog?.body}
        returnFocusRef={openerRef}
        busy={busy}
      >
        {ask && <p className={`${LONG_TEXT} mb-4 text-sm font-medium text-ink`}>{ask.row.label}</p>}
        {ask?.kind === 'live' && (
          <InlineNotice tone="warning" role="none" className="mb-4">
            {SOURCES_COPY.reminder}
          </InlineNotice>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={() => setAsk(null)} disabled={busy}>
            {SOURCES_COPY.cancel}
          </Button>
          <Button variant={ask?.kind === 'archive' || ask?.kind === 'delete' ? 'danger' : 'primary'} onClick={() => void act()} loading={busy}>
            {dialog?.button}
          </Button>
        </div>
      </Dialog>
      <Dialog
        open={switchTo !== null}
        onClose={() => (busy ? undefined : setSwitchTo(null))}
        idPrefix="bk-sources-switch-ask"
        title={switchTo ? SOURCES_COPY.switchOnTitle : SOURCES_COPY.switchOffTitle}
        description={switchTo ? (switches?.knowledge_enabled === false ? SOURCES_COPY.switchHeldBody : switchOnBody(liveCount)) : SOURCES_COPY.switchOffBody}
        returnFocusRef={openerRef}
        busy={busy}
      >
        {switchTo && (
          <InlineNotice tone="warning" role="none" className="mb-4">
            {SOURCES_COPY.switchLegal}
          </InlineNotice>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={() => setSwitchTo(null)} disabled={busy}>
            {SOURCES_COPY.cancel}
          </Button>
          <Button variant="primary" onClick={() => void saveSwitch()} loading={busy}>
            {switchTo ? SOURCES_COPY.switchOnConfirm : SOURCES_COPY.switchOffConfirm}
          </Button>
        </div>
      </Dialog>
    </div>
  );
}

function askWords(ask: Ask, switchedOn: boolean, jobName: JobName): { title: string; body: string; button: string } {
  const { row } = ask;
  switch (ask.kind) {
    case 'live':
      return {
        title: SOURCES_COPY.makeLiveTitle,
        body: makeLiveBody(row.bot, row.all_jobs ? null : sourceJob(row, jobName), ask.on, ask.chars, switchedOn),
        button: SOURCES_COPY.makeLive,
      };
    case 'keep':
      return { title: row.kind === 'link' ? SOURCES_COPY.keepOldTitle : SOURCES_COPY.keepOldFileTitle, body: keepOldBody(row.bot, row.in_use, formatDate(row.live?.read_at), row.kind), button: SOURCES_COPY.keepOld };
    case 'discard':
      return { title: SOURCES_COPY.discardTitle, body: SOURCES_COPY.discardBody, button: SOURCES_COPY.discard };
    case 'restore':
      return { title: SOURCES_COPY.restoreTitle, body: SOURCES_COPY.restoreBody, button: SOURCES_COPY.restore };
    case 'delete':
      return { title: SOURCES_COPY.deleteTitle, body: SOURCES_COPY.deleteBody, button: SOURCES_COPY.deleteConfirm };
    default:
      return { title: SOURCES_COPY.archiveTitle, body: row.in_use ? SOURCES_COPY.archiveInUse : SOURCES_COPY.archiveNotInUse, button: SOURCES_COPY.archive };
  }
}
